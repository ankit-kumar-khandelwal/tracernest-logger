using System.Text.RegularExpressions;

namespace TracerNest.Internal;

internal sealed class ExclusionRule
{
    public required string Id { get; init; }
    public required string Path { get; init; }
    public string Method { get; init; } = "ALL";
    public string? Description { get; init; }
    public bool Enabled { get; set; } = true;
    public long CreatedAt { get; init; }
}

internal sealed class Exclusions
{
    private const string MetaKey = "excluded_routes";
    private readonly SqliteStore _store;
    private readonly Func<string, bool>[] _static;
    private readonly object _gate = new();
    private List<ExclusionRule>? _rules;
    private volatile (string Method, Func<string, bool> Matches)[] _active = [];

    public Exclusions(TracerNestOptions options, SqliteStore store)
    {
        _store = store;
        _static = options.ExcludePaths.Select(Matcher).ToArray();
    }

    public int StaticCount => _static.Length;

    public bool IsExcluded(string method, string path)
    {
        EnsureLoaded();
        foreach (var matches in _static) if (matches(path)) return true;
        foreach (var (m, matches) in _active)
            if ((m == "ALL" || m.Equals(method, StringComparison.OrdinalIgnoreCase)) && matches(path)) return true;
        return false;
    }

    public IReadOnlyList<ExclusionRule> List()
    {
        lock (_gate) return [.. EnsureLoaded()];
    }

    public ExclusionRule Add(string? path, string? method, string? description)
    {
        path = path?.Trim();
        if (string.IsNullOrEmpty(path)) throw new ClientError("Route path is required (e.g. /api/auth/login or /api/payments/*)");
        if (path.Length > 512) throw new ClientError("Route path is too long");
        if (path[0] is not ('/' or '*')) path = "/" + path;
        method = string.IsNullOrWhiteSpace(method) ? "ALL" : method.Trim().ToUpperInvariant();
        lock (_gate)
        {
            var rules = EnsureLoaded();
            if (rules.Any(r => r.Path == path && r.Method == method))
                throw new ClientError("An exclusion rule for this path and method already exists");
            var rule = new ExclusionRule
            {
                Id = LogEntry.NewId("excl"), Path = path, Method = method, Description = description?.Trim(), CreatedAt = Json.Now(),
            };
            rules.Insert(0, rule);
            Save(rules);
            return rule;
        }
    }

    public ExclusionRule? Toggle(string id)
    {
        lock (_gate)
        {
            var rules = EnsureLoaded();
            if (rules.Find(r => r.Id == id) is not { } rule) return null;
            rule.Enabled = !rule.Enabled;
            Save(rules);
            return rule;
        }
    }

    public bool Remove(string id)
    {
        lock (_gate)
        {
            var rules = EnsureLoaded();
            if (rules.RemoveAll(r => r.Id == id) == 0) return false;
            Save(rules);
            return true;
        }
    }

    private List<ExclusionRule> EnsureLoaded()
    {
        if (_rules is { } loaded) return loaded;
        lock (_gate)
        {
            if (_rules is not null) return _rules;
            var rules = _store.GetMeta<List<ExclusionRule>>(MetaKey) ?? [];
            Activate(rules);
            return _rules = rules;
        }
    }

    private void Save(List<ExclusionRule> rules)
    {
        _store.SetMeta(MetaKey, rules);
        Activate(rules);
    }

    private void Activate(List<ExclusionRule> rules) =>
        _active = rules.Where(r => r.Enabled).Select(r => (r.Method, Matcher(r.Path))).ToArray();

    private static Func<string, bool> Matcher(string rule)
    {
        rule = rule.Trim();
        if (!rule.Contains('*'))
        {
            if (rule == "/")
                return path => path.Equals("/", StringComparison.OrdinalIgnoreCase);
            var prefix = rule.TrimEnd('/') + "/";
            return path => path.Equals(rule, StringComparison.OrdinalIgnoreCase) || path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }
        var pattern = Regex.Escape(rule).Replace(@"\*\*", ".*").Replace(@"\*", "[^/]*");
        var regex = new Regex($"^{pattern}$", RegexOptions.NonBacktracking | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return regex.IsMatch;
    }
}
