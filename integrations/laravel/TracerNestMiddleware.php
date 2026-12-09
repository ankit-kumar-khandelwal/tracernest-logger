<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Symfony\Component\HttpFoundation\Response;

/**
 * TracerNest Telemetry Middleware for Laravel 13 / 12 / 11
 *
 * Automatically intercepts incoming HTTP requests, measures execution duration,
 * captures response status codes and bodies, redacts sensitive parameters,
 * and records telemetry to TracerNest via direct MySQL insert or asynchronous HTTP ingest.
 */
class TracerNestMiddleware
{
    /**
     * Handle an incoming request.
     */
    public function handle(Request $request, Closure $next): Response
    {
        if (!config('tracernest.enabled', true)) {
            return $next($request);
        }

        if (!config('tracernest.enabled', true)) {
            return $next($request);
        }

        $startTime = microtime(true);

        $response = $next($request);

        $durationMs = round((microtime(true) - $startTime) * 1000, 2);

        $this->recordTelemetry($request, $response, $durationMs);

        return $response;
    }

    /**
     * Records the HTTP request and response execution into TracerNest.
     */
    protected function recordTelemetry(Request $request, Response $response, float $durationMs): void
    {
        $statusCode = $response->getStatusCode();
        $level = $statusCode >= 500 ? 'error' : ($statusCode >= 400 ? 'warn' : 'info');
        $method = $request->method();
        $path = $request->path();
        $url = '/' . ltrim($path, '/');
        $clientIp = $request->ip() ?: '127.0.0.1';
        $realIp = $clientIp;

        // Automatically resolve TracerNest route prefix to prevent logging own dashboard requests
        $rawPath = config('tracernest.path');
        $endpointConfig = config('tracernest.endpoint');
        if ((empty($rawPath) || $rawPath === '/tracernest') && !empty($endpointConfig)) {
            $epPath = parse_url($endpointConfig, PHP_URL_PATH);
            if (!empty($epPath) && $epPath !== '/') {
                $rawPath = $epPath;
            }
        }
        $tracernestPrefix = '/' . trim($rawPath ?: '/tracernest', '/');

        // Exclude TracerNest's own controller and API endpoints from telemetry capture
        $route = $request->route();
        if ($route) {
            $action = $route->getAction();
            $controller = $action['controller'] ?? '';
            if (is_string($controller) && str_contains($controller, 'TracerNestController')) {
                return;
            }
        }

        if ($url === $tracernestPrefix || str_starts_with($url, $tracernestPrefix . '/')) {
            return;
        }

        $rawPrefix = (string) config('tracernest.table_prefix', 'tracenest_');
        $prefix = preg_match('/^[a-zA-Z0-9_]+$/', $rawPrefix) === 1 ? $rawPrefix : 'tracenest_';
        $tableName = $prefix . 'logs';
        $tableMeta = $prefix . 'meta';
        $connection = config('tracernest.connection', null);

        // Check static excluded routes
        $excluded = config('tracernest.exclude_routes', ['/up', '/healthz', '/livewire/update', '/sanctum/csrf-cookie']);
        foreach ($excluded as $ex) {
            $exTrimmed = rtrim($ex, '*');
            if ($url === $ex || str_starts_with($url, rtrim($ex, '/') . '/') || (str_ends_with($ex, '*') && str_starts_with($url, $exTrimmed))) {
                return;
            }
        }

        // Check UI-configured dynamic exclusion rules stored in meta table
        try {
            $metaRow = DB::connection($connection)->table($tableMeta)->where('key', 'excluded_routes')->first();
            if ($metaRow && is_string($metaRow->value)) {
                $dynamicRules = json_decode($metaRow->value, true);
                if (is_array($dynamicRules)) {
                    foreach ($dynamicRules as $rule) {
                        if (!is_array($rule) || empty($rule['enabled']) || empty($rule['path'])) continue;
                        $ruleMethod = strtoupper((string) ($rule['method'] ?? 'ALL'));
                        if ($ruleMethod !== 'ALL' && $ruleMethod !== strtoupper($method)) continue;
                        $rulePath = (string) $rule['path'];
                        $ruleTrimmed = rtrim($rulePath, '*');
                        if ($url === $rulePath || str_starts_with($url, rtrim($rulePath, '/') . '/') || (str_ends_with($rulePath, '*') && str_starts_with($url, $ruleTrimmed))) {
                            return;
                        }
                    }
                }
            }
        } catch (\Throwable $e) {
            // Continue safely if meta table is unavailable
        }

        $message = sprintf('HTTP [%s] %s - %d (%.0fms)', $method, $url, $statusCode, $durationMs);

        // Sanitize sensitive request parameters & response payloads
        $sanitizedInput = $this->sanitizePayload($request->all());

        // Extract response body (bounded by configured body_size_limit and redacted)
        $bodyLimit = (int) config('tracernest.body_size_limit', 65536);
        $rawResponse = $response->getContent();
        $responseBody = null;
        if (is_string($rawResponse) && strlen($rawResponse) > 0 && strlen($rawResponse) <= $bodyLimit) {
            $decodedResp = json_decode($rawResponse, true);
            $responseBody = is_array($decodedResp) ? $this->sanitizePayload($decodedResp) : $this->redactStringSecrets($rawResponse);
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

        // Mode 1: Direct MySQL table write (Zero HTTP overhead, shared database)
        $mode = config('tracernest.mode', 'database');

        if ($mode === 'database') {
            try {
                DB::connection($connection)->table($tableName)->insert([
                    'id' => 'log_lar_' . bin2hex(random_bytes(8)),
                    'timestamp' => (int) (microtime(true) * 1000),
                    'expires_at' => $expiresAt,
                    'level' => $level,
                    'source' => 'laravel',
                    'message' => $message,
                    'raw' => $message,
                    'metadata' => json_encode($metadata),
                    'tags' => json_encode(['laravel', 'laravel13', 'http']),
                ]);
                return;
            } catch (\Throwable $e) {
                // Silently fallback to HTTP mode if database write encounters an issue
            }
        }

        // Mode 2: Asynchronous HTTP Ingestion to TracerNest Server
        $endpoint = rtrim(config('tracernest.endpoint', 'http://127.0.0.1:8001/tracernest'), '/');

        // Automatically synchronize and take the prefix of routing if endpoint has no path component
        $parsedEndpoint = parse_url($endpoint);
        $endpointPath = $parsedEndpoint['path'] ?? '';

        if (empty($endpointPath) || $endpointPath === '/') {
            $endpoint = rtrim($endpoint, '/') . $tracernestPrefix;
        }

        // Avoid double-appending /api/logs/ingest if already present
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
            Http::timeout(1)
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
