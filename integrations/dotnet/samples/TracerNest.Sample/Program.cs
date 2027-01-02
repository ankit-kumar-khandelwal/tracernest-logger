var builder = WebApplication.CreateBuilder(args);

builder.Services.AddTracerNest(options =>
{
    options.SlowRequestThreshold = TimeSpan.FromMilliseconds(300);
    // Reads the "TracerNest" section from appsettings.json, environment variables or user secrets.
    builder.Configuration.GetSection("TracerNest").Bind(options);
});

var app = builder.Build();

app.UseTracerNest(); // First, so that it sees every request.

app.MapGet("/", () => Results.Redirect("/tracernest"));
app.MapGet("/api/orders/{id:int}", (int id, ILogger<Program> logger) =>
{
    logger.LogInformation("Loading order {OrderId}", id);
    return new { id, status = "shipped" };
});
app.MapPost("/api/login", (LoginRequest request) => new { user = request.User, accessToken = "demo-token" });
app.MapGet("/api/report", async () => { await Task.Delay(600); return new { rows = 1200 }; });
app.MapGet("/api/fail", IResult () => throw new InvalidOperationException("Sample failure"));

// Outside Development, chain .RequireAuthorization("YourPolicy") or configure an initial admin.
app.MapTracerNest();

app.Run();

internal sealed record LoginRequest(string User, string Password);
