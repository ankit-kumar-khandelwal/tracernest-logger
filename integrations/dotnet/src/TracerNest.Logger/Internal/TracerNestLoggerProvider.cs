using System.Diagnostics;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace TracerNest.Internal;

[ProviderAlias("TracerNest")]
internal sealed class TracerNestLoggerProvider(
    TracerNestOptions options, LogPipeline pipeline, Redactor redactor, IHttpContextAccessor http) : ILoggerProvider
{
    public const string OwnCategory = "TracerNest.Logger";

    public ILogger CreateLogger(string categoryName) => new Logger(this, categoryName);

    public void Dispose() { }

    private bool ShouldSkip(string category)
    {
        if (category == OwnCategory) return true;
        // Logs caused by viewing the dashboard would otherwise trigger more dashboard updates.
        try { return http.HttpContext is { } context && DashboardPath.IsDashboard(context, options); }
        catch (ObjectDisposedException) { return false; } // Background work that outlived its request.
    }

    private sealed class Logger(TracerNestLoggerProvider owner, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => level != LogLevel.None;

        public void Log<TState>(LogLevel level, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(level) || owner.ShouldSkip(category)) return;
            string message;
            try { message = formatter(state, exception); }
            catch (Exception e) { message = $"[Log message could not be formatted: {e.GetType().Name}]"; }
            try { owner.Write(category, level, eventId, state, exception, message); }
            catch (Exception e) { owner.pipelineWarn(e); }
        }
    }

    private void pipelineWarn(Exception e) => pipeline.Warn(e, "TracerNest could not record a log entry.");

    private void Write(string category, LogLevel level, EventId eventId, object? state, Exception? exception, string message)
    {
        var properties = new JsonObject();
        if (state is IEnumerable<KeyValuePair<string, object?>> values)
        {
            foreach (var (name, value) in values)
            {
                if (name == "{OriginalFormat}") continue;
                if (redactor.IsSensitive(name))
                {
                    // The value is also part of the formatted text, e.g. "Password is {Password}".
                    if (value?.ToString() is { Length: > 0 } secret) message = message.Replace(secret, Redactor.Mask);
                    properties[name] = Redactor.Mask;
                }
                else properties[name] = ToNode(value);
            }
        }

        var metadata = new JsonObject { ["category"] = category };
        if (eventId.Id != 0) metadata["eventId"] = eventId.Id;
        if (eventId.Name is not null) metadata["eventName"] = eventId.Name;
        if (properties.Count > 0) metadata["properties"] = properties;
        if (exception is not null) metadata["error"] = Errors.Describe(exception, redactor);
        if (Activity.Current is { IdFormat: ActivityIdFormat.W3C } activity) metadata["trace"] = Trace.From(activity);

        message = redactor.Text(message);
        pipeline.Record(new LogEntry
        {
            Id = LogEntry.NewId("log"),
            Timestamp = Json.Now(),
            Level = level switch
            {
                LogLevel.Trace or LogLevel.Debug => "debug",
                LogLevel.Information => "info",
                LogLevel.Warning => "warn",
                _ => "error",
            },
            Source = "app",
            Message = message,
            Raw = exception is null ? message : message + Environment.NewLine + redactor.Text(exception.ToString()),
            MetadataJson = metadata.ToJsonString(Json.Options),
        });
    }

    private JsonNode? ToNode(object? value) => value switch
    {
        null => null,
        bool b => b,
        int i => i,
        long l => l,
        decimal d => d,
        double d when double.IsFinite(d) => d,
        _ => redactor.Text(value.ToString()),
    };
}

internal static class Errors
{
    public static JsonObject Describe(Exception e, Redactor redactor) => new()
    {
        ["type"] = e.GetType().FullName,
        ["message"] = redactor.Text(e.Message),
        ["stack"] = redactor.Text(e.ToString()),
    };
}

internal static class Trace
{
    public static JsonObject From(Activity activity) => Create(activity.TraceId, activity.SpanId, activity.ParentSpanId, activity.Recorded);

    public static JsonObject Create(ActivityTraceId trace, ActivitySpanId span, ActivitySpanId parent, bool sampled)
    {
        var result = new JsonObject { ["traceId"] = trace.ToHexString(), ["spanId"] = span.ToHexString() };
        if (parent != default) result["parentSpanId"] = parent.ToHexString();
        result["traceFlags"] = sampled ? "01" : "00";
        result["sampled"] = sampled;
        return result;
    }
}

/// <summary>Marks the dashboard endpoint so that capture can skip it under any path base.</summary>
internal sealed class DashboardMarker;

internal static class DashboardPath
{
    public static bool IsDashboard(HttpContext context, TracerNestOptions options) =>
        context.Request.Path.StartsWithSegments(options.BasePath) ||
        context.GetEndpoint()?.Metadata.GetMetadata<DashboardMarker>() is not null;
}
