using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;

namespace TracerNest.Internal;

internal sealed class CaptureMiddleware(
    RequestDelegate next, TracerNestOptions options, LogPipeline pipeline, Redactor redactor, MasterKey key, Exclusions exclusions)
{
    public Task InvokeAsync(HttpContext context)
    {
        var skip = DashboardPath.IsDashboard(context, options);
        try { skip = skip || exclusions.IsExcluded(context.Request.Method, context.Request.PathBase + context.Request.Path); }
        catch (Exception e) { pipeline.Warn(e, "TracerNest could not read its exclusion rules."); }
        return skip ? next(context) : CaptureAsync(context);
    }

    private sealed class Capture
    {
        public required string Method, Path;
        public required string? Query;
        public required JsonObject Trace;
        public CaptureBuffer? Request, Response;
        public Exception? Error;
        public bool Unhandled;
        public string? Route;
        public double DurationMs;
    }

    private async Task CaptureAsync(HttpContext context)
    {
        var request = context.Request;
        // Read up front: path bases, rewriting and exception handlers change these later.
        var capture = new Capture
        {
            Method = request.Method,
            Path = request.PathBase + request.Path,
            Query = request.QueryString.Value,
            Trace = Activity.Current is { IdFormat: ActivityIdFormat.W3C } activity
                ? Trace.From(activity)
                : Trace.Create(ActivityTraceId.CreateRandom(), ActivitySpanId.CreateRandom(), default, false),
        };

        if (options.CaptureBodies && options.MaxBodyBytes > 0)
        {
            if (IsText(request.ContentType) && !request.Headers.ContainsKey("Content-Encoding"))
                request.Body = new TeeStream(request.Body, capture.Request = new CaptureBuffer(options.MaxBodyBytes));
            if (context.Features.Get<IHttpResponseBodyFeature>() is { } body)
                context.Features.Set<IHttpResponseBodyFeature>(
                    new TeeResponseFeature(body, capture.Response = new CaptureBuffer(options.MaxBodyBytes)));
        }

        // Redaction, encryption and logging run after the client has its response.
        context.Response.OnCompleted(() =>
        {
            try { Record(context, capture); }
            catch (Exception e) { pipeline.Warn(e, "TracerNest could not record a request."); }
            return Task.CompletedTask;
        });

        var started = Stopwatch.GetTimestamp();
        try
        {
            await next(context);
        }
        catch (Exception e)
        {
            capture.Error = e;
            capture.Unhandled = true;
            throw;
        }
        finally
        {
            capture.DurationMs = Math.Round(Stopwatch.GetElapsedTime(started).TotalMilliseconds, 1);
            // Set when an exception handler inside the pipeline already produced a response.
            var handled = context.Features.Get<IExceptionHandlerFeature>();
            capture.Error ??= handled?.Error;
            capture.Route = ((handled?.Endpoint ?? context.GetEndpoint()) as RouteEndpoint)?.RoutePattern.RawText;
        }
    }

    private void Record(HttpContext context, Capture c)
    {
        if (DashboardPath.IsDashboard(context, options)) return;
        var response = context.Response;
        var status = c.Unhandled && response.StatusCode < 400 ? c.Error switch
        {
            BadHttpRequestException bad => bad.StatusCode,
            OperationCanceledException when context.RequestAborted.IsCancellationRequested => 499,
            _ => 500,
        } : response.StatusCode;

        // Streams and WebSockets stay open by design, so their duration says nothing about speed.
        var longLived = status == 101 || response.ContentType?.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase) == true;
        var slow = !longLived && c.DurationMs >= options.SlowRequestThreshold.TotalMilliseconds;

        var requestBody = Body(c.Request, context.Request.ContentType);
        var responseBody = longLived || !IsText(response.ContentType) || response.Headers.ContainsKey("Content-Encoding")
            ? null : Body(c.Response, response.ContentType);
        var encrypted = options.EncryptPayloads && (requestBody is not null || responseBody is not null);
        if (encrypted)
        {
            requestBody = Encrypt(requestBody);
            responseBody = Encrypt(responseBody);
        }

        var url = redactor.Url(c.Path, c.Query);
        var path = url.Split('?')[0];
        var peer = ClientIp(context.Connection.RemoteIpAddress);
        var http = new JsonObject
        {
            ["method"] = c.Method,
            ["url"] = url,
            ["path"] = path,
            ["route"] = "/" + (c.Route ?? path).TrimStart('/'),
            ["statusCode"] = status,
            ["durationMs"] = c.DurationMs,
            ["slow"] = slow,
            ["clientIp"] = peer,
            ["realIp"] = ForwardedIp(context.Request.Headers) ?? peer,
            ["headers"] = redactor.HeaderMap(context.Request.Headers),
            ["encrypted"] = encrypted,
        };
        if (requestBody is not null) http["requestBody"] = requestBody;
        if (responseBody is not null) http["responseBody"] = responseBody;

        var metadata = new JsonObject { ["http"] = http, ["trace"] = c.Trace };
        var message = string.Create(CultureInfo.InvariantCulture, $"HTTP [{c.Method}] {url} - {status} ({c.DurationMs}ms)");
        var raw = message;
        if (c.Error is not null)
        {
            var error = Errors.Describe(c.Error, redactor);
            message += $" - {error["type"]}: {error["message"]}";
            raw = message + Environment.NewLine + error["stack"];
            metadata["error"] = error;
        }

        pipeline.Record(new LogEntry
        {
            Id = LogEntry.NewId("http"),
            Timestamp = Json.Now(),
            Level = status >= 500 || c.Unhandled && status != 499 ? "error" : status >= 400 ? "warn" : "info",
            Source = "http",
            Message = message,
            Raw = raw,
            MetadataJson = metadata.ToJsonString(Json.Options),
            Tags = slow ? ["slow"] : null,
        });
    }

    private JsonNode? Encrypt(JsonNode? body)
    {
        if (body is null) return null;
        var plain = body is JsonValue v && v.TryGetValue(out string? s) ? s : body.ToJsonString(Json.Options);
        return PayloadCrypto.Encrypt(plain, key.Value);
    }

    private JsonNode? Body(CaptureBuffer? buffer, string? contentType)
    {
        if (buffer is null || buffer.IsEmpty) return null;
        // Partial JSON cannot be redacted reliably, so oversized bodies are not stored at all.
        if (buffer.Truncated) return $"[Body larger than {options.MaxBodyBytes} bytes was not captured]";
        var text = buffer.Text();
        if (string.IsNullOrWhiteSpace(text)) return null;
        if (contentType!.Contains("x-www-form-urlencoded", StringComparison.OrdinalIgnoreCase)) return redactor.Form(text);
        if (contentType.Contains("json", StringComparison.OrdinalIgnoreCase))
        {
            try { return redactor.Json(JsonNode.Parse(text)); }
            catch (Exception e) when (e is JsonException or ArgumentException) { } // Invalid JSON or duplicate keys.
        }
        return redactor.Text(text);
    }

    private static bool IsText(string? contentType) =>
        contentType is not null && !contentType.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase) &&
        (contentType.StartsWith("text/", StringComparison.OrdinalIgnoreCase) ||
         contentType.Contains("json", StringComparison.OrdinalIgnoreCase) ||
         contentType.Contains("xml", StringComparison.OrdinalIgnoreCase) && !contentType.Contains("openxml", StringComparison.OrdinalIgnoreCase) ||
         contentType.Contains("x-www-form-urlencoded", StringComparison.OrdinalIgnoreCase));

    public static string ClientIp(IPAddress? address) =>
        address is null ? "unknown"
        : IPAddress.IsLoopback(address) ? "127.0.0.1"
        : (address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address).ToString();

    // Informational only: clients can forge these headers. Access decisions use the connection address.
    private static string? ForwardedIp(IHeaderDictionary headers)
    {
        foreach (var name in (string[])["X-Real-IP", "CF-Connecting-IP", "True-Client-IP", "X-Forwarded-For"])
            if (IPAddress.TryParse(headers[name].ToString().Split(',')[0].Trim(), out var ip)) return ClientIp(ip);
        return null;
    }
}
