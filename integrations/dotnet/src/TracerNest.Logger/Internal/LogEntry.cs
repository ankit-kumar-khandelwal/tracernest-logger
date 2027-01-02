using System.Security.Cryptography;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace TracerNest.Internal;

[JsonConverter(typeof(LogEntryConverter))]
internal sealed class LogEntry
{
    public required string Id { get; init; }
    public required long Timestamp { get; init; }
    public long? ExpiresAt { get; set; }
    public required string Level { get; init; }
    public required string Source { get; init; }
    public required string Message { get; init; }
    public string? Raw { get; init; }

    /// <summary>Serialized once, so the entry is immutable and safe to share between threads.</summary>
    public string? MetadataJson { get; set; }
    public string[]? Tags { get; init; }

    public static string NewId(string prefix) => $"{prefix}_{Json.Now()}_{Json.RandomHex(4)}";
}

internal sealed class LogEntryConverter : JsonConverter<LogEntry>
{
    public override LogEntry Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) =>
        throw new NotSupportedException();

    public override void Write(Utf8JsonWriter w, LogEntry e, JsonSerializerOptions options)
    {
        w.WriteStartObject();
        w.WriteString("id", e.Id);
        w.WriteNumber("timestamp", e.Timestamp);
        if (e.ExpiresAt is { } expires) w.WriteNumber("expiresAt", expires);
        w.WriteString("level", e.Level);
        w.WriteString("source", e.Source);
        w.WriteString("message", e.Message);
        w.WriteString("raw", e.Raw ?? e.Message);
        if (e.MetadataJson is not null)
        {
            w.WritePropertyName("metadata");
            w.WriteRawValue(e.MetadataJson);
        }
        if (e.Tags is not null)
        {
            w.WritePropertyName("tags");
            JsonSerializer.Serialize(w, e.Tags, options);
        }
        w.WriteEndObject();
    }
}

internal static class Json
{
    /// <summary>Relaxed escaping keeps stored text searchable; output is only ever served as JSON or SSE, never HTML.</summary>
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static string Write<T>(T value) => JsonSerializer.Serialize(value, Options);

    public static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public static string RandomHex(int bytes) =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(bytes)).ToLowerInvariant();
}
