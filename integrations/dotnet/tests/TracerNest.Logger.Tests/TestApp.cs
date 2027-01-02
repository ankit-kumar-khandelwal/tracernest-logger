using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace TracerNest.Tests;

/// <summary>A real Kestrel server on a free port with its own data directory.</summary>
internal sealed class TestApp : IAsyncDisposable
{
    public const string Password = "correct-horse-battery";
    public required WebApplication App { get; init; }
    public required HttpClient Client { get; init; }
    public required string DataDirectory { get; init; }

    public static async Task<TestApp> StartAsync(
        Action<TracerNestOptions>? configure = null, string environment = "Development",
        Action<IServiceCollection>? services = null, Action<WebApplication>? pipeline = null,
        Action<IEndpointConventionBuilder>? dashboard = null, string? dataDirectory = null)
    {
        dataDirectory ??= Path.Combine(Path.GetTempPath(), "tracernest-tests", Guid.NewGuid().ToString("N"));
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = environment });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Services.AddTracerNest(o =>
        {
            o.DataDirectory = dataDirectory;
            configure?.Invoke(o);
        });
        services?.Invoke(builder.Services);
        var app = builder.Build();
        app.UseTracerNest();
        pipeline?.Invoke(app);
        var mapped = app.MapTracerNest();
        dashboard?.Invoke(mapped);
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        return new TestApp
        {
            App = app,
            DataDirectory = dataDirectory,
            Client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = new CookieContainer() })
            {
                BaseAddress = new Uri(address), Timeout = TimeSpan.FromSeconds(20),
            },
        };
    }

    public async Task SetUpAsync()
    {
        var r = await Client.PostAsJsonAsync("/tracernest/api/auth/setup", new { username = "admin", password = Password });
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
    }

    public async Task<JsonNode> GetAsync(string path)
    {
        var r = await Client.GetAsync("/tracernest" + path);
        var text = await r.Content.ReadAsStringAsync();
        Assert.True(r.IsSuccessStatusCode, $"{path}: {(int)r.StatusCode} {text}");
        return JsonNode.Parse(text)!;
    }

    /// <summary>Requests are recorded just after the response is sent, so poll for the expected number.</summary>
    public async Task<JsonArray> LogsAsync(string query, int expected = 1)
    {
        for (var i = 0; ; i++)
        {
            var logs = (await GetAsync("/api/logs?" + query))["logs"]!.AsArray();
            if (logs.Count >= expected || i == 50) { Assert.Equal(expected, logs.Count); return logs; }
            await Task.Delay(50);
        }
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.StopAsync();
        await App.DisposeAsync();
    }
}

internal sealed class HeaderAuth(
    Microsoft.Extensions.Options.IOptionsMonitor<AuthenticationSchemeOptions> o, ILoggerFactory l, System.Text.Encodings.Web.UrlEncoder e)
    : AuthenticationHandler<AuthenticationSchemeOptions>(o, l, e)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync() => Task.FromResult(
        Request.Headers["X-Test-User"].Count == 0 ? AuthenticateResult.NoResult()
        : AuthenticateResult.Success(new AuthenticationTicket(
            new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity("test")), "test")));
}
