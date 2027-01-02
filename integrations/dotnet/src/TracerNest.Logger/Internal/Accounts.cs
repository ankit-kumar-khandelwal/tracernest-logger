using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;

namespace TracerNest.Internal;

internal sealed record User(string Id, string Username, string Role, long CreatedAt, long? LastLoginAt, bool IsActive)
{
    public string[] Permissions => Roles.Permissions(Role);
}

internal static class Roles
{
    private static readonly Dictionary<string, string[]> Map = new()
    {
        ["admin"] = ["logs:read", "logs:stream", "logs:clear", "logs:export", "users:manage", "alerts:manage", "ttl:manage", "audit:read", "system:manage"],
        ["operator"] = ["logs:read", "logs:stream", "logs:export", "ttl:manage"],
        ["auditor"] = ["logs:read", "logs:export", "audit:read"],
        ["viewer"] = ["logs:read", "logs:stream"],
    };

    public static string[] Permissions(string role) => Map.GetValueOrDefault(role, []);
    public static string Parse(string? role) =>
        role?.Trim().ToLowerInvariant() is { } r && Map.ContainsKey(r) ? r : throw new ClientError("Invalid or missing role");
}

internal sealed class Accounts(SqliteStore store, TracerNestOptions options, SseHub hub)
{
    private const int Iterations = 600_000;
    private const string UserColumns = "id, username, role, created_at, last_login_at, is_active";
    private readonly object _gate = new();
    private readonly ConcurrentDictionary<string, (string UserId, long ExpiresAt)> _tickets = new();

    public bool HasUsers() => store.Select("SELECT 1 FROM tracernest_users LIMIT 1", _ => 1).Count > 0;
    public List<User> List() => store.Select($"SELECT {UserColumns} FROM tracernest_users ORDER BY created_at", ReadUser);
    public User? Find(string id) =>
        store.Select($"SELECT {UserColumns} FROM tracernest_users WHERE id = $id", ReadUser, ("$id", id)).FirstOrDefault();

    public void SeedInitialAdmin()
    {
        if (!options.HasInitialAdmin) return;
        var name = Normalize(options.InitialAdminUsername);
        var existing = List().FirstOrDefault(u => u.Username == name);
        if (existing is not null)
        {
            if (!options.ResetInitialAdminPassword) return;
            ChangePassword(existing.Id, options.InitialAdminPassword);
            store.Execute("UPDATE tracernest_users SET role = 'admin', is_active = 1 WHERE id = $id", ("$id", existing.Id));
        }
        else if (options.ResetInitialAdminPassword || !HasUsers())
        {
            Create(name, options.InitialAdminPassword, "admin");
        }
    }

    public User Create(string? username, string? password, string? role, bool firstOnly = false)
    {
        var name = Normalize(username);
        if (name.Length < 3) throw new ClientError("Username must be at least 3 characters");
        role = Roles.Parse(role);
        var (hash, salt) = HashPassword(password);
        lock (_gate)
        {
            if (firstOnly && HasUsers()) throw new ClientError("System is already initialized. Please sign in or use reset.");
            if (List().Any(u => u.Username == name)) throw new ClientError("User already exists");
            var user = new User(LogEntry.NewId("usr"), name, role, Json.Now(), null, true);
            store.Execute("""
                INSERT INTO tracernest_users (id, username, password_hash, salt, role, created_at)
                VALUES ($id, $name, $hash, $salt, $role, $at)
                """, ("$id", user.Id), ("$name", name), ("$hash", hash), ("$salt", salt), ("$role", role), ("$at", user.CreatedAt));
            return user;
        }
    }

    public User? Verify(string username, string password)
    {
        var row = store.Select("SELECT id, password_hash, salt FROM tracernest_users WHERE username = $n AND is_active = 1",
            r => (Id: r.GetString(0), Hash: r.GetString(1), Salt: r.GetString(2)), ("$n", Normalize(username))).FirstOrDefault();
        // Hash even when the user is unknown, so response time does not reveal which names exist.
        var expected = row.Id is null ? new byte[32] : Convert.FromHexString(row.Hash);
        var actual = Derive(password, row.Id is null ? new byte[16] : Convert.FromHexString(row.Salt));
        if (!CryptographicOperations.FixedTimeEquals(expected, actual) || row.Id is null) return null;
        store.Execute("UPDATE tracernest_users SET last_login_at = $t WHERE id = $id", ("$t", Json.Now()), ("$id", row.Id));
        return Find(row.Id);
    }

    public void ChangePassword(string id, string? password)
    {
        var (hash, salt) = HashPassword(password);
        store.Execute("UPDATE tracernest_users SET password_hash = $h, salt = $s WHERE id = $id", ("$h", hash), ("$s", salt), ("$id", id));
        SignOutEverywhere(id);
    }

    public bool Update(string id, string actorId, string? role, bool? active)
    {
        if (role is not null) role = Roles.Parse(role);
        lock (_gate)
        {
            if (Find(id) is not { } user) return false;
            if (active == false && id == actorId) throw new ClientError("Cannot deactivate your own account");
            if (active == false || (role is not null && role != "admin")) ProtectLastAdmin(user);
            store.Execute("UPDATE tracernest_users SET role = $r, is_active = $a WHERE id = $id",
                ("$r", role ?? user.Role), ("$a", active ?? user.IsActive ? 1 : 0), ("$id", id));
        }
        SignOutEverywhere(id);
        return true;
    }

    public bool Delete(string id)
    {
        lock (_gate)
        {
            if (Find(id) is not { } user) return false;
            ProtectLastAdmin(user);
            store.Execute("DELETE FROM tracernest_users WHERE id = $id", ("$id", id));
        }
        SignOutEverywhere(id);
        return true;
    }

    // ---- Sessions: the browser holds a random token, the database only its hash ----

    public string SignIn(User user)
    {
        var token = Json.RandomHex(32);
        var now = Json.Now();
        store.Execute("DELETE FROM tracernest_sessions WHERE expires_at <= $now", ("$now", now));
        store.Execute("INSERT INTO tracernest_sessions VALUES ($id, $u, $now, $now, $exp)",
            ("$id", SessionId(token)), ("$u", user.Id), ("$now", now), ("$exp", now + (long)options.SessionDuration.TotalMilliseconds));
        return token;
    }

    public User? Authenticate(string? token)
    {
        if (string.IsNullOrEmpty(token) || token.Length > 128) return null;
        var id = SessionId(token);
        var now = Json.Now();
        var session = store.Select("""
            SELECT user_id, last_activity_at FROM tracernest_sessions
            WHERE id = $id AND expires_at > $now AND last_activity_at > $idle
            """, r => (UserId: r.GetString(0), Seen: r.GetInt64(1)),
            ("$id", id), ("$now", now), ("$idle", now - (long)options.SessionIdleTimeout.TotalMilliseconds)).FirstOrDefault();
        if (session.UserId is null || Find(session.UserId) is not { IsActive: true } user) return null;
        // The dashboard polls every few seconds; avoid turning each poll into a write.
        var refreshAfter = Math.Min(30_000, options.SessionIdleTimeout.TotalMilliseconds / 4);
        if (now - session.Seen > refreshAfter)
            store.Execute("UPDATE tracernest_sessions SET last_activity_at = $now WHERE id = $id", ("$now", now), ("$id", id));
        return user;
    }

    public void SignOut(string? token, string userId)
    {
        if (!string.IsNullOrEmpty(token)) store.Execute("DELETE FROM tracernest_sessions WHERE id = $id", ("$id", SessionId(token)));
        CloseStreams(userId);
    }

    private void SignOutEverywhere(string userId)
    {
        store.Execute("DELETE FROM tracernest_sessions WHERE user_id = $u", ("$u", userId));
        CloseStreams(userId);
    }

    private void CloseStreams(string userId)
    {
        foreach (var (ticket, info) in _tickets)
            if (info.UserId == userId) _tickets.TryRemove(ticket, out _);
        hub.Disconnect(userId);
    }

    public string CreateTicket(string userId)
    {
        var now = Json.Now();
        foreach (var (old, info) in _tickets)
            if (info.ExpiresAt < now) _tickets.TryRemove(old, out _);
        var ticket = Json.RandomHex(24);
        _tickets[ticket] = (userId, now + 15_000);
        return ticket;
    }

    public User? RedeemTicket(string ticket) =>
        _tickets.TryRemove(ticket, out var info) && info.ExpiresAt >= Json.Now() && Find(info.UserId) is { IsActive: true } user ? user : null;

    // ---- Audit trail ----

    public void Audit(string action, User? user, string? username, string? ip, object? details = null) =>
        store.Execute("INSERT INTO tracernest_audit_logs VALUES ($id, $t, $uid, $name, $a, $ip, $d)",
            ("$id", LogEntry.NewId("audit")), ("$t", Json.Now()), ("$uid", user?.Id), ("$name", user?.Username ?? username),
            ("$a", action), ("$ip", ip), ("$d", details is null ? null : Json.Write(details)));

    private void ProtectLastAdmin(User user)
    {
        if (user is { Role: "admin", IsActive: true } && List().Count(u => u is { Role: "admin", IsActive: true }) <= 1)
            throw new ClientError("Cannot remove the only remaining admin account");
    }

    private static string Normalize(string? name) => (name ?? "").Trim().ToLowerInvariant();

    private static string SessionId(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    private static (string Hash, string Salt) HashPassword(string? password)
    {
        if (password is null or { Length: < 6 }) throw new ClientError("Password must be at least 6 characters");
        var salt = RandomNumberGenerator.GetBytes(16);
        return (Convert.ToHexString(Derive(password, salt)), Convert.ToHexString(salt));
    }

    private static byte[] Derive(string password, byte[] salt) =>
        Rfc2898DeriveBytes.Pbkdf2(password, salt, Iterations, HashAlgorithmName.SHA256, 32);

    private static User ReadUser(SqliteDataReader r) => new(
        r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt64(3), r.IsDBNull(4) ? null : r.GetInt64(4), r.GetInt64(5) != 0);
}

/// <summary>Allows 5 attempts per key in 15 minutes.</summary>
internal sealed class LoginLimiter
{
    private const int MaxAttempts = 5, MaxKeys = 10_000;
    private const long WindowMs = 15 * 60 * 1000;
    private readonly Dictionary<string, (int Count, long ResetAt)> _entries = [];

    /// <summary>Returns the seconds to wait, or null when the attempt is allowed.</summary>
    public long? Consume(string key)
    {
        var now = Json.Now();
        lock (_entries)
        {
            if (_entries.Count >= MaxKeys)
            {
                foreach (var old in _entries.Where(e => e.Value.ResetAt <= now).Select(e => e.Key).ToList()) _entries.Remove(old);
                if (_entries.Count >= MaxKeys && !_entries.ContainsKey(key)) _entries.Remove(_entries.MinBy(e => e.Value.ResetAt).Key);
            }
            var entry = _entries.TryGetValue(key, out var found) && found.ResetAt > now ? found : (Count: 0, ResetAt: now + WindowMs);
            if (entry.Count >= MaxAttempts) return Math.Max(1, (entry.ResetAt - now) / 1000);
            _entries[key] = (entry.Count + 1, entry.ResetAt);
            return null;
        }
    }

    public void Reset(params string[] keys)
    {
        lock (_entries) foreach (var key in keys) _entries.Remove(key);
    }
}
