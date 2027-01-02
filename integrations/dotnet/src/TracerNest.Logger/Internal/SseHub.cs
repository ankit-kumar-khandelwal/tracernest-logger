using System.Collections.Concurrent;
using System.Threading.Channels;

namespace TracerNest.Internal;

internal sealed class SseHub(TracerNestOptions options)
{
    private readonly ConcurrentDictionary<Client, byte> _clients = new();
    private int _active;
    private long _rejected, _dropped;

    internal sealed class Client(string userId, string? level, string? search, Channel<LogMessage> channel)
    {
        public string UserId => userId;
        public ChannelReader<LogMessage> Reader => channel.Reader;
        public void Close() => channel.Writer.TryComplete();

        public void Offer(LogMessage message, LogEntry entry)
        {
            if (level is not null and not "all" && level != entry.Level) return;
            if (search is not null && !entry.Message.Contains(search, StringComparison.OrdinalIgnoreCase)) return;
            channel.Writer.TryWrite(message);
        }
    }

    internal readonly record struct LogMessage(string Id, string Json);

    public Client? Connect(string userId, string? level, string? search)
    {
        if (Interlocked.Increment(ref _active) > options.MaxLiveClients)
        {
            Interlocked.Decrement(ref _active);
            Interlocked.Increment(ref _rejected);
            return null;
        }
        // A slow browser loses its oldest events instead of growing memory.
        var channel = Channel.CreateBounded<LogMessage>(
            new BoundedChannelOptions(256) { FullMode = BoundedChannelFullMode.DropOldest },
            _ => Interlocked.Increment(ref _dropped));
        var client = new Client(userId, level, search, channel);
        _clients[client] = 0;
        return client;
    }

    public void Remove(Client client)
    {
        if (_clients.TryRemove(client, out _)) Interlocked.Decrement(ref _active);
    }

    public void Disconnect(string userId)
    {
        foreach (var client in _clients.Keys)
            if (client.UserId == userId) client.Close();
    }

    public void Broadcast(LogEntry entry)
    {
        if (_clients.IsEmpty) return;
        var message = new LogMessage(entry.Id, Json.Write(entry));
        foreach (var client in _clients.Keys) client.Offer(message, entry);
    }

    public object Stats() => new
    {
        activeClients = _clients.Count,
        maxClients = options.MaxLiveClients,
        rejectedConnections = Interlocked.Read(ref _rejected),
        droppedEvents = Interlocked.Read(ref _dropped),
        backpressuredClients = 0,
        serializationFailures = 0,
    };
}
