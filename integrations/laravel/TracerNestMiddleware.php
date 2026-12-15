<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Symfony\Component\HttpFoundation\BinaryFileResponse;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpFoundation\StreamedResponse;

/**
 * TracerNest Telemetry Middleware for Laravel 13 / 12 / 11
 *
 * Non-blocking Terminable Middleware:
 * - handle() performs zero DB queries and zero serialization (~microseconds overhead),
 *   skipping TracerNest internal routes and static exclusions immediately.
 * - terminate() runs after the HTTP response is sent to the client (via fastcgi_finish_request
 *   or Laravel's kernel termination lifecycle), persisting redacted telemetry cleanly.
 */
class TracerNestMiddleware
{
    /** @var array<string, array> */
    protected static array $cachedDynamicRules = [];

    /** @var array<string, int> */
    protected static array $cachedDynamicFetchedAt = [];

    protected static bool $logsTableEnsured = false;

    /** @var array<string, int> */
    protected static array $lastCapSweepAt = [];

    /**
     * Handle an incoming request with minimal overhead.
     */
    public function handle(Request $request, Closure $next): Response
    {
        if (!config('tracernest.enabled', true)) {
            return $next($request);
        }

        // Deduplicate if middleware is mounted in both global Kernel and a route group
        if ($request->attributes->get('_tracernest_intercepted')) {
            return $next($request);
        }

        // Fast in-memory pre-flight exclusion check (zero DB or I/O)
        if ($this->shouldFastSkip($request)) {
            $response = $next($request);
            $this->ensureDashboardCsp($request, $response);
            return $response;
        }

        $request->attributes->set('_tracernest_intercepted', true);
        $startTime = microtime(true);

        $response = $next($request);

        $request->attributes->set('_tracernest_duration_ms', round((microtime(true) - $startTime) * 1000, 2));

        return $response;
    }

    /**
     * Record telemetry after the HTTP response has been dispatched to the client.
     */
    public function terminate(Request $request, Response $response): void
    {
        if (!$request->attributes->get('_tracernest_intercepted') || $request->attributes->get('_tracernest_recorded')) {
            return;
        }
        $request->attributes->set('_tracernest_recorded', true);

        $durationMs = (float) $request->attributes->get('_tracernest_duration_ms', 0.0);

        try {
            $this->recordTelemetry($request, $response, $durationMs);
        } catch (\Throwable $e) {
            // Telemetry failures must never impact application execution
        }
    }

    /**
     * Invalidate cached dynamic excluded routes when rules are updated via UI.
     */
    public static function clearExcludedRoutesCache(?string $connection = null, string $tableMeta = 'tracenest_meta'): void
    {
        $cacheKey = self::excludedCacheKey($connection, $tableMeta);
        unset(self::$cachedDynamicRules[$cacheKey], self::$cachedDynamicFetchedAt[$cacheKey]);
        try {
            if (class_exists(Cache::class)) {
                Cache::forget($cacheKey);
            }
        } catch (\Throwable $e) {
            // Ignore cache backend errors
        }
    }

    protected static function excludedCacheKey(?string $connection, string $tableMeta): string
    {
        return 'tracernest_excl_' . md5((string) ($connection ?? 'default') . ':' . $tableMeta);
    }

    protected function resolveTracernestPrefix(): string
    {
        $rawPath = config('tracernest.path');
        $endpointConfig = config('tracernest.endpoint');
        if ((empty($rawPath) || $rawPath === '/tracernest') && !empty($endpointConfig)) {
            $epPath = parse_url((string) $endpointConfig, PHP_URL_PATH);
            if (!empty($epPath) && $epPath !== '/') {
                $rawPath = $epPath;
            }
        }
        return '/' . trim((string) ($rawPath ?: '/tracernest'), '/');
    }

    protected function shouldFastSkip(Request $request): bool
    {
        $url = '/' . ltrim($request->path(), '/');
        $tracernestPrefix = $this->resolveTracernestPrefix();

        if ($url === $tracernestPrefix || str_starts_with($url, $tracernestPrefix . '/')) {
            return true;
        }

        // Check static excluded routes
        $excluded = config('tracernest.exclude_routes', ['/up', '/healthz', '/livewire/update', '/sanctum/csrf-cookie']);
        foreach ($excluded as $ex) {
            if (!is_string($ex) || $ex === '') {
                continue;
            }
            $exTrimmed = rtrim($ex, '*');
            if (
                $url === $ex ||
                str_starts_with($url, rtrim($ex, '/') . '/') ||
                (str_ends_with($ex, '*') && str_starts_with($url, $exTrimmed))
            ) {
                return true;
            }
        }

        return false;
    }

    /**
     * Ensures outer Laravel CSP middleware (e.g. style-src 'self') does not block inline element
     * attributes on TracerNest's own SPA dashboard response while leaving host app routes untouched.
     */
    protected function ensureDashboardCsp(Request $request, Response $response): void
    {
        $url = '/' . ltrim($request->path(), '/');
        $prefix = $this->resolveTracernestPrefix();
        if ($url !== $prefix && !str_starts_with($url, $prefix . '/')) {
            return;
        }
        $contentType = (string) $response->headers->get('Content-Type', '');
        if ($contentType !== '' && !str_contains(strtolower($contentType), 'text/html')) {
            return;
        }
        $existingCsp = (string) $response->headers->get('Content-Security-Policy', '');
        if ($existingCsp === '') {
            return;
        }
        $updatedCsp = $existingCsp;
        if (preg_match('/\bstyle-src\b([^;]*)/i', $updatedCsp, $m) === 1 && !str_contains($m[1], "'unsafe-inline'")) {
            $updatedCsp = preg_replace('/(\bstyle-src\b[^;]*)/i', "$1 'unsafe-inline'", $updatedCsp, 1) ?? $updatedCsp;
        }
        if ($updatedCsp !== $existingCsp) {
            $response->headers->set('Content-Security-Policy', $updatedCsp);
        }
    }

    /**
     * Loads dynamic excluded_routes rules with a 15-second in-memory + Laravel Cache TTL
     * so normal API requests never incur a synchronous DB query per request.
     */
    protected function getDynamicExcludedRules($connection, string $tableMeta): array
    {
        $cacheKey = self::excludedCacheKey(is_string($connection) ? $connection : null, $tableMeta);
        $now = time();

        if (isset(self::$cachedDynamicRules[$cacheKey]) && ($now - (self::$cachedDynamicFetchedAt[$cacheKey] ?? 0)) < 15) {
            return self::$cachedDynamicRules[$cacheKey];
        }

        $loader = static function () use ($connection, $tableMeta): array {
            try {
                $metaRow = DB::connection($connection)->table($tableMeta)->where('key', 'excluded_routes')->first();
                if ($metaRow && is_string($metaRow->value)) {
                    $decoded = json_decode($metaRow->value, true);
                    return is_array($decoded) ? $decoded : [];
                }
            } catch (\Throwable $e) {
                // Meta table not created yet or DB unavailable
            }
            return [];
        };

        $rules = [];
        try {
            if (class_exists(Cache::class)) {
                $rules = Cache::remember($cacheKey, 15, $loader);
                if (!is_array($rules)) {
                    $rules = [];
                }
            } else {
                $rules = $loader();
            }
        } catch (\Throwable $e) {
            $rules = $loader();
        }

        self::$cachedDynamicRules[$cacheKey] = $rules;
        self::$cachedDynamicFetchedAt[$cacheKey] = $now;
        return $rules;
    }

    /**
     * Records the HTTP request and response execution into TracerNest.
     */
    protected function recordTelemetry(Request $request, Response $response, float $durationMs): void
    {
        $route = $request->route();
        if ($route) {
            $action = $route->getAction();
            $controller = $action['controller'] ?? '';
            if (is_string($controller) && str_contains($controller, 'TracerNestController')) {
                return;
            }
        }

        $statusCode = $response->getStatusCode();
        $level = $statusCode >= 500 ? 'error' : ($statusCode >= 400 ? 'warn' : 'info');
        $method = $request->method();
        $url = '/' . ltrim($request->path(), '/');
        $tracernestPrefix = $this->resolveTracernestPrefix();

        if ($url === $tracernestPrefix || str_starts_with($url, $tracernestPrefix . '/')) {
            return;
        }

        $rawPrefix = (string) config('tracernest.table_prefix', 'tracenest_');
        $prefix = preg_match('/^[a-zA-Z0-9_]+$/', $rawPrefix) === 1 ? $rawPrefix : 'tracenest_';
        $tableName = $prefix . 'logs';
        $tableMeta = $prefix . 'meta';
        $connection = config('tracernest.connection', null);

        // Check cached dynamic exclusion rules
        $dynamicRules = $this->getDynamicExcludedRules($connection, $tableMeta);
        foreach ($dynamicRules as $rule) {
            if (!is_array($rule) || empty($rule['enabled']) || empty($rule['path'])) {
                continue;
            }
            $ruleMethod = strtoupper((string) ($rule['method'] ?? 'ALL'));
            if ($ruleMethod !== 'ALL' && $ruleMethod !== strtoupper($method)) {
                continue;
            }
            $rulePath = (string) $rule['path'];
            $ruleTrimmed = rtrim($rulePath, '*');
            if (
                $url === $rulePath ||
                str_starts_with($url, rtrim($rulePath, '/') . '/') ||
                (str_ends_with($rulePath, '*') && str_starts_with($url, $ruleTrimmed))
            ) {
                return;
            }
        }

        $clientIp = $request->ip() ?: '127.0.0.1';
        $realIp = $clientIp;
        $message = sprintf('HTTP [%s] %s - %d (%.0fms)', $method, $url, $statusCode, $durationMs);

        $bodyLimit = (int) config('tracernest.body_size_limit', 65536);

        // Sanitize bounded request input without parsing oversized uploads
        $sanitizedInput = [];
        $contentLength = (int) ($request->headers->get('content-length') ?? 0);
        if ($contentLength <= $bodyLimit) {
            $sanitizedInput = $this->sanitizePayload($request->except([]));
        }

        // Extract response body safely (skip streamed/binary responses and oversized payloads)
        $responseBody = null;
        if (
            !($response instanceof StreamedResponse) &&
            !($response instanceof BinaryFileResponse) &&
            method_exists($response, 'getContent')
        ) {
            $rawResponse = $response->getContent();
            if (is_string($rawResponse) && $rawResponse !== '' && strlen($rawResponse) <= $bodyLimit) {
                $decodedResp = json_decode($rawResponse, true);
                $responseBody = is_array($decodedResp)
                    ? $this->sanitizePayload($decodedResp)
                    : $this->redactStringSecrets($rawResponse);
            }
        }

        $metadata = [
            'framework' => 'laravel',
            'version' => '13',
            'http' => [
                'method' => $method,
                'url' => $url,
                'statusCode' => $statusCode,
                'durationMs' => $durationMs,
                'clientIp' => $clientIp,
                'realIp' => $realIp,
                'requestBody' => $sanitizedInput,
                'responseBody' => $responseBody,
            ],
        ];

        $retentionDays = (int) config('tracernest.retention_days', 30);
        $expiresAt = $retentionDays > 0 ? (int) ((microtime(true) + ($retentionDays * 86400)) * 1000) : null;

        // Mode 1: Direct database write (zero HTTP latency; never stalls on HTTP fallback)
        $mode = config('tracernest.mode', 'database');

        if ($mode === 'database') {
            $row = [
                'id' => 'log_lar_' . bin2hex(random_bytes(8)),
                'timestamp' => (int) (microtime(true) * 1000),
                'expires_at' => $expiresAt,
                'level' => $level,
                'source' => 'laravel',
                'message' => $message,
                'raw' => $message,
                'metadata' => json_encode($metadata),
                'tags' => json_encode(['laravel', 'laravel13', 'http']),
            ];

            try {
                DB::connection($connection)->table($tableName)->insert($row);
                $this->maybeEnforceLogCap($connection, $tableName);
                return;
            } catch (\Throwable $e) {
                // Lazily ensure logs table exists once if dashboard hasn't booted schema yet
                if (!self::$logsTableEnsured) {
                    self::$logsTableEnsured = true;
                    try {
                        $this->ensureLogsTable($connection, $tableName);
                        DB::connection($connection)->table($tableName)->insert($row);
                        $this->maybeEnforceLogCap($connection, $tableName);
                    } catch (\Throwable $inner) {
                        // Silently ignore so telemetry never blocks responses
                    }
                }
                return;
            }
        }

        // Mode 2: HTTP Ingestion to standalone TracerNest server (explicitly configured 'http' mode only)
        $endpoint = rtrim((string) config('tracernest.endpoint', 'http://127.0.0.1:8001/tracernest'), '/');
        $parsedEndpoint = parse_url($endpoint);
        $endpointPath = $parsedEndpoint['path'] ?? '';

        if (empty($endpointPath) || $endpointPath === '/') {
            $endpoint = rtrim($endpoint, '/') . $tracernestPrefix;
        }

        $ingestUrl = $endpoint;
        if (!str_ends_with($ingestUrl, '/api/logs/ingest') && !str_ends_with($ingestUrl, '/api/ingest')) {
            $ingestUrl = rtrim($ingestUrl, '/') . '/api/logs/ingest';
        }

        $parsedIngest = parse_url($ingestUrl);
        $scheme = strtolower((string) ($parsedIngest['scheme'] ?? ''));
        $host = strtolower((string) ($parsedIngest['host'] ?? ''));
        if ($scheme !== 'https' && !($scheme === 'http' && in_array($host, ['127.0.0.1', 'localhost', '::1'], true))) {
            return;
        }

        $apiKey = config('tracernest.key');

        try {
            Http::connectTimeout(0.3)
                ->timeout(0.5)
                ->withHeaders([
                    'x-tracernest-key' => $apiKey,
                    'Content-Type' => 'application/json',
                ])
                ->post($ingestUrl, [
                    'level' => $level,
                    'source' => 'laravel',
                    'message' => $message,
                    'timestamp' => (int) (microtime(true) * 1000),
                    'metadata' => $metadata,
                    'tags' => ['laravel', 'laravel13', 'http'],
                ]);
        } catch (\Throwable $e) {
            // Silently ignore so logging never disrupts client HTTP responses
        }
    }

    /**
     * Periodically enforces the configured max_persisted_logs cap (default 5000)
     * in terminate() at most once every 60 seconds so database storage remains bounded.
     */
    protected function maybeEnforceLogCap($connection, string $tableName): void
    {
        $maxLogs = (int) (config('tracernest.max_persisted_logs') ?: 5000);
        if ($maxLogs <= 0) {
            return;
        }

        $capKey = (string) ($connection ?? 'default') . ':' . $tableName;
        $now = time();
        if (isset(self::$lastCapSweepAt[$capKey]) && ($now - self::$lastCapSweepAt[$capKey]) < 60) {
            return;
        }
        self::$lastCapSweepAt[$capKey] = $now;

        $throttleKey = 'tracernest_cap_sweep_' . md5($capKey);
        try {
            if (class_exists(Cache::class) && !Cache::add($throttleKey, $now, 60)) {
                return;
            }
        } catch (\Throwable $e) {
            // Continue silently
        }

        try {
            $db = DB::connection($connection);
            $count = $db->table($tableName)->count();
            if ($count > $maxLogs) {
                $cutoffRow = $db->table($tableName)
                    ->orderBy('timestamp', 'desc')
                    ->offset($maxLogs - 1)
                    ->limit(1)
                    ->first(['timestamp']);
                if ($cutoffRow && isset($cutoffRow->timestamp)) {
                    $db->table($tableName)
                        ->where('timestamp', '<', (int) $cutoffRow->timestamp)
                        ->delete();
                }
            }
        } catch (\Throwable $e) {
            // Never disrupt execution
        }
    }

    protected function ensureLogsTable($connection, string $tableName): void
    {
        $db = DB::connection($connection);
        if ($db->getSchemaBuilder()->hasTable($tableName)) {
            return;
        }
        $driver = $db->getDriverName();
        if ($driver === 'sqlite') {
            $db->statement("
                CREATE TABLE IF NOT EXISTS {$tableName} (
                    id TEXT PRIMARY KEY,
                    timestamp INTEGER NOT NULL,
                    expires_at INTEGER,
                    level TEXT NOT NULL,
                    source TEXT NOT NULL,
                    message TEXT NOT NULL,
                    raw TEXT,
                    metadata TEXT,
                    tags TEXT
                );
            ");
        } else {
            $db->statement("
                CREATE TABLE IF NOT EXISTS {$tableName} (
                    id VARCHAR(64) PRIMARY KEY,
                    timestamp BIGINT NOT NULL,
                    expires_at BIGINT NULL,
                    level VARCHAR(16) NOT NULL,
                    source VARCHAR(32) NOT NULL,
                    message TEXT NOT NULL,
                    raw MEDIUMTEXT NULL,
                    metadata MEDIUMTEXT NULL,
                    tags TEXT NULL,
                    INDEX idx_logs_ts (timestamp DESC),
                    INDEX idx_logs_level (level),
                    INDEX idx_logs_source (source)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
            ");
        }
    }

    /**
     * Recursively masks sensitive credentials like passwords, tokens, and credit cards.
     */
    protected function sanitizePayload(array $data): array
    {
        $sensitiveKeys = config('tracernest.sanitize_fields', [
            'password', 'password_confirmation', 'current_password', 'secret', 'token',
            'api_key', 'access_token', 'refresh_token', 'authorization', 'credit_card', 'card_number', 'cvv'
        ]);

        foreach ($data as $key => $val) {
            if (is_array($val)) {
                $data[$key] = $this->sanitizePayload($val);
            } elseif (in_array(strtolower((string) $key), $sensitiveKeys, true)) {
                $data[$key] = '••••••••••••';
            } elseif (is_string($val)) {
                $data[$key] = $this->redactStringSecrets($val);
            }
        }
        return $data;
    }

    protected function redactStringSecrets(string $val): string
    {
        $val = preg_replace('/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/i', '$1[REDACTED]', $val) ?? $val;
        $val = preg_replace('/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/', '[REDACTED_JWT]', $val) ?? $val;
        return preg_replace('/((?:password|secret|token|api_key)\s*[=:]\s*)[^\s&]+/i', '$1[REDACTED]', $val) ?? $val;
    }
}
