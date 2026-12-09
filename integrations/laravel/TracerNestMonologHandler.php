<?php

namespace App\Logging;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Monolog\Handler\AbstractProcessingHandler;
use Monolog\LogRecord;

/**
 * TracerNest Monolog 3 Handler for Laravel 13 / 12 / 11
 *
 * Directs Log::info(), Log::error(), Log::warning(), and exception traces
 * directly into TracerNest (either via direct MySQL table insertion or HTTP ingest).
 */
class TracerNestMonologHandler extends AbstractProcessingHandler
{
    protected function write(LogRecord $record): void
    {
        if (!config('tracernest.enabled', true)) {
            return;
        }

        $levelName = strtolower($record->level->getName());
        $level = match ($levelName) {
            'emergency', 'alert', 'critical', 'error' => 'error',
            'warning', 'notice' => 'warn',
            'debug' => 'debug',
            default => 'info',
        };

        $context = $record->context;
        if (isset($context['exception']) && $context['exception'] instanceof \Throwable) {
            $e = $context['exception'];
            $context['exception'] = [
                'class' => get_class($e),
                'message' => $this->redactString($e->getMessage()),
                'file' => $e->getFile(),
                'line' => $e->getLine(),
                'trace' => array_slice(explode("\n", $e->getTraceAsString()), 0, 15),
            ];
        }

        $safeMessage = $this->redactString($record->message);
        $metadata = [
            'framework' => 'laravel',
            'version' => '13',
            'channel' => $record->channel,
            'context' => $this->sanitizeArray($context),
            'extra' => $this->sanitizeArray($record->extra),
        ];

        $retentionDays = (int) config('tracernest.retention_days', 30);
        $expiresAt = $retentionDays > 0 ? (int) ((microtime(true) + ($retentionDays * 86400)) * 1000) : null;

        // Mode 1: Direct MySQL table write (Zero HTTP overhead, shared database)
        $mode = config('tracernest.mode', 'database');
        $rawPrefix = (string) config('tracernest.table_prefix', 'tracenest_');
        $prefix = preg_match('/^[a-zA-Z0-9_]+$/', $rawPrefix) === 1 ? $rawPrefix : 'tracenest_';
        $tableName = $prefix . 'logs';
        $connection = config('tracernest.connection', null);

        if ($mode === 'database') {
            try {
                DB::connection($connection)->table($tableName)->insert([
                    'id' => 'log_mon_' . bin2hex(random_bytes(8)),
                    'timestamp' => (int) ($record->datetime->getTimestamp() * 1000),
                    'expires_at' => $expiresAt,
                    'level' => $level,
                    'source' => 'laravel',
                    'message' => $safeMessage,
                    'raw' => $safeMessage,
                    'metadata' => json_encode($metadata),
                    'tags' => json_encode(['laravel', 'laravel13', 'monolog', $record->channel]),
                ]);
                return;
            } catch (\Throwable $e) {
                // Silently fallback to HTTP mode if database write encounters an issue
            }
        }

        // Mode 2: Asynchronous HTTP Ingestion to TracerNest Server
        $endpoint = rtrim(config('tracernest.endpoint', 'http://127.0.0.1:8001/tracernest'), '/');
        $rawPath = config('tracernest.path');
        if ((empty($rawPath) || $rawPath === '/tracernest') && !empty($endpoint)) {
            $epPath = parse_url($endpoint, PHP_URL_PATH);
            if (!empty($epPath) && $epPath !== '/') {
                $rawPath = $epPath;
            }
        }
        $tracernestPrefix = '/' . trim($rawPath ?: '/tracernest', '/');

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
                    'message' => $safeMessage,
                    'timestamp' => (int) ($record->datetime->getTimestamp() * 1000),
                    'metadata' => $metadata,
                    'tags' => ['laravel', 'laravel13', 'monolog', $record->channel],
                ]);
        } catch (\Throwable $e) {
            // Silently ignore to never disrupt application execution
        }
    }

    protected function sanitizeArray(array $data): array
    {
        $sensitiveKeys = config('tracernest.sanitize_fields', [
            'password', 'password_confirmation', 'current_password', 'secret', 'token',
            'api_key', 'access_token', 'refresh_token', 'authorization', 'credit_card', 'card_number', 'cvv'
        ]);
        foreach ($data as $k => $v) {
            if (is_array($v)) {
                $data[$k] = $this->sanitizeArray($v);
            } elseif (in_array(strtolower((string) $k), $sensitiveKeys, true)) {
                $data[$k] = '••••••••••••';
            } elseif (is_string($v)) {
                $data[$k] = $this->redactString($v);
            }
        }
        return $data;
    }

    protected function redactString(string $val): string
    {
        $val = preg_replace('/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/i', '$1[REDACTED]', $val) ?? $val;
        $val = preg_replace('/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/', '[REDACTED_JWT]', $val) ?? $val;
        return preg_replace('/((?:password|secret|token|api_key)\s*[=:]\s*)[^\s&]+/i', '$1[REDACTED]', $val) ?? $val;
    }
}
