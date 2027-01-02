using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;

namespace TracerNest.Internal;

internal sealed class Redactor
{
    public const string Mask = "[REDACTED]";
    private const int MaxText = 256 * 1024;
    private static readonly TimeSpan Timeout = TimeSpan.FromMilliseconds(250);

    private static readonly string[] Fields =
    [
        "password", "passwd", "pwd", "secret", "token", "apikey", "api_key", "api-key", "auth", "creditcard",
        "cardnumber", "card_number", "cvv", "cvc", "ssn", "privatekey", "private_key", "passcode", "pin",
        "sessionid", "session_id", "bearer", "credential", "signature", "cookie", "jwt",
    ];

    // Query strings are stricter than bodies, as in the Node.js version.
    private static readonly string[] QueryFields = ["key", "code", "sig", "access", "refresh"];

    private static readonly string[] Headers =
    [
        "authorization", "cookie", "set-cookie", "proxy-authorization", "x-api-key", "x-auth-token",
        "x-access-token", "x-csrf-token", "x-xsrf-token", "x-tracernest-key", "x-tracenest-key",
        "apikey", "secret", "token",
    ];

    private static readonly (Regex Pattern, MatchEvaluator Replace)[] Patterns =
    [
        (New(@"\b(Bearer|Basic)\s+[a-zA-Z0-9\-._~+/]{6,}=*"), m => m.Groups[1].Value + " [REDACTED_TOKEN]"),
        (New(@"\beyJ[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]*"), _ => "[REDACTED_TOKEN]"),
        (New(@"(?:sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9]{10,}|sk_live_[a-zA-Z0-9]{20,})"), _ => "[REDACTED_API_KEY]"),
        (New(@"""([^""\\]*(?:password|passwd|pwd|secret|token|api_?key|authorization|private_?key|credential|cookie)[^""\\]*)""\s*:\s*""(?:[^""\\]|\\.)*"""), m => $"\"{m.Groups[1].Value}\": \"{Mask}\""),
        (New(@"\b((?:password|passwd|pwd|secret|token|api_?key|access_?token|refresh_?token|private_?key)\s*=\s*)[^&\s;,""']+"), m => m.Groups[1].Value + Mask),
        (New(@"([?&](?:key|code|auth|credential|cvv|pin|sig|signature)=)[^&\s]+"), m => m.Groups[1].Value + Mask),
        (New(@"\b(?:\d[ -]?){12,18}\d\b"), m => "****-****-****-" + new string(m.Value.Where(char.IsDigit).TakeLast(4).ToArray())),
    ];

    private readonly string[] _fields;
    private readonly HashSet<string> _headers;
    private readonly Regex[] _custom;

    public Redactor(TracerNestOptions options)
    {
        _fields = [.. Fields, .. options.SensitiveFields.Where(f => !string.IsNullOrWhiteSpace(f)).Select(f => f.Trim())];
        _headers = new HashSet<string>([.. Headers, .. options.SensitiveHeaders], StringComparer.OrdinalIgnoreCase);
        _custom = [.. options.RedactionPatterns];
    }

    public bool IsSensitive(string name) => _fields.Any(f => name.Contains(f, StringComparison.OrdinalIgnoreCase));

    public string Text(string? text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        if (text.Length > MaxText) text = text[..MaxText] + "... [TRUNCATED]";
        try
        {
            foreach (var (pattern, replace) in Patterns) text = pattern.Replace(text, replace);
            foreach (var pattern in _custom) text = pattern.Replace(text, Mask);
            return text;
        }
        catch (RegexMatchTimeoutException)
        {
            return "[REDACTED: text could not be checked in time]";
        }
    }

    public JsonNode? Json(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject o:
                var copy = new JsonObject();
                foreach (var (name, value) in o) copy[name] = IsSensitive(name) ? Mask : Json(value);
                return copy;
            case JsonArray a:
                return new JsonArray(a.Select(Json).ToArray());
            case JsonValue v when v.TryGetValue(out string? s):
                return Text(s);
            default:
                return node?.DeepClone();
        }
    }

    public JsonObject HeaderMap(IHeaderDictionary headers)
    {
        var result = new JsonObject();
        foreach (var (name, value) in headers)
            result[name.ToLowerInvariant()] = _headers.Contains(name) || IsSensitive(name) ? Mask : Text(value.ToString());
        return result;
    }

    public JsonObject Form(string body)
    {
        var result = new JsonObject();
        foreach (var (name, value) in QueryHelpers.ParseQuery(body))
            result[name] = IsSensitive(name) ? Mask : Text(value.ToString());
        return result;
    }

    public string Url(string path, string? query)
    {
        var safePath = Text(path);
        if (string.IsNullOrEmpty(query) || query == "?") return safePath;
        var parts = query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries).Select(part =>
        {
            var eq = part.IndexOf('=');
            if (eq < 0) return Text(part);
            var name = Uri.UnescapeDataString(part[..eq].Replace('+', ' '));
            if (IsSensitive(name) || QueryFields.Any(f => name.Contains(f, StringComparison.OrdinalIgnoreCase)))
                return part[..eq] + "=" + Mask;
            var value = Uri.UnescapeDataString(part[(eq + 1)..]);
            return Text(value) == value ? part : part[..eq] + "=" + Mask;
        });
        return safePath + "?" + string.Join('&', parts);
    }

    private static Regex New(string pattern) =>
        new(pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled, Timeout);
}
