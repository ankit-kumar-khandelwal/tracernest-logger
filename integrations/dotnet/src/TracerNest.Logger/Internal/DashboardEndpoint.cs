using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Hosting;

namespace TracerNest.Internal;

/// <summary>Serves the dashboard page and the HTTP API it uses.</summary>
internal sealed class DashboardEndpoint(
    TracerNestOptions options, IHostEnvironment environment, IHostApplicationLifetime lifetime, SqliteStore store, Accounts accounts,
    LoginLimiter limiter, LogPipeline pipeline, Retention retention, Exclusions exclusions, SseHub hub, RuntimeMonitor monitor,
    MasterKey key, Redactor redactor)
{
    private const string Cookie = "tracernest_token";
    private const int MaxJsonBytes = 1024 * 1024;
    private static readonly string Page = Resource("TracerNest.dashboard.html");
    private static readonly string Extras = Resource("TracerNest.dotnet-extras.html");
    private static readonly DateTime StartedAt = Process.GetCurrentProcess().StartTime.ToUniversalTime();

    public async Task HandleAsync(HttpContext context)
    {
        var access = await CheckAccessAsync(context);
        if (access != 200)
        {
            context.Response.StatusCode = access;
            return;
        }

        SetSecurityHeaders(context.Response);
        try { await RouteAsync(context); }
        catch (ClientError e) { await Fail(context, 400, e.Message); }
        catch (Exception e) when (!context.RequestAborted.IsCancellationRequested && !context.Response.HasStarted)
        {
            pipeline.Warn(e, "TracerNest dashboard request failed.");
            await Fail(context, 500, "Internal server error");
        }
    }

    // ---- Access gate. The dashboard's own sign-in still applies after it. ----

    private async ValueTask<int> CheckAccessAsync(HttpContext context)
    {
        if (options.Authorize is not null) return await options.Authorize(context) ? 200 : 403;
        if (environment.IsDevelopment() || options.HasInitialAdmin || HasPolicy(context)) return 200;
        pipeline.Warn(null, "TracerNest dashboard is disabled outside Development until you call " +
            "MapTracerNest().RequireAuthorization(...), set options.Authorize, or configure an initial admin.");
        return 404;
    }

    // ASP.NET Core refuses to run an endpoint with this metadata unless the authorization middleware has approved it.
    private static bool HasPolicy(HttpContext context)
    {
        var metadata = context.GetEndpoint()?.Metadata;
        return metadata is not null && metadata.GetMetadata<IAllowAnonymous>() is null &&
            (metadata.GetMetadata<IAuthorizeData>() is not null || metadata.GetMetadata<AuthorizationPolicy>() is not null);
    }

    // First-run setup grants admin to whoever gets there first, so strangers must not be able to reach it.
    private bool CanSetUp(HttpContext context) =>
        environment.IsDevelopment() || options.Authorize is not null || HasPolicy(context);

    // ---- Routing ----

    private async Task RouteAsync(HttpContext context)
    {
        var path = "/" + (context.Request.RouteValues["path"] as string ?? "").Trim('/');
        var method = context.Request.Method.ToUpperInvariant();
        if (method == "GET" && !path.StartsWith("/api/", StringComparison.Ordinal) && path != "/health")
        {
            await ServePageAsync(context);
            return;
        }

        switch (method, path)
        {
            case ("GET", "/api/auth/status"):
                await Ok(context, new { initialized = accounts.HasUsers(), setupDisabled = !CanSetUp(context) });
                return;
            case ("GET", "/api/health" or "/health"):
                await HealthAsync(context, accounts.Authenticate(Token(context)) is not null);
                return;
            case ("POST", "/api/auth/setup"):
                await SetUpAsync(context);
                return;
            case ("POST", "/api/auth/login"):
                await LoginAsync(context);
                return;
            case ("POST", "/api/auth/reset"):
                await Fail(context, 403, "Web reset is disabled. Set ResetInitialAdminPassword in the application's TracerNest options.");
                return;
            case ("POST", "/api/logs/ingest" or "/api/ingest"):
                await IngestAsync(context);
                return;
        }

        var user = accounts.Authenticate(Token(context));
        if (user is null && path == "/api/logs/stream" && context.Request.Query["ticket"].ToString() is { Length: > 0 } ticket)
            user = accounts.RedeemTicket(ticket);
        if (user is null)
        {
            await Fail(context, 401, "Unauthorized: sign in required");
            return;
        }

        var permission = PermissionFor(method, path);
        if (permission is not null && !user.Permissions.Contains(permission))
        {
            await Fail(context, 403, $"Forbidden: Role '{user.Role}' lacks permission '{permission}'");
            return;
        }
        await RouteSignedInAsync(context, user, method, path);
    }

    private static string? PermissionFor(string method, string path) => path switch
    {
        "/api/auth/me" or "/api/auth/change-password" or "/api/auth/logout" => null,
        "/api/logs/stream" or "/api/logs/stream/ticket" => "logs:stream",
        "/api/logs/export" => "logs:export",
        "/api/logs" when method == "DELETE" => "logs:clear",
        "/api/audit" => "audit:read",
        _ when path.StartsWith("/api/users", StringComparison.Ordinal) => "users:manage",
        _ when path.StartsWith("/api/alerts", StringComparison.Ordinal) => "alerts:manage",
        _ when path.StartsWith("/api/ttl", StringComparison.Ordinal) && method != "GET" => "ttl:manage",
        _ when path.StartsWith("/api/excluded-routes", StringComparison.Ordinal) && method != "GET" => "users:manage",
        _ => "logs:read",
    };

    private async Task RouteSignedInAsync(HttpContext context, User user, string method, string path)
    {
        var ip = Ip(context);
        switch (method, path)
        {
            case ("GET", "/api/auth/me"):
                await Ok(context, new { user = Describe(user) });
                return;
            case ("POST", "/api/auth/change-password"):
                accounts.ChangePassword(user.Id, Text(await ReadObjectAsync(context), "newPassword"));
                accounts.Audit("AUTH_PASSWORD_CHANGED", user, null, ip);
                await Ok(context, new { success = true, message = "Password updated successfully", token = StartSession(context, user) });
                return;
            case ("POST", "/api/auth/logout"):
                accounts.SignOut(Token(context), user.Id);
                accounts.Audit("AUTH_LOGOUT", user, null, ip);
                context.Response.Cookies.Delete(Cookie, CookieOptions(context));
                await Ok(context, new { success = true, message = "Logged out successfully" });
                return;

            case ("GET", "/api/logs"):
                await QueryAsync(context);
                return;
            case ("DELETE", "/api/logs"):
                await pipeline.FlushAsync();
                var cleared = store.Clear();
                accounts.Audit("LOGS_CLEARED", user, null, ip, new { count = cleared });
                await Ok(context, new { message = "Buffer cleared successfully", clearedCount = cleared });
                return;
            case ("GET", "/api/logs/export"):
                await ExportAsync(context, user);
                return;
            case ("POST", "/api/logs/decrypt" or "/api/logs/decrypt-payload"):
                await DecryptAsync(context);
                return;
            case ("POST", "/api/logs/stream/ticket"):
                await Ok(context, new { ticket = accounts.CreateTicket(user.Id), expiresIn = 15 });
                return;
            case ("GET", "/api/logs/stream"):
                await StreamAsync(context, user);
                return;

            case ("GET", "/api/http/slowest"):
                await pipeline.FlushAsync();
                await Ok(context, Slowest(context.Request.Query));
                return;
            case ("GET", "/api/metrics"):
                await Ok(context, new { stats = Stats() });
                return;
            case ("GET", "/api/runtime/metrics"):
                await Ok(context, monitor.Snapshot());
                return;

            case ("GET", "/api/ttl"):
                await Ok(context, new { rules = retention.Rules, defaultTtlSeconds = retention.DefaultTtlSeconds, totalPurged = pipeline.Purged });
                return;
            case ("POST", "/api/ttl/rules"):
                var ttl = await ReadObjectAsync(context);
                long.TryParse(Text(ttl, "ttlSeconds"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var seconds);
                var rule = retention.Add(Text(ttl, "name"), Text(ttl, "level"), Text(ttl, "source"), Text(ttl, "pattern"), seconds);
                accounts.Audit("TTL_RULE_CREATED", user, null, ip, new { rule });
                await Write(context, 201, new { rule });
                return;
            case ("POST", "/api/ttl/purge"):
                var purged = pipeline.Purge();
                accounts.Audit("TTL_MANUAL_PURGE", user, null, ip, new { purgedCount = purged });
                await Ok(context, new { purged, remaining = store.Counts().All });
                return;

            case ("GET", "/api/users"):
                await Ok(context, new { users = accounts.List().Select(Describe) });
                return;
            case ("POST", "/api/users"):
                var body = await ReadObjectAsync(context);
                var created = accounts.Create(Text(body, "username"), Text(body, "password"), Text(body, "role"));
                accounts.Audit("USER_CREATED", user, null, ip, new { createdUser = created.Username, role = created.Role });
                await Write(context, 201, new { user = Describe(created) });
                return;

            case ("GET", "/api/audit"):
                await Ok(context, AuditTrail());
                return;
            case ("GET", "/api/excluded-routes"):
                await Ok(context, new { rules = exclusions.List(), staticCount = exclusions.StaticCount });
                return;
            case ("POST", "/api/excluded-routes"):
                var route = await ReadObjectAsync(context);
                var added = exclusions.Add(Text(route, "path"), Text(route, "method"), Text(route, "description"));
                accounts.Audit("EXCLUDED_ROUTE_ADDED", user, null, ip, new { path = added.Path, method = added.Method });
                await Write(context, 201, new { rule = added });
                return;

            case ("GET", "/api/alerts"):
                await Ok(context, new { configs = Array.Empty<object>() });
                return;
            case ("POST", "/api/alerts" or "/api/alerts/test"):
                await Fail(context, 501, "Alerts are not available in the .NET package yet");
                return;
        }

        if (await RouteItemAsync(context, user, method, path.Split('/', StringSplitOptions.RemoveEmptyEntries), ip)) return;
        await Fail(context, 404, "Route not found");
    }

    /// <summary>Routes that contain an ID: /api/{collection}/{id}[/{action}] and /api/ttl/rules/{id}.</summary>
    private async Task<bool> RouteItemAsync(HttpContext context, User user, string method, string[] parts, string ip)
    {
        switch (method, parts)
        {
            case ("DELETE", ["api", "ttl", "rules", var id]):
                if (!retention.Remove(id)) return false;
                accounts.Audit("TTL_RULE_DELETED", user, null, ip, new { ruleId = id });
                await Ok(context, new { message = "TTL rule deleted" });
                return true;

            case ("DELETE", ["api", "users", var id]):
                if (!accounts.Delete(id)) return false;
                accounts.Audit("USER_DELETED", user, null, ip, new { targetUserId = id });
                await Ok(context, new { message = "User deleted" });
                return true;
            case ("POST", ["api", "users", var id, "activate" or "deactivate"]):
                var active = parts[3] == "activate";
                if (!accounts.Update(id, user.Id, null, active)) return false;
                accounts.Audit(active ? "USER_ACTIVATED" : "USER_DEACTIVATED", user, null, ip, new { targetUserId = id });
                await Ok(context, new { message = active ? "User account activated" : "User account deactivated", isActive = active });
                return true;
            case ("PUT" or "PATCH", ["api", "users", var id]):
                var body = await ReadObjectAsync(context);
                var role = Text(body, "role");
                bool? isActive = bool.TryParse(Text(body, "isActive") ?? Text(body, "active"), out var parsed) ? parsed : null;
                if (role is null && isActive is null) throw new ClientError("Role or active status is required");
                if (!accounts.Update(id, user.Id, role, isActive)) return false;
                accounts.Audit("USER_UPDATED", user, null, ip, new { targetUserId = id, role, isActive });
                await Ok(context, new { message = "User updated", role, isActive });
                return true;

            case ("POST" or "PATCH", ["api", "excluded-routes", var id, "toggle"]):
                if (exclusions.Toggle(id) is not { } rule) return false;
                accounts.Audit("EXCLUDED_ROUTE_TOGGLED", user, null, ip, new { ruleId = id, enabled = rule.Enabled });
                await Ok(context, new { rule });
                return true;
            case ("DELETE", ["api", "excluded-routes", var id]):
                if (!exclusions.Remove(id)) return false;
                accounts.Audit("EXCLUDED_ROUTE_DELETED", user, null, ip, new { ruleId = id });
                await Ok(context, new { message = "Exclusion rule deleted" });
                return true;
        }
        return false;
    }

    // ---- Sign-in ----

    private async Task SetUpAsync(HttpContext context)
    {
        if (!CanSetUp(context))
        {
            await Fail(context, 403, "Web administrator setup is disabled. Configure an initial admin in the TracerNest options.");
            return;
        }
        var body = await ReadObjectAsync(context);
        var user = accounts.Create(Text(body, "username"), Text(body, "password"), "admin", firstOnly: true);
        accounts.Audit("ROOT_ADMIN_SETUP", user, null, Ip(context));
        await Write(context, 201, new { token = StartSession(context, user), user = Describe(user) });
    }

    private async Task LoginAsync(HttpContext context)
    {
        var body = await ReadObjectAsync(context);
        var (username, password) = (Text(body, "username")?.Trim().ToLowerInvariant(), Text(body, "password"));
        if (string.IsNullOrEmpty(username) || string.IsNullOrEmpty(password)) throw new ClientError("Username and password are required");

        var ip = Ip(context);
        string[] keys = ["ip:" + ip, "user:" + username];
        foreach (var k in keys)
        {
            if (limiter.Consume(k) is not { } wait) continue;
            context.Response.Headers.RetryAfter = wait.ToString(CultureInfo.InvariantCulture);
            await Fail(context, 429, $"Too many login attempts. Please try again in {wait} seconds.");
            return;
        }

        if (accounts.Verify(username, password) is not { } user)
        {
            accounts.Audit("AUTH_LOGIN_FAILED", null, username.Length > 64 ? username[..64] : username, ip);
            await Fail(context, 401, "Invalid username or password");
            return;
        }
        limiter.Reset(keys);
        accounts.Audit("AUTH_LOGIN_SUCCESS", user, null, ip);
        await Ok(context, new { token = StartSession(context, user), user = Describe(user), mustChangePassword = false });
    }

    private string StartSession(HttpContext context, User user)
    {
        var token = accounts.SignIn(user);
        var cookie = CookieOptions(context);
        cookie.MaxAge = options.SessionDuration;
        context.Response.Cookies.Append(Cookie, token, cookie);
        return token;
    }

    private static CookieOptions CookieOptions(HttpContext context) => new()
    {
        HttpOnly = true, Secure = context.Request.IsHttps, SameSite = SameSiteMode.Lax, Path = "/", IsEssential = true,
    };

    private static string? Token(HttpContext context) =>
        context.Request.Headers.Authorization.ToString() is var h && h.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            ? h[7..].Trim() : context.Request.Cookies[Cookie];

    private static object Describe(User u) => new
    {
        id = u.Id, username = u.Username, role = u.Role, permissions = u.Permissions, createdAt = u.CreatedAt,
        lastLoginAt = u.LastLoginAt, isActive = u.IsActive, mustChangePassword = false,
    };

    // ---- Logs ----

    private static LogQuery ParseQuery(IQueryCollection q, int defaultLimit, int maxLimit)
    {
        string? Get(string name) => q[name].ToString() is { Length: > 0 } s ? s : null;
        long? Number(string name) => long.TryParse(Get(name), NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) && n >= 0 ? n : null;
        return new LogQuery(Get("search"), Get("isRegex") == "true", Get("level"), Get("source"), Get("traceId"), Get("id"),
            Number("from"), Number("to"),
            (int)Math.Clamp(Number("limit") ?? defaultLimit, 1, maxLimit), (int)Math.Min(Number("offset") ?? 0, int.MaxValue),
            (Get("order") ?? Get("sort"))?.ToLowerInvariant() is "asc" or "time_asc", Get("sortBy") == "level");
    }

    private async Task QueryAsync(HttpContext context)
    {
        await pipeline.FlushAsync();
        var q = ParseQuery(context.Request.Query, 100, 1000);
        var (logs, total) = store.Query(q);
        if (context.Request.Query["decrypt"] == "true") logs.ForEach(Decrypt);
        await Ok(context, new { logs, total, offset = q.Offset, limit = q.Limit, counts = store.Counts() });
    }

    private async Task ExportAsync(HttpContext context, User user)
    {
        await pipeline.FlushAsync();
        var format = context.Request.Query["format"].ToString().ToLowerInvariant() is ("csv" or "ndjson") and var f ? f : "json";
        var logs = store.Query(ParseQuery(context.Request.Query, 10_000, 10_000)).Logs;
        if (context.Request.Query["decrypt"] == "true") logs.ForEach(Decrypt);
        accounts.Audit("LOGS_EXPORTED", user, null, Ip(context), new { format, count = logs.Count });

        context.Response.Headers.ContentDisposition = $"attachment; filename=\"tracernest-export-{Json.Now()}.{format}\"";
        context.Response.ContentType = format switch
        {
            "csv" => "text/csv; charset=utf-8",
            "ndjson" => "application/x-ndjson; charset=utf-8",
            _ => "application/json; charset=utf-8",
        };
        var text = new StringBuilder();
        if (format == "json") text.Append(Json.Write(logs));
        else if (format == "ndjson") text.AppendJoin('\n', logs.Select(Json.Write));
        else
        {
            text.Append("id,timestamp,iso_time,level,source,message,url,status\n");
            text.AppendJoin('\n', logs.Select(l =>
            {
                var http = Metadata(l)?["http"];
                return string.Join(',', Csv(l.Id), l.Timestamp, Csv(DateTimeOffset.FromUnixTimeMilliseconds(l.Timestamp).ToString("O")),
                    Csv(l.Level), Csv(l.Source), Csv(l.Message), Csv(http?["url"]?.ToString()), http?["statusCode"]?.ToString());
            }));
        }
        await context.Response.WriteAsync(text.ToString(), context.RequestAborted);
    }

    // A leading quote stops spreadsheets from running cells as formulas.
    private static string Csv(string? value)
    {
        value ??= "";
        if (value.Length > 0 && "=+-@\t\r".Contains(value[0])) value = "'" + value;
        return $"\"{value.Replace("\"", "\"\"")}\"";
    }

    private async Task DecryptAsync(HttpContext context)
    {
        var body = await ReadObjectAsync(context);
        try
        {
            var decrypted = PayloadCrypto.Decrypt(body["payload"] ?? body, Text(body, "key") is { Length: > 0 } k ? k : key.Value);
            await Ok(context, new { success = true, decrypted });
        }
        catch (Exception e) when (e is CryptographicException or FormatException or ArgumentException)
        {
            await Write(context, 400, new { success = false, error = "Decryption failed or invalid payload" });
        }
    }

    private void Decrypt(LogEntry entry)
    {
        if (Metadata(entry) is not { } metadata || metadata["http"] is not JsonObject http) return;
        foreach (var name in (string[])["requestBody", "responseBody"])
        {
            if (http[name] is not JsonObject payload) continue;
            try { http[name] = PayloadCrypto.Decrypt(payload, key.Value)?.DeepClone(); }
            catch (Exception e) when (e is CryptographicException or FormatException or ArgumentException) { } // Written with another key.
        }
        entry.MetadataJson = metadata.ToJsonString(Json.Options);
    }

    private static JsonObject? Metadata(LogEntry entry) =>
        entry.MetadataJson is null ? null : JsonNode.Parse(entry.MetadataJson) as JsonObject;

    private async Task IngestAsync(HttpContext context)
    {
        var expected = options.IngestApiKey ?? key.Value;
        var headers = context.Request.Headers;
        string?[] offered = [headers["x-tracernest-key"], headers["x-tracenest-key"], headers["x-api-key"], Token(context)];
        if (!offered.Any(o => !string.IsNullOrEmpty(o) && SameSecret(o, expected)) && accounts.Authenticate(Token(context)) is null)
        {
            await Fail(context, 401, "Unauthorized: Valid API key (x-tracernest-key) or Bearer token required for log ingestion");
            return;
        }

        var body = await ReadJsonAsync(context);
        var items = body as JsonArray ?? (body as JsonObject)?["logs"] as JsonArray ?? new JsonArray(body?.DeepClone());
        var ids = new List<string>();
        foreach (var item in items.OfType<JsonObject>())
        {
            var entry = ToEntry(item);
            pipeline.Record(entry);
            ids.Add(entry.Id);
        }
        await Ok(context, new { success = true, count = ids.Count, ids });
    }

    private LogEntry ToEntry(JsonObject item)
    {
        var framework = Text(item, "framework");
        var source = Text(item, "source") ?? framework ?? "external";
        var timestamp = Json.Now();
        if (item["timestamp"] is JsonValue t)
        {
            if (t.TryGetValue(out double ms) && ms is > 0 and < 253402300799999) timestamp = (long)ms;
            else if (t.TryGetValue(out string? s) &&
                     DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date))
                timestamp = date.ToUnixTimeMilliseconds();
        }

        // Payloads another service has already encrypted must survive redaction intact.
        var metadata = (item["metadata"] ?? item["context"]) as JsonObject;
        var safe = redactor.Json(metadata) as JsonObject;
        if (metadata?["http"] is JsonObject http && safe?["http"] is JsonObject safeHttp)
        {
            foreach (var name in (string[])["requestBody", "responseBody"])
            {
                if (http[name] is JsonObject { } sent && sent["ciphertext"] is not null && sent["authTag"] is not null)
                    safeHttp[name] = sent.DeepClone();
                else if (options.EncryptPayloads && safeHttp[name] is JsonObject or JsonArray)
                    safeHttp[name] = PayloadCrypto.Encrypt(safeHttp[name]!.ToJsonString(Json.Options), key.Value);
            }
        }

        var message = redactor.Text(Text(item, "message") ?? Text(item, "msg") ?? Text(item, "raw") ?? "Telemetry event");
        return new LogEntry
        {
            Id = Text(item, "id") is { Length: > 0 and <= 128 } id ? id : LogEntry.NewId("log_ing"),
            Timestamp = timestamp,
            Level = NormalizeLevel(Text(item, "level")),
            Source = source.Length > 64 ? source[..64] : source,
            Message = message,
            Raw = Text(item, "raw") is { } raw ? redactor.Text(raw) : message,
            MetadataJson = safe?.ToJsonString(Json.Options),
            Tags = item["tags"] is JsonArray tags
                ? tags.Take(64).Select(x => redactor.Text(x?.ToString())).ToArray() : [framework ?? source, "external"],
        };
    }

    private static string NormalizeLevel(string? raw)
    {
        if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var n))
            return n >= 50 ? "error" : n >= 40 ? "warn" : n <= 20 ? "debug" : "info";
        return raw?.Trim().ToLowerInvariant() switch
        {
            "error" or "err" or "fatal" or "critical" or "crit" or "emerg" or "emergency" or "alert" => "error",
            "warn" or "warning" => "warn",
            "debug" or "trace" or "silly" or "verbose" => "debug",
            _ => "info",
        };
    }

    private async Task StreamAsync(HttpContext context, User user)
    {
        var query = context.Request.Query;
        var client = hub.Connect(user.Id, query["level"].ToString() is { Length: > 0 } l ? l : null,
            query["search"].ToString() is { Length: > 0 } s ? s : null);
        if (client is null)
        {
            await Fail(context, 503, "Too many active SSE stream connections");
            return;
        }

        // Open streams would otherwise hold up application shutdown.
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, lifetime.ApplicationStopping);
        try
        {
            context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
            context.Response.ContentType = "text/event-stream";
            context.Response.Headers.CacheControl = "no-cache, no-transform";
            context.Response.Headers["X-Accel-Buffering"] = "no";
            await Send("ready", Json.Write(new { timestamp = Json.Now() }));

            // After a reconnect the browser says when it last heard from us; send what it missed.
            var replayed = new HashSet<string>();
            if (long.TryParse(query["since"], out var since) && since > 0)
            {
                await pipeline.FlushAsync();
                foreach (var entry in store.Query(new LogQuery(From: since + 1, Limit: 500, Level: query["level"])).Logs.AsEnumerable().Reverse())
                    if (replayed.Add(entry.Id)) await Send("log", Json.Write(entry));
            }

            while (true)
            {
                using var idle = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                idle.CancelAfter(TimeSpan.FromSeconds(15));
                try
                {
                    if (!await client.Reader.WaitToReadAsync(idle.Token)) return; // Signed out.
                }
                catch (OperationCanceledException) when (!stop.IsCancellationRequested)
                {
                    await Send("ping", "{}");
                    continue;
                }
                while (client.Reader.TryRead(out var message))
                    if (!replayed.Remove(message.Id)) await Send("log", message.Json);
            }
        }
        catch (Exception) when (stop.IsCancellationRequested) { }
        finally { hub.Remove(client); }

        async Task Send(string name, string data)
        {
            await context.Response.WriteAsync($"event: {name}\ndata: {data}\n\n", stop.Token);
            await context.Response.Body.FlushAsync(stop.Token);
        }
    }

    // ---- Slowest APIs ----

    private object Slowest(IQueryCollection query)
    {
        var from = long.TryParse(query["from"], out var f) ? f : 0;
        var limit = int.TryParse(query["limit"], out var n) ? Math.Clamp(n, 1, 200) : 50;
        var rows = store.Select("""
            SELECT json_extract(metadata, '$.http.method'),
                   COALESCE(json_extract(metadata, '$.http.route'), json_extract(metadata, '$.http.path')),
                   json_extract(metadata, '$.http.durationMs'), json_extract(metadata, '$.http.statusCode'),
                   COALESCE(json_extract(metadata, '$.http.slow'), 0), timestamp
            FROM tracernest_logs
            WHERE source = 'http' AND timestamp >= $from AND (expires_at IS NULL OR expires_at > $now)
              AND json_extract(metadata, '$.http.durationMs') IS NOT NULL
            ORDER BY timestamp DESC LIMIT 20000
            """,
            r => (Method: r.GetValue(0).ToString()!, Route: r.GetValue(1).ToString()!, Ms: r.GetDouble(2),
                Status: r.IsDBNull(3) ? 0 : r.GetInt64(3), Slow: r.GetInt64(4) != 0, At: r.GetInt64(5)),
            ("$from", from), ("$now", Json.Now()));

        var routes = rows.GroupBy(r => (r.Method, r.Route)).Select(g =>
        {
            var times = g.Select(r => r.Ms).Order().ToArray();
            return new
            {
                method = g.Key.Method,
                route = g.Key.Route,
                count = times.Length,
                avgMs = Math.Round(times.Average(), 1),
                p95Ms = times[(int)Math.Ceiling(times.Length * 0.95) - 1],
                maxMs = times[^1],
                slowCount = g.Count(r => r.Slow),
                errorCount = g.Count(r => r.Status >= 500),
                lastSeen = g.Max(r => r.At),
            };
        }).OrderByDescending(r => r.p95Ms).Take(limit).ToList();
        return new { thresholdMs = options.SlowRequestThreshold.TotalMilliseconds, routes };
    }

    // ---- Diagnostics ----

    private object AuditTrail()
    {
        var entries = store.Select("""
            SELECT id, timestamp, user_id, username, action, ip, details FROM tracernest_audit_logs ORDER BY timestamp DESC, rowid DESC LIMIT 100
            """, r => new
            {
                id = r.GetString(0),
                timestamp = r.GetInt64(1),
                userId = r.IsDBNull(2) ? null : r.GetString(2),
                username = r.IsDBNull(3) ? null : r.GetString(3),
                action = r.GetString(4),
                ip = r.IsDBNull(5) ? null : r.GetString(5),
                details = r.IsDBNull(6) ? null : JsonNode.Parse(r.GetString(6)),
            });
        return new { entries, total = store.Select("SELECT COUNT(*) FROM tracernest_audit_logs", r => r.GetInt64(0))[0] };
    }

    private object Stats()
    {
        var counts = store.Counts();
        return new
        {
            totalLogs = counts.All, errorCount = counts.Error, warnCount = counts.Warn, infoCount = counts.Info, debugCount = counts.Debug,
            logsPerSecond = pipeline.LogsPerSecond(),
            bufferUsagePercent = Math.Min(100, 100 * counts.All / options.MaxPersistedLogs),
            memoryUsageMb = Mb(GC.GetTotalMemory(false)),
            uptimeSeconds = Uptime(),
            expiredLogsPurged = pipeline.Purged,
            droppedLogs = pipeline.Dropped,
            storage = store.Health(),
            stream = hub.Stats(),
        };
    }

    private async Task HealthAsync(HttpContext context, bool detailed)
    {
        LevelCounts? counts = null;
        try { counts = store.Counts(); } catch (Exception e) { pipeline.Warn(e, "TracerNest could not read its database."); }
        var status = counts is null ? "unhealthy" : store.IsDegraded ? "degraded" : "healthy";
        var span = TimeSpan.FromSeconds(Uptime());
        var uptimeFormatted = $"{(span.Days > 0 ? span.Days + "d " : "")}{(span.Hours > 0 ? span.Hours + "h " : "")}{(span.Minutes > 0 ? span.Minutes + "m " : "")}{span.Seconds}s";
        var code = counts is null ? 503 : 200;
        if (!detailed)
        {
            await Write(context, code, new { status, uptime = Uptime(), uptimeFormatted, timestamp = DateTime.UtcNow.ToString("O") });
            return;
        }

        var used = GC.GetTotalMemory(false);
        var total = Math.Max(used, GC.GetGCMemoryInfo().TotalCommittedBytes);
        await Write(context, code, new
        {
            status,
            uptime = Uptime(),
            uptimeFormatted,
            timestamp = DateTime.UtcNow.ToString("O"),
            // The shared dashboard reads the runtime version from "nodeVersion".
            process = new
            {
                pid = Environment.ProcessId, nodeVersion = RuntimeInformation.FrameworkDescription,
                platform = RuntimeInformation.OSDescription, arch = RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant(),
            },
            memory = new { heapUsedMb = Mb(used), heapTotalMb = Mb(total), rssMb = Mb(Environment.WorkingSet), heapUsagePercent = 100 * used / total },
            database = new { status = counts is null ? "error" : "connected", dialect = "sqlite", hasUsers = counts is not null && accounts.HasUsers() },
            storage = store.Health(),
            logs = new
            {
                bufferCount = counts?.All ?? 0, capacity = options.MaxPersistedLogs,
                bufferUsagePercent = Math.Min(100, 100 * (counts?.All ?? 0) / options.MaxPersistedLogs),
                totalPurged = pipeline.Purged, throughputPerSec = pipeline.LogsPerSecond(), dropped = pipeline.Dropped,
            },
            stream = hub.Stats(),
        });
    }

    private static long Uptime() => (long)(DateTime.UtcNow - StartedAt).TotalSeconds;
    private static double Mb(long bytes) => Math.Round(bytes / 1024d / 1024d, 2);

    // ---- Page ----

    private async Task ServePageAsync(HttpContext context)
    {
        var nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(16));
        context.Response.Headers.ContentSecurityPolicy =
            $"default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
            "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
        context.Response.ContentType = "text/html; charset=utf-8";

        // JsonSerializer's default encoder escapes <, > and &, which makes the value safe inside a script element.
        var basePath = JsonSerializer.Serialize(context.Request.PathBase + options.BasePath);
        var end = Page.LastIndexOf("</body>", StringComparison.Ordinal);
        var html = string.Concat(Page.AsSpan(0, end), Extras, Page.AsSpan(end))
            .Replace("<head>", $"<head>\n  <script>window.__TRACERNEST_BASE_PATH__ = {basePath};</script>")
            .Replace("<title>TracerNest-Logger Console</title>", $"<title>{HtmlEncoder.Default.Encode(options.Title)}</title>")
            .Replace("<script>", $"<script nonce=\"{nonce}\">");
        await context.Response.WriteAsync(html, context.RequestAborted);
    }

    private static string Resource(string name)
    {
        using var reader = new StreamReader(typeof(DashboardEndpoint).Assembly.GetManifestResourceStream(name)!);
        return reader.ReadToEnd();
    }

    // ---- HTTP helpers ----

    private static void SetSecurityHeaders(HttpResponse response)
    {
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.XFrameOptions = "DENY";
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.Headers.CacheControl = "no-store";
    }

    private static string Ip(HttpContext context) => CaptureMiddleware.ClientIp(context.Connection.RemoteIpAddress);

    private static bool SameSecret(string a, string b) =>
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(a)), SHA256.HashData(Encoding.UTF8.GetBytes(b)));

    private static string? Text(JsonObject o, string name) => o[name] is JsonValue v ? v.ToString() : null;

    private static async Task<JsonObject> ReadObjectAsync(HttpContext context) =>
        await ReadJsonAsync(context) as JsonObject ?? throw new ClientError("A JSON object is required");

    private static async Task<JsonNode?> ReadJsonAsync(HttpContext context)
    {
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await context.Request.Body.ReadAsync(chunk, context.RequestAborted)) > 0)
        {
            if (buffer.Length + read > MaxJsonBytes) throw new ClientError("Request body exceeds the 1 MB limit");
            buffer.Write(chunk, 0, read);
        }
        try
        {
            var node = JsonNode.Parse(buffer.ToArray());
            if (node is JsonObject o) _ = o.Count; // Reports duplicate keys here rather than later.
            return node;
        }
        catch (Exception e) when (e is JsonException or ArgumentException) { throw new ClientError("Invalid JSON"); }
    }

    private static Task Ok(HttpContext context, object value) => Write(context, 200, value);
    private static Task Fail(HttpContext context, int status, string error) => Write(context, status, new { error });

    private static Task Write(HttpContext context, int status, object value)
    {
        context.Response.StatusCode = status;
        context.Response.ContentType = "application/json; charset=utf-8";
        return context.Response.WriteAsync(JsonSerializer.Serialize(value, value.GetType(), Json.Options), context.RequestAborted);
    }
}
