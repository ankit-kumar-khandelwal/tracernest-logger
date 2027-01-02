using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace TracerNest.Internal;

internal sealed class RetentionRule
{
    public required string Id { get; init; }
    public required string Name { get; init; }
    public required string Level { get; init; }
    public required string Source { get; init; }
    public string? Pattern { get; init; }
    public required long TtlSeconds { get; init; }
    public long CreatedAt { get; init; }
    [JsonIgnore] public Regex? Regex { get; set; }
    [JsonIgnore] public bool FromDashboard { get; set; }

    public bool Matches(LogEntry e) =>
        (Level == "all" || Level == e.Level) &&
        (Source == "all" || Source == e.Source) &&
        (Regex is null || Regex.IsMatch(e.Message));
}

internal sealed class Retention
{
    private const string MetaKey = "ttl_rules";
    private readonly SqliteStore _store;
    private readonly object _gate = new();
    private volatile RetentionRule[] _rules = [];

    public long? DefaultTtlSeconds { get; }
    public IReadOnlyList<RetentionRule> Rules => _rules;

    public Retention(TracerNestOptions options, SqliteStore store)
    {
        _store = store;
        DefaultTtlSeconds = (long?)options.DefaultTtl?.TotalSeconds;
        var rules = options.TtlRules
            .Select(r => Create(r.Name, r.Level, r.Source, r.Pattern, (long)r.Ttl.TotalSeconds)).ToList();
        if (rules.Count == 0 && DefaultTtlSeconds is null)
        {
            rules.Add(Create("Auto-purge Debug Logs", "debug", "all", null, 3600));
            rules.Add(Create("Auto-purge HTTP Info Logs", "info", "http", null, 86400));
        }
        _rules = [.. rules];
    }

    /// <summary>Loads rules that were created in the dashboard during earlier runs.</summary>
    public void Load()
    {
        var saved = _store.GetMeta<List<RetentionRule>>(MetaKey) ?? [];
        foreach (var rule in saved)
        {
            rule.Regex = Compile(rule.Pattern);
            rule.FromDashboard = true;
        }
        lock (_gate) _rules = [.. _rules, .. saved];
    }

    public void Apply(LogEntry entry) => entry.ExpiresAt = ExpiryFor(entry);

    public RetentionRule Add(string? name, string? level, string? source, string? pattern, long ttlSeconds)
    {
        var rule = Create(name, level, source, pattern, ttlSeconds);
        rule.FromDashboard = true;
        lock (_gate)
        {
            _rules = [.. _rules, rule];
            Save();
        }
        _store.UpdateExpiry(ExpiryFor);
        return rule;
    }

    public bool Remove(string id)
    {
        lock (_gate)
        {
            var kept = _rules.Where(r => r.Id != id).ToArray();
            if (kept.Length == _rules.Length) return false;
            _rules = kept;
            Save();
            return true;
        }
    }

    private long? ExpiryFor(LogEntry entry)
    {
        var ttl = _rules.FirstOrDefault(r => r.Matches(entry))?.TtlSeconds ?? DefaultTtlSeconds;
        return ttl is > 0 ? entry.Timestamp + ttl * 1000 : null;
    }

    private void Save() => _store.SetMeta(MetaKey, _rules.Where(r => r.FromDashboard).ToList());

    private static RetentionRule Create(string? name, string? level, string? source, string? pattern, long ttlSeconds)
    {
        // The upper bound keeps timestamp arithmetic far away from overflow.
        if (ttlSeconds is <= 0 or > 3_153_600_000) throw new ClientError("Valid positive ttlSeconds is required");
        level = string.IsNullOrWhiteSpace(level) ? "all" : level.Trim().ToLowerInvariant();
        source = string.IsNullOrWhiteSpace(source) ? "all" : source.Trim().ToLowerInvariant();
        return new RetentionRule
        {
            Id = LogEntry.NewId("ttl"),
            Name = string.IsNullOrWhiteSpace(name) ? $"TTL Rule ({level} - {ttlSeconds}s)" : name.Trim(),
            Level = level,
            Source = source,
            Pattern = string.IsNullOrWhiteSpace(pattern) ? null : pattern.Trim(),
            TtlSeconds = ttlSeconds,
            CreatedAt = Json.Now(),
            Regex = Compile(pattern),
        };
    }

    private static Regex? Compile(string? pattern) =>
        string.IsNullOrWhiteSpace(pattern) ? null
            : SafeRegex.TryCreate(pattern.Trim()) ?? throw new ClientError("Unsupported or invalid TTL pattern");
}

/// <summary>User-supplied patterns run on the non-backtracking engine, so they cannot hang a thread.</summary>
internal static class SafeRegex
{
    public static Regex? TryCreate(string pattern)
    {
        if (pattern.Length > 256) return null;
        try
        {
            return new Regex(pattern, RegexOptions.NonBacktracking | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }
        catch (Exception e) when (e is ArgumentException or NotSupportedException) { return null; }
    }
}

/// <summary>An error whose message is safe to show to the dashboard user.</summary>
internal sealed class ClientError(string message) : Exception(message);
