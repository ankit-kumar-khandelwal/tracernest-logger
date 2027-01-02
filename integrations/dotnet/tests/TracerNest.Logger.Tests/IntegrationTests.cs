using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using TracerNest.Internal;

namespace TracerNest.Tests;

public class IntegrationTests
{
    [Fact]
    public async Task Records_requests_with_trace_body_and_redaction()
    {
        string? trace = null;
        await using var t = await TestApp.StartAsync(pipeline: app => app.MapPost("/orders/{id:int}", (int id, JsonObject body) =>
        {
            trace = Activity.Current!.TraceId.ToHexString();
            return new { id, apiToken = "resp-secret", echo = body["item"]!.ToString() };
        }));
        await t.SetUpAsync();

        using var request = new HttpRequestMessage(HttpMethod.Post, "/orders/7?api_key=url-secret&page=1")
        {
            Content = JsonContent.Create(new { item = "book", password = "req-secret" }),
        };
        request.Headers.Add("Authorization", "Bearer header-secret");
        request.Headers.Add("Cookie", "sid=cookie-secret");
        var response = await t.Client.SendAsync(request);
        Assert.Equal("book", (await response.Content.ReadFromJsonAsync<JsonObject>())!["echo"]!.ToString());

        var raw = (await t.LogsAsync("source=http"))[0]!;
        var http = raw["metadata"]!["http"]!;
        Assert.Equal("POST", http["method"]!.ToString());
        Assert.Equal("/orders/7", http["path"]!.ToString());
        Assert.Equal("/orders/{id:int}", http["route"]!.ToString());
        Assert.Equal(200, (int)http["statusCode"]!);
        Assert.Equal("127.0.0.1", http["clientIp"]!.ToString());
        Assert.True((double)http["durationMs"]! >= 0);
        Assert.Equal(trace, raw["metadata"]!["trace"]!["traceId"]!.ToString());
        Assert.NotNull(http["requestBody"]!["ciphertext"]);
        Assert.DoesNotContain("book", raw.ToJsonString());

        var open = (await t.LogsAsync("source=http&decrypt=true"))[0]!;
        Assert.Equal("book", open["metadata"]!["http"]!["requestBody"]!["item"]!.ToString());
        Assert.Equal("book", open["metadata"]!["http"]!["responseBody"]!["echo"]!.ToString());
        foreach (var secret in new[] { "req-secret", "resp-secret", "url-secret", "header-secret", "cookie-secret" })
            Assert.DoesNotContain(secret, open.ToJsonString());

        Assert.Single((await t.GetAsync($"/api/logs?traceId={trace}&source=http"))["logs"]!.AsArray());
    }

    [Fact]
    public async Task Records_unhandled_and_handled_exceptions()
    {
        await using var t = await TestApp.StartAsync(environment: "Production",
            configure: o => { o.InitialAdminUsername = "admin"; o.InitialAdminPassword = TestApp.Password; },
            pipeline: app =>
            {
                app.MapGet("/boom", void () => throw new InvalidOperationException("boom password=hunter2"));
                app.UseWhen(c => c.Request.Query.ContainsKey("handled"), b =>
                    b.UseExceptionHandler(h => h.Run(c => { c.Response.StatusCode = 503; return c.Response.WriteAsync("sorry"); })));
            });
        Assert.Equal(HttpStatusCode.InternalServerError, (await t.Client.GetAsync("/boom")).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await t.Client.GetAsync("/boom?handled=1")).StatusCode);
        await t.Client.PostAsJsonAsync("/tracernest/api/auth/login", new { username = "admin", password = TestApp.Password });

        var logs = await t.LogsAsync("source=http&order=asc", 2);
        Assert.Equal([500, 503], logs.Select(l => (int)l!["metadata"]!["http"]!["statusCode"]!));
        foreach (var log in logs)
        {
            Assert.Equal("error", log!["level"]!.ToString());
            Assert.Equal("System.InvalidOperationException", log["metadata"]!["error"]!["type"]!.ToString());
            Assert.DoesNotContain("hunter2", log.ToJsonString());
        }
    }

    [Fact]
    public async Task Captures_ILogger_output_without_secrets()
    {
        await using var t = await TestApp.StartAsync();
        await t.SetUpAsync();
        var logger = t.App.Services.GetRequiredService<ILoggerFactory>().CreateLogger("Shop.Orders");
        logger.LogError(new Exception("db down"), "Order {OrderId} failed for {Password}", 42, "pa55");

        var log = (await t.LogsAsync("source=app&search=" + Uri.EscapeDataString("Order 42")))[0]!;
        Assert.Equal("error", log["level"]!.ToString());
        Assert.Equal("Shop.Orders", log["metadata"]!["category"]!.ToString());
        Assert.Equal(42, (int)log["metadata"]!["properties"]!["OrderId"]!);
        Assert.Equal("db down", log["metadata"]!["error"]!["message"]!.ToString());
        Assert.DoesNotContain("pa55", log.ToJsonString());
    }

    [Fact]
    public async Task Viewing_the_dashboard_records_nothing()
    {
        await using var t = await TestApp.StartAsync(services: s => s.AddLogging(b => b.SetMinimumLevel(LogLevel.Trace)
            .AddFilter("Microsoft", LogLevel.Trace)));
        await t.SetUpAsync();
        await t.Client.GetAsync("/tracernest");
        await t.GetAsync("/api/metrics");
        await Task.Delay(200);
        var allLogs = (await t.GetAsync("/api/logs?limit=1000"))["logs"]!.AsArray();
        Assert.DoesNotContain(allLogs, l => l?["source"]?.ToString() == "http");
        var nonLifetimeLogs = new JsonArray(allLogs
            .Where(l => l?["metadata"]?["category"]?.ToString() != "Microsoft.Hosting.Lifetime")
            .Select(l => l!.DeepClone())
            .ToArray());
        Assert.DoesNotContain("/tracernest", nonLifetimeLogs.ToJsonString());
    }

    [Theory]
    [InlineData("none", HttpStatusCode.NotFound)]
    [InlineData("anonymous", HttpStatusCode.NotFound)]
    [InlineData("policy", HttpStatusCode.Unauthorized)]
    [InlineData("callback-deny", HttpStatusCode.Forbidden)]
    [InlineData("callback-allow", HttpStatusCode.OK)]
    [InlineData("admin", HttpStatusCode.OK)]
    public async Task Dashboard_is_closed_outside_Development_until_configured(string mode, HttpStatusCode expected)
    {
        await using var t = await TestApp.StartAsync(environment: "Production",
            configure: o =>
            {
                if (mode.StartsWith("callback")) o.Authorize = _ => ValueTask.FromResult(mode == "callback-allow");
                if (mode == "admin") { o.InitialAdminUsername = "admin"; o.InitialAdminPassword = TestApp.Password; }
            },
            services: s =>
            {
                s.AddAuthentication("test").AddScheme<AuthenticationSchemeOptions, HeaderAuth>("test", null);
                s.AddAuthorization();
            },
            dashboard: d =>
            {
                if (mode is "policy" or "anonymous") d.RequireAuthorization();
                if (mode == "anonymous") d.AllowAnonymous();
            });
        foreach (var path in new[] { "/tracernest", "/tracernest/api/auth/status", "/tracernest/api/health" })
            Assert.Equal(expected, (await t.Client.GetAsync(path)).StatusCode);
        if (mode == "admin")
            Assert.Equal(HttpStatusCode.Forbidden, (await t.Client.PostAsJsonAsync(
                "/tracernest/api/auth/setup", new { username = "evil", password = "evil-password" })).StatusCode);
        if (mode == "policy")
        {
            // The policy opens the page; the dashboard's own sign-in still protects the data.
            t.Client.DefaultRequestHeaders.Add("X-Test-User", "1");
            Assert.Equal(HttpStatusCode.OK, (await t.Client.GetAsync("/tracernest")).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await t.Client.GetAsync("/tracernest/api/logs")).StatusCode);
        }
    }

    [Fact]
    public async Task Page_reuses_the_shared_dashboard_with_a_script_nonce()
    {
        await using var t = await TestApp.StartAsync(o => o.BasePath = "ops/logs/");
        var r = await t.Client.GetAsync("/ops/logs/");
        var html = await r.Content.ReadAsStringAsync();
        var csp = r.Headers.GetValues("Content-Security-Policy").Single();
        var nonce = csp.Split("'nonce-")[1].Split('\'')[0];
        Assert.Contains("window.__TRACERNEST_BASE_PATH__ = \"/ops/logs\"", html);
        Assert.Contains("viewSlowest", html);
        Assert.DoesNotContain("<script>", html);
        Assert.Equal(3, html.Split($"<script nonce=\"{nonce}\">").Length - 1);
    }

    [Fact]
    public async Task Streams_live_logs_and_replays_missed_ones()
    {
        await using var t = await TestApp.StartAsync(pipeline: app => app.MapGet("/hi", () => "hi"));
        await t.SetUpAsync();
        Assert.Equal(HttpStatusCode.OK, (await t.Client.GetAsync("/hi?n=old")).StatusCode);
        await t.LogsAsync("source=http");

        var ticket = (await (await t.Client.PostAsync("/tracernest/api/logs/stream/ticket", null)).Content.ReadFromJsonAsync<JsonObject>())!["ticket"];
        using var anonymous = new HttpClient { BaseAddress = t.Client.BaseAddress };
        using var stream = await anonymous.GetAsync($"/tracernest/api/logs/stream?since=1&ticket={ticket}", HttpCompletionOption.ResponseHeadersRead);
        Assert.Equal("text/event-stream", stream.Content.Headers.ContentType!.MediaType);
        // Tickets work once.
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync($"/tracernest/api/logs/stream?ticket={ticket}")).StatusCode);

        using var reader = new StreamReader(await stream.Content.ReadAsStreamAsync());
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        async Task Until(string text)
        {
            while (await reader.ReadLineAsync(timeout.Token) is { } line) if (line.Contains(text)) return;
            Assert.Fail($"Stream ended before '{text}'");
        }
        await Until("event: ready");
        await Until("n=old");
        await t.Client.GetAsync("/hi?n=new");
        await Until("n=new");

        // Signing out closes the stream.
        await t.Client.PostAsync("/tracernest/api/auth/logout", null);
        while (await reader.ReadLineAsync(timeout.Token) is not null) { }
    }

    [Fact]
    public async Task Open_stream_does_not_block_shutdown()
    {
        var t = await TestApp.StartAsync();
        await t.SetUpAsync();
        using var stream = await t.Client.GetAsync("/tracernest/api/logs/stream", HttpCompletionOption.ResponseHeadersRead);
        var watch = Stopwatch.StartNew();
        await t.App.StopAsync();
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(5), $"Shutdown took {watch.Elapsed}");
        await t.App.DisposeAsync();
    }

    [Fact]
    public async Task Lists_slowest_routes_and_tags_slow_requests()
    {
        await using var t = await TestApp.StartAsync(o => o.SlowRequestThreshold = TimeSpan.FromMilliseconds(150), pipeline: app =>
        {
            app.MapGet("/fast", () => "ok");
            app.MapGet("/slow/{id}", async (string id) => { await Task.Delay(200); return id; });
        });
        await t.SetUpAsync();
        await t.Client.GetAsync("/fast");
        await t.Client.GetAsync("/slow/a");
        await t.Client.GetAsync("/slow/b");
        var logs = await t.LogsAsync("source=http", 3);
        Assert.Equal(2, logs.Count(l => l!["tags"]?[0]?.ToString() == "slow"));

        var result = await t.GetAsync("/api/http/slowest");
        var first = result["routes"]![0]!;
        Assert.Equal(("/slow/{id}", 2, 2), (first["route"]!.ToString(), (int)first["count"]!, (int)first["slowCount"]!));
        Assert.Equal(150, (int)result["thresholdMs"]!);
    }

    [Fact]
    public async Task Enforces_roles_and_protects_the_last_admin()
    {
        await using var t = await TestApp.StartAsync();
        await t.SetUpAsync();
        Assert.Equal(HttpStatusCode.BadRequest, (await t.Client.PostAsJsonAsync(
            "/tracernest/api/auth/setup", new { username = "second", password = "password2" })).StatusCode);
        var created = await t.Client.PostAsJsonAsync("/tracernest/api/users", new { username = "vera", password = "viewer-pass", role = "viewer" });
        var vera = (await created.Content.ReadFromJsonAsync<JsonObject>())!["user"]!["id"]!.ToString();
        var admin = (await t.GetAsync("/api/auth/me"))["user"]!["id"]!.ToString();
        Assert.Equal(HttpStatusCode.BadRequest, (await t.Client.DeleteAsync("/tracernest/api/users/" + admin)).StatusCode);

        using var viewer = new HttpClient { BaseAddress = t.Client.BaseAddress };
        var login = await viewer.PostAsJsonAsync("/tracernest/api/auth/login", new { username = "VERA", password = "viewer-pass" });
        Assert.Contains("httponly", login.Headers.GetValues("Set-Cookie").Single().ToLowerInvariant());
        Assert.Equal(HttpStatusCode.OK, (await viewer.GetAsync("/tracernest/api/logs")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await viewer.DeleteAsync("/tracernest/api/logs")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await viewer.GetAsync("/tracernest/api/users")).StatusCode);

        await t.Client.PostAsync($"/tracernest/api/users/{vera}/deactivate", null);
        Assert.Equal(HttpStatusCode.Unauthorized, (await viewer.GetAsync("/tracernest/api/logs")).StatusCode);
        Assert.Contains("USER_DEACTIVATED", (await t.GetAsync("/api/audit")).ToJsonString());
    }

    [Fact]
    public async Task Applies_exclusions_added_in_the_dashboard()
    {
        await using var t = await TestApp.StartAsync(o => o.ExcludePaths.Add("/static"), pipeline: app => app.MapGet("/{**p}", () => "x"));
        await t.SetUpAsync();
        var add = await t.Client.PostAsJsonAsync("/tracernest/api/excluded-routes", new { path = "/pay/*", method = "GET" });
        Assert.Equal(HttpStatusCode.Created, add.StatusCode);
        foreach (var p in new[] { "/static/a", "/pay/card", "/pay/a/b" }) await t.Client.GetAsync(p);
        Assert.Equal("/pay/a/b", (await t.LogsAsync("source=http"))[0]!["metadata"]!["http"]!["path"]!.ToString());
    }

    [Fact]
    public async Task Deletes_expired_and_surplus_logs()
    {
        await using var t = await TestApp.StartAsync(o =>
        {
            o.MaxPersistedLogs = 5;
            o.CleanupInterval = TimeSpan.FromMilliseconds(100);
            o.TtlRules.Add(new TracerNestTtlRule { Level = "warn", Ttl = TimeSpan.FromSeconds(1) });
        });
        await t.SetUpAsync();
        var logger = t.App.Services.GetRequiredService<ILoggerFactory>().CreateLogger("x");
        for (var i = 0; i < 20; i++) logger.LogError("surplus {I}", i);
        var logs = await t.LogsAsync("search=surplus&limit=100", 5);
        Assert.Contains("19", logs[0]!["message"]!.ToString());

        logger.LogWarning("short-lived");
        await t.LogsAsync("search=short-lived");
        await Task.Delay(1500);
        var store = t.App.Services.GetRequiredService<SqliteStore>();
        Assert.Equal(0, store.Select("SELECT COUNT(*) FROM tracernest_logs WHERE message = 'short-lived'", r => r.GetInt32(0))[0]);
    }

    [Fact]
    public async Task Ingests_exports_and_survives_a_restart()
    {
        const string key = "ingest-key-0123456789";
        var t = await TestApp.StartAsync(o => o.IngestApiKey = key);
        await t.SetUpAsync();
        using var remote = new HttpClient { BaseAddress = t.Client.BaseAddress };
        var payload = new { logs = new[] { new { level = "fatal", message = "=cmd()", framework = "go", metadata = new { token = "ing-secret" } } } };
        Assert.Equal(HttpStatusCode.Unauthorized, (await remote.PostAsJsonAsync("/tracernest/api/logs/ingest", payload)).StatusCode);
        remote.DefaultRequestHeaders.Add("x-tracernest-key", key);
        Assert.Equal(HttpStatusCode.OK, (await remote.PostAsJsonAsync("/tracernest/api/logs/ingest", payload)).StatusCode);
        var csv = await t.Client.GetStringAsync("/tracernest/api/logs/export?format=csv&source=go");
        Assert.Contains("\"'=cmd()\"", csv);
        var directory = t.DataDirectory;
        await t.DisposeAsync();

        await using var again = await TestApp.StartAsync(dataDirectory: directory);
        var login = await again.Client.PostAsJsonAsync("/tracernest/api/auth/login", new { username = "admin", password = TestApp.Password });
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        var log = (await again.LogsAsync("source=go&isRegex=true&search=" + Uri.EscapeDataString("^=cmd")))[0]!;
        Assert.Equal("error", log["level"]!.ToString());
        Assert.DoesNotContain("ing-secret", log.ToJsonString());
    }

    [Fact]
    public async Task Capture_leaves_application_traffic_unchanged()
    {
        var big = new string('x', 200_000);
        await using var t = await TestApp.StartAsync(pipeline: app =>
        {
            app.MapPost("/echo", async (HttpContext c) =>
            {
                c.Response.ContentType = "text/plain";
                await c.Request.BodyReader.CopyToAsync(c.Response.BodyWriter);
            });
            app.MapGet("/bytes", () => Results.Bytes([0, 255, 1, 254]));
        });
        await t.SetUpAsync();
        var echoed = await t.Client.PostAsync("/echo", new StringContent(big, Encoding.UTF8, "text/plain"));
        Assert.Equal(big, await echoed.Content.ReadAsStringAsync());
        Assert.Equal([0, 255, 1, 254], await t.Client.GetByteArrayAsync("/bytes"));
        var log = (await t.LogsAsync("source=http&decrypt=true&search=echo"))[0]!;
        Assert.Contains("was not captured", log["metadata"]!["http"]!["requestBody"]!.ToString());
    }
}
