using System.IO.Pipelines;
using System.Text;
using Microsoft.AspNetCore.Http.Features;

namespace TracerNest.Internal;

/// <summary>Collects a copy of a body up to a limit.</summary>
internal sealed class CaptureBuffer(int limit)
{
    private readonly MemoryStream _data = new();
    public bool Truncated { get; private set; }
    public bool IsEmpty => _data.Length == 0 && !Truncated;

    public void Add(ReadOnlySpan<byte> bytes)
    {
        if (Truncated) return;
        if (_data.Length + bytes.Length > limit) { Truncated = true; _data.SetLength(0); return; }
        _data.Write(bytes);
    }

    public string Text() => Encoding.UTF8.GetString(_data.GetBuffer(), 0, (int)_data.Length);
}

/// <summary>Passes everything through unchanged while copying what is read or written.</summary>
internal sealed class TeeStream(Stream inner, CaptureBuffer capture) : Stream
{
    public override bool CanRead => inner.CanRead;
    public override bool CanWrite => inner.CanWrite;
    public override bool CanSeek => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();

    public override int Read(byte[] buffer, int offset, int count)
    {
        var n = inner.Read(buffer, offset, count);
        capture.Add(buffer.AsSpan(offset, n));
        return n;
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
    {
        var n = await inner.ReadAsync(buffer, ct);
        capture.Add(buffer.Span[..n]);
        return n;
    }

    public override void Write(byte[] buffer, int offset, int count)
    {
        capture.Add(buffer.AsSpan(offset, count));
        inner.Write(buffer, offset, count);
    }

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        WriteAsync(buffer.AsMemory(offset, count), ct).AsTask();

    public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
    {
        capture.Add(buffer.Span);
        return inner.WriteAsync(buffer, ct);
    }

    public override void Flush() => inner.Flush();
    public override Task FlushAsync(CancellationToken ct) => inner.FlushAsync(ct);
}

internal sealed class TeeResponseFeature(IHttpResponseBodyFeature inner, CaptureBuffer capture) : IHttpResponseBodyFeature
{
    private Stream? _stream;
    private PipeWriter? _writer;
    public Stream Stream => _stream ??= new TeeStream(inner.Stream, capture);
    public PipeWriter Writer => _writer ??= new TeeWriter(inner.Writer, capture);
    public void DisableBuffering() => inner.DisableBuffering();
    public Task StartAsync(CancellationToken ct = default) => inner.StartAsync(ct);
    public Task CompleteAsync() => inner.CompleteAsync();
    // Files go straight to the server's fast path and are not captured.
    public Task SendFileAsync(string path, long offset, long? count, CancellationToken ct = default) =>
        inner.SendFileAsync(path, offset, count, ct);

    private sealed class TeeWriter(PipeWriter inner, CaptureBuffer capture) : PipeWriter
    {
        private Memory<byte> _memory;
        public override Memory<byte> GetMemory(int sizeHint = 0) => _memory = inner.GetMemory(sizeHint);
        public override Span<byte> GetSpan(int sizeHint = 0) => GetMemory(sizeHint).Span;
        public override void Advance(int bytes)
        {
            capture.Add(_memory.Span[..bytes]);
            _memory = _memory[bytes..];
            inner.Advance(bytes);
        }
        public override bool CanGetUnflushedBytes => inner.CanGetUnflushedBytes;
        public override long UnflushedBytes => inner.UnflushedBytes;
        public override ValueTask<FlushResult> FlushAsync(CancellationToken ct = default) => inner.FlushAsync(ct);
        public override void CancelPendingFlush() => inner.CancelPendingFlush();
        public override void Complete(Exception? exception = null) => inner.Complete(exception);
        public override ValueTask CompleteAsync(Exception? exception = null) => inner.CompleteAsync(exception);
    }
}
