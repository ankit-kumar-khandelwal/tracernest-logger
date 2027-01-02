# TracerNest Logger for ASP.NET Core

See your app's requests, exceptions and `ILogger` output in a live dashboard, served from the port your app already uses. Data stays on your server in SQLite.

This is the .NET version of [tracernest-logger](https://github.com/ankit-kumar-khandelwal/tracernest-logger). It targets .NET 8.

## Quick start

```bash
dotnet add package TracerNest.Logger
```

```csharp
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddTracerNest();

var app = builder.Build();
app.UseTracerNest();   // before the endpoints you want to record
app.MapGet("/", () => "Hello");
app.MapTracerNest();   // the dashboard
app.Run();
```

Run the app in Development, open `/tracernest` and create the administrator account.

## Production access

Outside Development the dashboard returns 404 until you choose who may reach it:

```csharp
// 1. An ASP.NET Core authorization policy
app.MapTracerNest().RequireAuthorization("OpsTeam");

// 2. Your own check
options.Authorize = context => ValueTask.FromResult(context.User.IsInRole("ops"));

// 3. Only the dashboard's own sign-in
options.InitialAdminUsername = "admin";
options.InitialAdminPassword = builder.Configuration["TracerNest:AdminPassword"];
```

The dashboard's own sign-in always applies as well. With option 3, the web setup page stays closed.

To recover a lost password, set the initial admin options and `ResetInitialAdminPassword = true`, restart once, then remove it.

| Role | Can |
|---|---|
| `admin` | Do everything |
| `operator` | View, stream and export logs, manage retention |
| `auditor` | View and export logs, read the audit trail |
| `viewer` | View and stream logs |

## Options

| Option | Default | Purpose |
|---|---|---|
| `BasePath` | `/tracernest` | Dashboard path |
| `DataDirectory` | `.tracernest` | Database and key file, relative to the content root |
| `EncryptionKey` | generated | Key for captured bodies, 16+ characters |
| `CaptureBodies` / `MaxBodyBytes` | `true` / 64 KB | Record text bodies; larger ones are replaced by a note |
| `CaptureLogs` | `true` | Record `ILogger` output |
| `SlowRequestThreshold` | 500 ms | Requests at or above this are tagged `slow` |
| `MaxPersistedLogs` | 5000 | Oldest logs are removed above this |
| `TtlRules` / `DefaultTtl` | debug 1 h, successful HTTP 24 h | Age at which logs are deleted |
| `ExcludePaths` | none | Paths never recorded, e.g. `/health`, `/pay/*` |
| `SensitiveFields`, `SensitiveHeaders`, `RedactionPatterns` | built-in lists | Extra values to redact |
| `IngestApiKey` | master key | Key for `POST /tracernest/api/logs/ingest` |

Logging levels use the standard configuration, under the provider name `TracerNest`:

```json
{ "Logging": { "TracerNest": { "LogLevel": { "Default": "Information" } } } }
```

Behind a reverse proxy, configure ASP.NET Core's forwarded headers middleware before `UseTracerNest` so the client IP is correct. The separate "real IP" field comes straight from request headers and can be forged.

## What is protected, and what is not

- Passwords, tokens, cookies, `Authorization` headers and similar fields are redacted before anything is stored. Field names match by fragment, so `pin` also hides `shipping`.
- Redaction relies on field names and known patterns. Exclude endpoints whose free text may contain secrets.
- **Only request and response bodies are encrypted** (AES-256-GCM). Messages, URLs, headers and IP addresses are redacted but stored as plain text.
- The generated key is stored in `.master.key` beside the database. Set `EncryptionKey` from a secret store to keep them apart. Losing the key makes stored bodies unreadable.
- Keep `.tracernest/` out of source control.

## Differences from the Node.js package

- Encrypted payloads are compatible in both directions. Database files and user accounts are not.
- MySQL, PostgreSQL, alerts and archiving are not included yet.
- `Console.WriteLine` output is not captured; use `ILogger`.
- The "event loop" chart shows thread-pool delay.
- Use one data directory per app instance. Live updates show only the instance you are connected to.

## Building

```bash
dotnet test
dotnet pack src/TracerNest.Logger -c Release -o artifacts
```

Licensed under [Apache-2.0](https://github.com/ankit-kumar-khandelwal/tracernest-logger/blob/main/LICENSE). Copyright 2026 TracerNest-Logger Contributors.
