using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace TracerNest;

/// <summary>Configures TracerNest request capture, storage and the dashboard.</summary>
public sealed class TracerNestOptions
{
    /// <summary>Path the dashboard is served from. Default: <c>/tracernest</c>.</summary>
    public string BasePath { get; set; } = "/tracernest";

    /// <summary>Browser title of the dashboard.</summary>
    public string Title { get; set; } = "TracerNest-Logger Console";

    /// <summary>
    /// Directory for the SQLite database and the generated <c>.master.key</c> file.
    /// Relative paths are resolved against the application's content root. Default: <c>.tracernest</c>.
    /// </summary>
    public string DataDirectory { get; set; } = ".tracernest";

    /// <summary>
    /// Master key used to encrypt captured bodies. At least 16 characters. When null, a random key is
    /// generated once and stored in <c>.master.key</c> inside <see cref="DataDirectory"/>.
    /// </summary>
    public string? EncryptionKey { get; set; }

    /// <summary>
    /// Key that remote services must send (<c>x-tracernest-key</c> header or bearer token) to
    /// <c>POST {BasePath}/api/logs/ingest</c>. Defaults to the master key, as in the Node.js package.
    /// </summary>
    public string? IngestApiKey { get; set; }

    /// <summary>Encrypt captured request and response bodies with AES-256-GCM. Default: true.</summary>
    public bool EncryptPayloads { get; set; } = true;

    /// <summary>Capture text request and response bodies, after redaction. Default: true.</summary>
    public bool CaptureBodies { get; set; } = true;

    /// <summary>Largest body, in bytes, that is captured. Larger bodies are replaced by a note. Default: 64 KB.</summary>
    public int MaxBodyBytes { get; set; } = 64 * 1024;

    /// <summary>Send <c>ILogger</c> output to the dashboard. Default: true.</summary>
    public bool CaptureLogs { get; set; } = true;

    /// <summary>Requests that take at least this long are tagged <c>slow</c>. Default: 500 ms.</summary>
    public TimeSpan SlowRequestThreshold { get; set; } = TimeSpan.FromMilliseconds(500);

    /// <summary>Maximum number of logs kept in SQLite; the oldest are removed first. Default: 5000.</summary>
    public int MaxPersistedLogs { get; set; } = 5000;

    /// <summary>Logs waiting to be written before new ones are dropped. Default: 10000.</summary>
    public int QueueCapacity { get; set; } = 10_000;

    /// <summary>Lifetime of logs that match no rule in <see cref="TtlRules"/>. Null keeps them until the size cap.</summary>
    public TimeSpan? DefaultTtl { get; set; }

    /// <summary>
    /// Retention rules; the first match wins. When this is empty and <see cref="DefaultTtl"/> is null,
    /// debug logs expire after 1 hour and successful HTTP logs after 24 hours.
    /// </summary>
    public IList<TracerNestTtlRule> TtlRules { get; } = new List<TracerNestTtlRule>();

    /// <summary>How often expired logs are deleted. Default: 30 seconds.</summary>
    public TimeSpan CleanupInterval { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Request paths that are never recorded. A plain path also covers everything below it;
    /// <c>*</c> matches within one segment and <c>**</c> across segments.
    /// </summary>
    public IList<string> ExcludePaths { get; } = new List<string>();

    /// <summary>Extra request header names to redact.</summary>
    public IList<string> SensitiveHeaders { get; } = new List<string>();

    /// <summary>Extra field name fragments to redact in bodies, query strings and log properties.</summary>
    public IList<string> SensitiveFields { get; } = new List<string>();

    /// <summary>Extra patterns to redact in any captured text.</summary>
    public IList<Regex> RedactionPatterns { get; } = new List<Regex>();

    /// <summary>
    /// Decides whether a request may reach the dashboard at all, before the dashboard's own sign-in.
    /// Alternatively call <c>RequireAuthorization</c> on the result of <c>MapTracerNest</c>.
    /// </summary>
    public Func<HttpContext, ValueTask<bool>>? Authorize { get; set; }

    /// <summary>User name of an administrator created at startup when no users exist.</summary>
    public string? InitialAdminUsername { get; set; }

    /// <summary>Password for <see cref="InitialAdminUsername"/>. Load it from a secret store, not source code.</summary>
    public string? InitialAdminPassword { get; set; }

    /// <summary>
    /// Reset the initial administrator's password at every startup. Turn on temporarily to recover a lost password.
    /// </summary>
    public bool ResetInitialAdminPassword { get; set; }

    /// <summary>Maximum session lifetime. Default: 24 hours.</summary>
    public TimeSpan SessionDuration { get; set; } = TimeSpan.FromHours(24);

    /// <summary>Inactivity after which a session ends. Default: 30 minutes.</summary>
    public TimeSpan SessionIdleTimeout { get; set; } = TimeSpan.FromMinutes(30);

    /// <summary>Maximum number of dashboards receiving live updates at once. Default: 100.</summary>
    public int MaxLiveClients { get; set; } = 100;

    internal bool HasInitialAdmin =>
        !string.IsNullOrWhiteSpace(InitialAdminUsername) && !string.IsNullOrEmpty(InitialAdminPassword);

    internal void Validate()
    {
        BasePath = "/" + (BasePath ?? "").Trim().Trim('/');
        if (BasePath == "/" || BasePath.IndexOfAny(['{', '}', '*', '?', '#']) >= 0)
            throw new ArgumentException("TracerNest BasePath must be a literal, non-root path such as '/tracernest'.");
        if (string.IsNullOrWhiteSpace(DataDirectory))
            throw new ArgumentException("TracerNest DataDirectory must not be empty.");
        if (EncryptionKey is { Length: < 16 })
            throw new ArgumentException("TracerNest EncryptionKey must be at least 16 characters.");
        if (IngestApiKey is { Length: < 16 })
            throw new ArgumentException("TracerNest IngestApiKey must be at least 16 characters.");
        if (HasInitialAdmin && (InitialAdminUsername!.Trim().Length < 3 || InitialAdminPassword!.Length < 6))
            throw new ArgumentException("TracerNest initial admin needs a user name of 3+ and a password of 6+ characters.");
        if (MaxBodyBytes < 0 || MaxPersistedLogs <= 0 || QueueCapacity <= 0 || MaxLiveClients <= 0)
            throw new ArgumentException("TracerNest size limits must be positive.");
        if (CleanupInterval <= TimeSpan.Zero || SessionDuration <= TimeSpan.Zero || SessionIdleTimeout <= TimeSpan.Zero)
            throw new ArgumentException("TracerNest intervals must be positive.");
    }
}

/// <summary>Deletes matching logs once they reach a given age.</summary>
public sealed class TracerNestTtlRule
{
    /// <summary>Display name.</summary>
    public string? Name { get; set; }

    /// <summary><c>debug</c>, <c>info</c>, <c>warn</c>, <c>error</c> or <c>all</c>.</summary>
    public string Level { get; set; } = "all";

    /// <summary><c>http</c> for requests, <c>app</c> for ILogger output, or <c>all</c>.</summary>
    public string Source { get; set; } = "all";

    /// <summary>Optional case-insensitive regular expression tested against the message.</summary>
    public string? Pattern { get; set; }

    /// <summary>Age at which a matching log is deleted.</summary>
    public TimeSpan Ttl { get; set; }
}
