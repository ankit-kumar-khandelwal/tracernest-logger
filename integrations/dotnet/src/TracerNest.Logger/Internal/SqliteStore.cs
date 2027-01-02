using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Hosting;

namespace TracerNest.Internal;

internal sealed record LogQuery(
    string? Search = null, bool IsRegex = false, string? Level = null, string? Source = null, string? TraceId = null,
    string? Id = null, long? From = null, long? To = null, int Limit = 100, int Offset = 0, bool Ascending = false, bool ByLevel = false);

internal sealed record LevelCounts(long All, long Error, long Warn, long Info, long Debug, long Http);

internal sealed class SqliteStore : IDisposable
{
    private const string Columns = "id, timestamp, expires_at, level, source, message, raw, metadata, tags";
    private readonly object _write = new();
    private readonly string _connectionString;
    private readonly int _maxLogs;
    private long _count;
    private long _errors, _lastErrorAt, _consecutiveErrors;

    public string Directory { get; }

    public SqliteStore(TracerNestOptions options, IHostEnvironment environment)
    {
        Directory = Path.GetFullPath(Path.Combine(environment.ContentRootPath, options.DataDirectory));
        _maxLogs = options.MaxPersistedLogs;
        _connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(Directory, "tracernest-logger.sqlite"),
            DefaultTimeout = 5,
        }.ToString();
    }

    public void Initialize()
    {
        System.IO.Directory.CreateDirectory(Directory);
        using var c = Open();
        Run(c, "PRAGMA journal_mode = WAL");
        Run(c, """
            CREATE TABLE IF NOT EXISTS tracernest_system_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS tracernest_users (
              id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL,
              role TEXT NOT NULL, created_at INTEGER NOT NULL, last_login_at INTEGER, is_active INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE IF NOT EXISTS tracernest_sessions (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL,
              last_activity_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS idx_tracernest_sessions_user ON tracernest_sessions (user_id);
            CREATE TABLE IF NOT EXISTS tracernest_audit_logs (
              id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, user_id TEXT, username TEXT, action TEXT NOT NULL, ip TEXT, details TEXT);
            CREATE INDEX IF NOT EXISTS idx_tracernest_audit_ts ON tracernest_audit_logs (timestamp DESC);
            CREATE TABLE IF NOT EXISTS tracernest_logs (
              id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, expires_at INTEGER, level TEXT NOT NULL, source TEXT NOT NULL,
              message TEXT NOT NULL, raw TEXT, metadata TEXT, tags TEXT);
            CREATE INDEX IF NOT EXISTS idx_tracernest_logs_ts ON tracernest_logs (timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_tracernest_logs_level ON tracernest_logs (level);
            CREATE INDEX IF NOT EXISTS idx_tracernest_logs_source ON tracernest_logs (source);
            CREATE INDEX IF NOT EXISTS idx_tracernest_logs_expires ON tracernest_logs (expires_at);
            """);
        _count = Scalar(c, "SELECT COUNT(*) FROM tracernest_logs");
        Trim();
    }

    // ---- Logs ----

    public void Insert(IReadOnlyList<LogEntry> entries)
    {
        lock (_write)
        {
            using var c = Open();
            using var tx = c.BeginTransaction();
            using var cmd = c.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = $"INSERT OR REPLACE INTO tracernest_logs ({Columns}) VALUES ($id,$ts,$exp,$level,$source,$message,$raw,$meta,$tags)";
            string[] names = ["$id", "$ts", "$exp", "$level", "$source", "$message", "$raw", "$meta", "$tags"];
            foreach (var n in names) cmd.Parameters.Add(new SqliteParameter(n, null));
            foreach (var e in entries)
            {
                object?[] values = [e.Id, e.Timestamp, e.ExpiresAt, e.Level, e.Source, e.Message, e.Raw ?? e.Message,
                    e.MetadataJson, e.Tags is null ? null : Json.Write(e.Tags)];
                for (var i = 0; i < values.Length; i++) cmd.Parameters[i].Value = values[i] ?? DBNull.Value;
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
            _count += entries.Count;
            Trim();
        }
    }

    public (List<LogEntry> Logs, long Total) Query(LogQuery q)
    {
        using var c = Open();
        var where = new List<string> { "(expires_at IS NULL OR expires_at > $now)" };
        var args = new List<(string, object?)> { ("$now", Json.Now()) };
        void Add(string clause, string name, object? value) { where.Add(clause); args.Add((name, value)); }

        if (!string.IsNullOrEmpty(q.Id)) Add("id = $id", "$id", q.Id);
        if (!string.IsNullOrEmpty(q.Level) && q.Level != "all") Add("level = $level", "$level", q.Level);
        if (!string.IsNullOrEmpty(q.Source) && q.Source != "all") Add("source = $source", "$source", q.Source);
        if (!string.IsNullOrWhiteSpace(q.TraceId))
            Add("metadata LIKE $trace ESCAPE '\\'", "$trace", $"%\"traceId\":\"{Like(q.TraceId.Trim())}\"%");
        if (q.From is not null) Add("timestamp >= $from", "$from", q.From);
        if (q.To is not null) Add("timestamp <= $to", "$to", q.To);

        if (!string.IsNullOrWhiteSpace(q.Search))
        {
            var regex = q.IsRegex ? SafeRegex.TryCreate(q.Search.Trim()) : null;
            if (regex is not null)
            {
                c.CreateFunction("tn_match", (string? text) => text is not null && regex.IsMatch(text), isDeterministic: true);
                where.Add("(tn_match(message) OR tn_match(metadata))");
            }
            else
            {
                Add("(message LIKE $s ESCAPE '\\' OR raw LIKE $s ESCAPE '\\' OR metadata LIKE $s ESCAPE '\\')",
                    "$s", $"%{Like(q.Search.Trim())}%");
            }
        }

        var filter = string.Join(" AND ", where);
        var direction = q.Ascending ? "ASC" : "DESC";
        var order = q.ByLevel
            ? $"CASE level WHEN 'error' THEN 4 WHEN 'warn' THEN 3 WHEN 'info' THEN 2 ELSE 1 END {direction}, timestamp DESC"
            : $"timestamp {direction}, rowid {direction}";
        var total = Scalar(c, $"SELECT COUNT(*) FROM tracernest_logs WHERE {filter}", [.. args]);
        args.Add(("$limit", q.Limit));
        args.Add(("$offset", q.Offset));
        var logs = Read(c, $"SELECT {Columns} FROM tracernest_logs WHERE {filter} ORDER BY {order} LIMIT $limit OFFSET $offset",
            ReadLog, [.. args]);
        return (logs, total);
    }

    public LevelCounts Counts()
    {
        using var c = Open();
        return Read(c, """
            SELECT COUNT(*), TOTAL(level='error'), TOTAL(level='warn'), TOTAL(level='info'), TOTAL(level='debug'), TOTAL(source='http')
            FROM tracernest_logs WHERE expires_at IS NULL OR expires_at > $now
            """, r => new LevelCounts(r.GetInt64(0), (long)r.GetDouble(1), (long)r.GetDouble(2), (long)r.GetDouble(3),
                (long)r.GetDouble(4), (long)r.GetDouble(5)), ("$now", Json.Now()))[0];
    }

    public int Clear() => Execute("DELETE FROM tracernest_logs", recount: true);

    public int PurgeExpired() => Execute("DELETE FROM tracernest_logs WHERE expires_at <= $now", recount: true, ("$now", Json.Now()));

    public void UpdateExpiry(Func<LogEntry, long?> expiry)
    {
        lock (_write)
        {
            using var c = Open();
            using var tx = c.BeginTransaction();
            foreach (var e in Read(c, $"SELECT {Columns} FROM tracernest_logs", ReadLog))
                if (expiry(e) is var value && value != e.ExpiresAt)
                    Run(c, "UPDATE tracernest_logs SET expires_at = $e WHERE id = $id", ("$e", value), ("$id", e.Id));
            tx.Commit();
        }
    }

    private void Trim()
    {
        if (_count <= _maxLogs) return;
        lock (_write)
        {
            using var c = Open();
            _count = Scalar(c, "SELECT COUNT(*) FROM tracernest_logs");
            if (_count <= _maxLogs) return;
            _count -= Run(c, "DELETE FROM tracernest_logs WHERE rowid IN (SELECT rowid FROM tracernest_logs ORDER BY timestamp, rowid LIMIT $n)",
                ("$n", _count - _maxLogs));
        }
    }

    // ---- Generic access used by the account and audit code ----

    public int Execute(string sql, params (string, object?)[] args) => Execute(sql, false, args);

    private int Execute(string sql, bool recount, params (string, object?)[] args)
    {
        lock (_write)
        {
            using var c = Open();
            var changed = Run(c, sql, args);
            if (recount) _count = Scalar(c, "SELECT COUNT(*) FROM tracernest_logs");
            return changed;
        }
    }

    public List<T> Select<T>(string sql, Func<SqliteDataReader, T> map, params (string, object?)[] args)
    {
        using var c = Open();
        return Read(c, sql, map, args);
    }

    public T? GetMeta<T>(string key) where T : class =>
        Select("SELECT value FROM tracernest_system_meta WHERE key = $k", r => r.GetString(0), ("$k", key)) is [var json]
            ? JsonSerializer.Deserialize<T>(json, Json.Options) : null;

    public void SetMeta<T>(string key, T value) =>
        Execute("INSERT OR REPLACE INTO tracernest_system_meta (key, value) VALUES ($k, $v)", ("$k", key), ("$v", Json.Write(value)));

    // ---- Health ----

    public void RecordSuccess() => Interlocked.Exchange(ref _consecutiveErrors, 0);

    public void RecordFailure()
    {
        Interlocked.Increment(ref _errors);
        Interlocked.Increment(ref _consecutiveErrors);
        Interlocked.Exchange(ref _lastErrorAt, Json.Now());
    }

    public object Health()
    {
        var failures = Interlocked.Read(ref _consecutiveErrors);
        var lastErrorAt = Interlocked.Read(ref _lastErrorAt);
        return new
        {
            degraded = failures > 0,
            status = failures > 0 ? "degraded" : "healthy",
            dialect = "sqlite",
            errorCount = Interlocked.Read(ref _errors),
            consecutiveFailures = failures,
            lastErrorAt = lastErrorAt == 0 ? (long?)null : lastErrorAt,
            persistedCount = Interlocked.Read(ref _count),
            maxPersistedLogs = _maxLogs,
        };
    }

    public bool IsDegraded => Interlocked.Read(ref _consecutiveErrors) > 0;

    public void Dispose()
    {
        // Releases pooled file handles so the database can be moved or deleted after shutdown.
        using var c = new SqliteConnection(_connectionString);
        SqliteConnection.ClearPool(c);
    }

    private SqliteConnection Open()
    {
        var c = new SqliteConnection(_connectionString);
        c.Open();
        Run(c, "PRAGMA synchronous = NORMAL");
        return c;
    }

    private static int Run(SqliteConnection c, string sql, params (string, object?)[] args)
    {
        using var cmd = Command(c, sql, args);
        return cmd.ExecuteNonQuery();
    }

    private static long Scalar(SqliteConnection c, string sql, params (string, object?)[] args)
    {
        using var cmd = Command(c, sql, args);
        return Convert.ToInt64(cmd.ExecuteScalar());
    }

    private static List<T> Read<T>(SqliteConnection c, string sql, Func<SqliteDataReader, T> map, params (string, object?)[] args)
    {
        using var cmd = Command(c, sql, args);
        using var reader = cmd.ExecuteReader();
        var rows = new List<T>();
        while (reader.Read()) rows.Add(map(reader));
        return rows;
    }

    private static SqliteCommand Command(SqliteConnection c, string sql, (string, object?)[] args)
    {
        // CreateCommand picks up the connection's current transaction.
        var cmd = c.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (name, value) in args) cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
        return cmd;
    }

    private static LogEntry ReadLog(SqliteDataReader r) => new()
    {
        Id = r.GetString(0),
        Timestamp = r.GetInt64(1),
        ExpiresAt = r.IsDBNull(2) ? null : r.GetInt64(2),
        Level = r.GetString(3),
        Source = r.GetString(4),
        Message = r.GetString(5),
        Raw = r.IsDBNull(6) ? null : r.GetString(6),
        MetadataJson = r.IsDBNull(7) ? null : r.GetString(7),
        Tags = r.IsDBNull(8) ? null : JsonSerializer.Deserialize<string[]>(r.GetString(8)),
    };

    private static string Like(string text) => text.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
}
