using System.Diagnostics;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace TracerNest.Internal;

/// <summary>Accepts entries from any thread and writes them to SQLite from a single background task.</summary>
internal sealed class LogPipeline(
    TracerNestOptions options, SqliteStore store, Retention retention, SseHub hub, IServiceProvider services)
{
    private readonly Channel<object> _queue = Channel.CreateBounded<object>(
        new BoundedChannelOptions(options.QueueCapacity) { SingleReader = true, FullMode = BoundedChannelFullMode.Wait });
    private readonly Queue<long> _recent = new();
    private long _dropped, _purged, _lastWarning;

    public long Dropped => Interlocked.Read(ref _dropped);
    public long Purged => Interlocked.Read(ref _purged);

    /// <summary>Never blocks and never throws into application code.</summary>
    public void Record(LogEntry entry)
    {
        try
        {
            retention.Apply(entry);
            if (!_queue.Writer.TryWrite(entry)) { Interlocked.Increment(ref _dropped); return; }
            lock (_recent)
            {
                _recent.Enqueue(Environment.TickCount64);
                TrimRecent();
            }
            hub.Broadcast(entry);
        }
        catch (Exception e) { Warn(e, "TracerNest could not record a log entry."); }
    }

    public double LogsPerSecond()
    {
        lock (_recent)
        {
            TrimRecent();
            return Math.Round(_recent.Count / 60d, 2);
        }
    }

    /// <summary>Waits briefly until everything recorded so far is stored.</summary>
    public async Task FlushAsync()
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        if (_queue.Writer.TryWrite(done)) await Task.WhenAny(done.Task, Task.Delay(1000));
    }

    public void Complete() => _queue.Writer.TryComplete();

    public async Task WriteLoopAsync()
    {
        var batch = new List<LogEntry>();
        while (await _queue.Reader.WaitToReadAsync())
        {
            TaskCompletionSource? flush = null;
            while (batch.Count < 500 && flush is null && _queue.Reader.TryRead(out var item))
            {
                if (item is LogEntry entry) batch.Add(entry);
                else flush = (TaskCompletionSource)item;
            }
            try
            {
                if (batch.Count > 0) { store.Insert(batch); store.RecordSuccess(); }
            }
            catch (Exception e)
            {
                store.RecordFailure();
                Interlocked.Add(ref _dropped, batch.Count);
                Warn(e, "TracerNest could not write logs to SQLite.");
            }
            batch.Clear();
            flush?.TrySetResult();
        }
    }

    public int Purge()
    {
        var purged = store.PurgeExpired();
        Interlocked.Add(ref _purged, purged);
        return purged;
    }

    public async Task CleanupLoopAsync(CancellationToken stop)
    {
        using var timer = new PeriodicTimer(options.CleanupInterval);
        try
        {
            while (await timer.WaitForNextTickAsync(stop))
            {
                try { Purge(); }
                catch (Exception e) { store.RecordFailure(); Warn(e, "TracerNest could not delete expired logs."); }
            }
        }
        catch (OperationCanceledException) { }
    }

    private void TrimRecent()
    {
        var cutoff = Environment.TickCount64 - 60_000;
        while (_recent.TryPeek(out var t) && t < cutoff) _recent.Dequeue();
    }

    public void Warn(Exception? e, string message)
    {
        // At most one warning a minute: a full disk must not flood the other log providers.
        var now = Environment.TickCount64;
        var last = Interlocked.Read(ref _lastWarning);
        if ((last != 0 && now - last < 60_000) || Interlocked.CompareExchange(ref _lastWarning, now, last) != last) return;
        try
        {
            // Resolved late: the logger factory itself depends on our provider.
            services.GetService<ILoggerFactory>()?.CreateLogger(TracerNestLoggerProvider.OwnCategory).LogWarning(e, "{Message}", message);
        }
        catch (ObjectDisposedException) { }
    }
}

internal sealed class TracerNestHostedService(
    SqliteStore store, MasterKey key, Retention retention, Accounts accounts, LogPipeline pipeline, RuntimeMonitor monitor) : IHostedService
{
    private readonly CancellationTokenSource _stop = new();
    private Task _writer = Task.CompletedTask, _cleanup = Task.CompletedTask, _monitor = Task.CompletedTask;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        store.Initialize();
        _ = key.Value;
        retention.Load();
        accounts.SeedInitialAdmin();
        _writer = Task.Run(pipeline.WriteLoopAsync, CancellationToken.None);
        _cleanup = Task.Run(() => pipeline.CleanupLoopAsync(_stop.Token), CancellationToken.None);
        _monitor = Task.Run(() => monitor.RunAsync(_stop.Token), CancellationToken.None);
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        await _stop.CancelAsync();
        pipeline.Complete();
        try { await Task.WhenAll(_writer, _cleanup, _monitor).WaitAsync(cancellationToken); }
        catch (OperationCanceledException) { }
    }
}

/// <summary>Managed memory and thread-pool delay, reported in the shape the dashboard's runtime widget expects.</summary>
internal sealed class RuntimeMonitor
{
    private const int IntervalMs = 2000, HistorySize = 60;
    private readonly object _gate = new();
    private readonly Queue<Sample> _history = new();
    private readonly List<double> _delays = [];

    internal sealed record Lag(double P50, double P95, double P99, double Max, double Mean);
    internal sealed record Sample(long Timestamp, long HeapUsedBytes, long HeapTotalBytes, long HeapLimitBytes, long RssBytes,
        long ExternalBytes, double HeapUsagePercent, Lag EventLoopLagMs);

    public async Task RunAsync(CancellationToken stop)
    {
        try
        {
            for (var tick = 0; ; tick++)
            {
                if (tick % (IntervalMs / 100) == 0) Capture();
                var queued = Stopwatch.GetTimestamp();
                ThreadPool.UnsafeQueueUserWorkItem(_ =>
                {
                    var delay = Stopwatch.GetElapsedTime(queued).TotalMilliseconds;
                    lock (_gate) _delays.Add(delay);
                }, null);
                await Task.Delay(100, stop);
            }
        }
        catch (OperationCanceledException) { }
    }

    private Sample Capture()
    {
        var gc = GC.GetGCMemoryInfo();
        var used = GC.GetTotalMemory(false);
        var total = Math.Max(used, gc.TotalCommittedBytes);
        var limit = gc.TotalAvailableMemoryBytes;
        lock (_gate)
        {
            var d = _delays.Order().ToArray();
            _delays.Clear();
            double At(double p) => d.Length == 0 ? 0 : Math.Round(d[Math.Min(d.Length - 1, (int)(p * d.Length))], 2);
            var lag = new Lag(At(.5), At(.95), At(.99), At(1), d.Length == 0 ? 0 : Math.Round(d.Average(), 2));
            var sample = new Sample(Json.Now(), used, total, limit, Environment.WorkingSet, 0,
                limit > 0 ? Math.Round(100d * used / limit, 2) : 0, lag);
            _history.Enqueue(sample);
            if (_history.Count > HistorySize) _history.Dequeue();
            return sample;
        }
    }

    public object Snapshot()
    {
        Sample[] history;
        lock (_gate) history = [.. _history];
        var current = history.Length > 0 ? history[^1] : Capture();
        return new
        {
            enabled = true,
            samplingIntervalMs = IntervalMs,
            current,
            history,
            alerts = new { highHeapUsage = current.HeapUsagePercent >= 85, eventLoopSpike = current.EventLoopLagMs.P99 >= 100 },
        };
    }
}
