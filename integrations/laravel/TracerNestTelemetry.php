<?php

namespace TracerNest;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;

/**
 * Privacy-First Usage Telemetry Client for TracerNest (Laravel)
 *
 * Strictly opt-in (`'telemetry' => true` or `TRACERNEST_TELEMETRY=true`).
 * When disabled or left unset (`null`), zero outbound requests are ever made.
 * Collects only a randomly generated persistent installation ID, package version,
 * PHP runtime version, Laravel framework version, storage adapter, and environment.
 * Never collects application logs, request data, credentials, or sensitive info.
 */
class TracerNestTelemetry
{
    public const PACKAGE_VERSION = '2.1.12';
    public const HEARTBEAT_SECONDS = 86400;
    public const DEFAULT_ENDPOINT = 'https://telemetry.tracernest.online/v1/events';

    public const CONSENT_NOTICE = '[TracerNest] Privacy-first usage telemetry is disabled because TRACERNEST_TELEMETRY is not configured. Telemetry helps improve TracerNest by collecting limited usage statistics (installationId, packageVersion, runtimeVersion, framework, storageAdapter, environment) without collecting application logs, request data, credentials, or sensitive information. Explicitly set TRACERNEST_TELEMETRY=true to opt in or TRACERNEST_TELEMETRY=false to opt out and silence this notice.';

    private const META_INSTALLATION_ID = 'telemetry_installation_id';
    private const META_INSTALLATION_SECRET = 'telemetry_installation_secret';
    private const META_NOTICE_SHOWN = 'telemetry_notice_shown';
    private const META_ACTIVATION_SENT_AT = 'telemetry_activation_sent_at';
    private const META_LAST_HEARTBEAT_AT = 'telemetry_last_heartbeat_at';
    private const FAILED_ACTIVATION_COOLDOWN_SECONDS = 300;

    protected static bool $registeredInProcess = false;
    protected static bool $noticeShownInProcess = false;

    /**
     * Evaluates telemetry preference during Laravel boot and schedules non-blocking dispatch on termination.
     */
    public static function register($app = null): void
    {
        if (self::$registeredInProcess) {
            return;
        }
        self::$registeredInProcess = true;

        try {
            $pref = self::resolvePreference();

            if ($pref === false) {
                return;
            }

            $runTelemetry = static function () use ($app, $pref): void {
                try {
                    if ($pref === null) {
                        self::emitConsentNoticeOnce();
                        return;
                    }

                    $endpoint = self::resolveEndpoint();
                    if ($endpoint === null) {
                        return;
                    }

                    $creds = self::getOrCreateInstallationCredentials();
                    $installationId = $creds['installationId'];
                    $installationSecret = $creds['installationSecret'];
                    $now = time();
                    $activationSentAt = (int) (self::getMeta(self::META_ACTIVATION_SENT_AT) ?? 0);
                    $lastHeartbeatAt = (int) (self::getMeta(self::META_LAST_HEARTBEAT_AT) ?? 0);

                    $event = null;
                    if ($activationSentAt <= 0) {
                        if ($lastHeartbeatAt <= 0 || ($now - $lastHeartbeatAt) >= self::FAILED_ACTIVATION_COOLDOWN_SECONDS) {
                            $event = 'activation';
                        }
                    } elseif (($now - $lastHeartbeatAt) >= self::HEARTBEAT_SECONDS) {
                        $event = 'heartbeat';
                    }

                    if ($event === null) {
                        return;
                    }

                    // Record cooldown timestamp immediately so concurrent workers never flood retries
                    self::setMeta(self::META_LAST_HEARTBEAT_AT, (string) $now);

                    $payload = self::buildPayload($event, $installationId, $app);
                    $status = self::sendEvent($endpoint, $payload, $installationSecret);
                    if ($event === 'activation' && ($status !== null && (($status >= 200 && $status < 300) || $status === 409))) {
                        self::setMeta(self::META_ACTIVATION_SENT_AT, (string) $now);
                    } elseif ($event === 'heartbeat' && $status === 401) {
                        self::deleteMeta(self::META_ACTIVATION_SENT_AT);
                    }
                } catch (\Throwable $e) {
                    // Telemetry failures must never disrupt host application execution
                }
            };

            // Fast local file check avoids scheduling/DB hits when consent notice was already emitted
            if ($pref === null && self::hasLocalFileMeta(self::META_NOTICE_SHOWN)) {
                self::$noticeShownInProcess = true;
                return;
            }

            if ($app && method_exists($app, 'terminating')) {
                $app->terminating($runTelemetry);
            } else {
                $runTelemetry();
            }
        } catch (\Throwable $e) {
            // Telemetry failures must never disrupt host application execution
        }
    }

    protected static function hasLocalFileMeta(string $key): bool
    {
        try {
            $path = self::getMetaFilePath();
            if (!file_exists($path)) {
                return false;
            }
            $data = json_decode((string) @file_get_contents($path), true);
            return is_array($data) && isset($data[$key]) && $data[$key] === '1';
        } catch (\Throwable $e) {
            return false;
        }
    }

    /**
     * Resolves configured telemetry preference as bool or null (unset).
     */
    public static function resolvePreference(): ?bool
    {
        if (!function_exists('config')) {
            return null;
        }

        $raw = config('tracernest.telemetry', null);
        if (is_bool($raw)) {
            return $raw;
        }
        if ($raw === null || $raw === '') {
            return null;
        }
        if (is_int($raw)) {
            return $raw === 1 ? true : ($raw === 0 ? false : null);
        }
        if (is_string($raw)) {
            $parsed = filter_var(trim($raw), FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
            return $parsed;
        }

        return null;
    }

    /**
     * Builds the strict allowlisted usage telemetry payload.
     */
    public static function buildPayload(string $event, string $installationId, $app = null): array
    {
        $frameworkVersion = ($app && method_exists($app, 'version'))
            ? (string) $app->version()
            : 'unknown';

        $environment = ($app && method_exists($app, 'environment'))
            ? (string) $app->environment()
            : (function_exists('config') ? (string) config('app.env', 'unspecified') : 'unspecified');

        return [
            'installationId' => $installationId,
            'event' => $event === 'heartbeat' ? 'heartbeat' : 'activation',
            'packageVersion' => self::PACKAGE_VERSION,
            'runtimeVersion' => 'php/' . PHP_VERSION,
            'framework' => 'laravel/' . self::sanitizeToken($frameworkVersion, 'unknown'),
            'storageAdapter' => self::resolveStorageAdapter(),
            'environment' => self::sanitizeToken(strtolower($environment), 'unspecified'),
            'timestamp' => gmdate('c'),
        ];
    }

    /**
     * Deletes remote telemetry records for this installation ID and clears local telemetry metadata.
     */
    public static function deleteRemoteData(): array
    {
        $installationId = self::getMeta(self::META_INSTALLATION_ID);
        $installationSecret = self::getMeta(self::META_INSTALLATION_SECRET);
        $remoteDeleted = false;

        if (is_string($installationId) && self::isValidUuidV4($installationId)) {
            $endpoint = self::resolveEndpoint();
            if ($endpoint !== null) {
                $parts = parse_url($endpoint);
                $scheme = $parts['scheme'] ?? 'https';
                $host = $parts['host'] ?? '';
                $port = isset($parts['port']) ? ':' . $parts['port'] : '';
                if ($host !== '') {
                    $deleteUrl = $scheme . '://' . $host . $port . '/v1/installations/' . rawurlencode($installationId);
                    $headers = self::buildSecurityHeaders($installationSecret, false);
                    try {
                        if (class_exists(Http::class)) {
                            $res = Http::timeout(2)->withHeaders($headers)->delete($deleteUrl);
                            $remoteDeleted = $res->successful();
                        } else {
                            $headerLines = '';
                            foreach ($headers as $k => $v) {
                                $headerLines .= $k . ': ' . $v . "\r\n";
                            }
                            $ctx = stream_context_create([
                                'http' => [
                                    'method' => 'DELETE',
                                    'header' => $headerLines,
                                    'timeout' => 2,
                                    'ignore_errors' => true,
                                ],
                            ]);
                            @file_get_contents($deleteUrl, false, $ctx);
                            $status = self::extractHttpStatus($http_response_header ?? []);
                            $remoteDeleted = $status !== null && $status >= 200 && $status < 300;
                        }
                    } catch (\Throwable $e) {
                        $remoteDeleted = false;
                    }
                }
            }
        }

        self::deleteMeta(self::META_INSTALLATION_ID);
        self::deleteMeta(self::META_INSTALLATION_SECRET);
        self::deleteMeta(self::META_ACTIVATION_SENT_AT);
        self::deleteMeta(self::META_LAST_HEARTBEAT_AT);

        return [
            'deleted' => $remoteDeleted || !$installationId,
            'installationId' => $installationId ?: null,
        ];
    }

    /**
     * Resets in-process guards (useful in PHPUnit / integration test suites).
     */
    public static function resetInProcessState(): void
    {
        self::$registeredInProcess = false;
        self::$noticeShownInProcess = false;
    }

    protected static function emitConsentNoticeOnce(): void
    {
        if (self::$noticeShownInProcess || self::hasLocalFileMeta(self::META_NOTICE_SHOWN)) {
            self::$noticeShownInProcess = true;
            return;
        }
        if (self::getMeta(self::META_NOTICE_SHOWN) === '1') {
            self::$noticeShownInProcess = true;
            self::writeLocalFileMeta(self::META_NOTICE_SHOWN, '1');
            return;
        }

        self::$noticeShownInProcess = true;
        self::setMeta(self::META_NOTICE_SHOWN, '1');
        self::writeLocalFileMeta(self::META_NOTICE_SHOWN, '1');

        try {
            if (class_exists(Log::class)) {
                Log::info(self::CONSENT_NOTICE);
                return;
            }
        } catch (\Throwable $e) {
            // Fall through to error_log if Log facade unavailable
        }

        @error_log(self::CONSENT_NOTICE);
    }

    protected static function resolveEndpoint(): ?string
    {
        $raw = function_exists('config')
            ? (string) config('tracernest.telemetry_endpoint', self::DEFAULT_ENDPOINT)
            : self::DEFAULT_ENDPOINT;
        $raw = trim($raw);
        $parts = @parse_url($raw);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            return null;
        }

        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        if ($scheme === 'https') {
            return $raw;
        }
        if ($scheme === 'http' && in_array($host, ['127.0.0.1', 'localhost', '::1'], true)) {
            return $raw;
        }

        return null;
    }

    protected static function resolveStorageAdapter(): string
    {
        try {
            $mode = function_exists('config') ? (string) config('tracernest.mode', 'database') : 'database';
            if ($mode === 'http') {
                return 'http';
            }
            $conn = function_exists('config') ? config('tracernest.connection', null) : null;
            if (class_exists(DB::class)) {
                $driver = DB::connection($conn)->getDriverName();
                return self::sanitizeToken(strtolower((string) $driver), 'sql');
            }
        } catch (\Throwable $e) {
            // Fallback safely
        }
        return 'database';
    }

    protected static function getOrCreateInstallationId(): string
    {
        return self::getOrCreateInstallationCredentials()['installationId'];
    }

    protected static function getOrCreateInstallationCredentials(): array
    {
        $existingId = self::getMeta(self::META_INSTALLATION_ID);
        $existingSecret = self::getMeta(self::META_INSTALLATION_SECRET);
        if (
            is_string($existingId)
            && self::isValidUuidV4($existingId)
            && is_string($existingSecret)
            && self::isValidSecret($existingSecret)
        ) {
            return [
                'installationId' => $existingId,
                'installationSecret' => $existingSecret,
            ];
        }

        $uuid = self::generateUuidV4();
        $secret = rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');

        self::setMeta(self::META_INSTALLATION_ID, $uuid);
        self::setMeta(self::META_INSTALLATION_SECRET, $secret);
        self::deleteMeta(self::META_ACTIVATION_SENT_AT);

        return [
            'installationId' => $uuid,
            'installationSecret' => $secret,
        ];
    }

    protected static function generateUuidV4(): string
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
    }

    protected static function isValidUuidV4(string $id): bool
    {
        return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $id) === 1;
    }

    protected static function isValidSecret(?string $secret): bool
    {
        return is_string($secret) && preg_match('/^[A-Za-z0-9_-]{32,128}$/', $secret) === 1;
    }

    protected static function buildSecurityHeaders(?string $installationSecret = null, bool $includeJsonContentType = true): array
    {
        $headers = [
            'X-TracerNest-Timestamp' => (string) time(),
            'X-TracerNest-Nonce' => self::generateUuidV4(),
        ];
        if ($includeJsonContentType) {
            $headers['Content-Type'] = 'application/json';
        }
        if (self::isValidSecret($installationSecret)) {
            $headers['X-TracerNest-Install-Secret'] = (string) $installationSecret;
        }
        return $headers;
    }

    protected static function extractHttpStatus($responseHeaders): ?int
    {
        if (!is_array($responseHeaders) || empty($responseHeaders[0])) {
            return null;
        }
        if (preg_match('/^HTTP\/\S+\s+(\d{3})/', (string) $responseHeaders[0], $matches) === 1) {
            return (int) $matches[1];
        }
        return null;
    }

    protected static function sanitizeToken(string $raw, string $fallback): string
    {
        $cleaned = preg_replace('/[^a-zA-Z0-9._+-]/', '', substr(trim($raw), 0, 40));
        return ($cleaned !== null && $cleaned !== '') ? $cleaned : $fallback;
    }

    protected static function sendEvent(string $endpoint, array $payload, ?string $installationSecret = null): ?int
    {
        $headers = self::buildSecurityHeaders($installationSecret, true);
        try {
            if (class_exists(Http::class)) {
                $response = Http::timeout(2)
                    ->withHeaders($headers)
                    ->post($endpoint, $payload);
                return $response->status();
            }
        } catch (\Throwable $e) {
            // Silently ignore so endpoint errors never affect Laravel
            return null;
        }

        try {
            $json = json_encode($payload);
            if ($json === false) {
                return null;
            }
            $headerLines = '';
            foreach ($headers as $k => $v) {
                $headerLines .= $k . ': ' . $v . "\r\n";
            }
            $ctx = stream_context_create([
                'http' => [
                    'method' => 'POST',
                    'header' => $headerLines,
                    'content' => $json,
                    'timeout' => 2,
                    'ignore_errors' => true,
                ],
            ]);
            @file_get_contents($endpoint, false, $ctx);
            return self::extractHttpStatus($http_response_header ?? []);
        } catch (\Throwable $e) {
            // Ignore errors silently
            return null;
        }
    }

    protected static function getMetaFilePath(): string
    {
        if (function_exists('storage_path')) {
            return storage_path('framework/cache/tracernest_telemetry.json');
        }
        return sys_get_temp_dir() . '/tracernest_telemetry_' . substr(hash('sha256', __DIR__), 0, 12) . '.json';
    }

    protected static function getMeta(string $key): ?string
    {
        try {
            if (class_exists(DB::class)) {
                $prefix = function_exists('config') ? (string) config('tracernest.table_prefix', 'tracenest_') : 'tracenest_';
                $conn = function_exists('config') ? config('tracernest.connection', null) : null;
                $row = DB::connection($conn)->table($prefix . 'meta')->where('key', $key)->first();
                if ($row && isset($row->value)) {
                    return (string) $row->value;
                }
            }
        } catch (\Throwable $e) {
            // Fall back to cache JSON file
        }

        try {
            $path = self::getMetaFilePath();
            if (file_exists($path)) {
                $data = json_decode((string) file_get_contents($path), true);
                if (is_array($data) && isset($data[$key])) {
                    return (string) $data[$key];
                }
            }
        } catch (\Throwable $e) {
            // Ignore file read errors
        }

        return null;
    }

    protected static function setMeta(string $key, string $value): void
    {
        $savedToDb = false;
        try {
            if (class_exists(DB::class)) {
                $prefix = function_exists('config') ? (string) config('tracernest.table_prefix', 'tracenest_') : 'tracenest_';
                $conn = function_exists('config') ? config('tracernest.connection', null) : null;
                DB::connection($conn)->table($prefix . 'meta')->updateOrInsert(
                    ['key' => $key],
                    ['value' => $value]
                );
                $savedToDb = true;
            }
        } catch (\Throwable $e) {
            // Fall back to cache JSON file
        }

        if ($savedToDb) {
            return;
        }

        self::writeLocalFileMeta($key, $value);
    }

    protected static function writeLocalFileMeta(string $key, string $value): void
    {
        try {
            $path = self::getMetaFilePath();
            $dir = dirname($path);
            if (!is_dir($dir)) {
                @mkdir($dir, 0755, true);
            }
            $data = [];
            if (file_exists($path)) {
                $decoded = json_decode((string) file_get_contents($path), true);
                if (is_array($decoded)) {
                    $data = $decoded;
                }
            }
            $data[$key] = $value;
            $tmpPath = $path . '.tmp.' . bin2hex(random_bytes(4));
            if (@file_put_contents($tmpPath, json_encode($data)) !== false) {
                @chmod($tmpPath, 0600);
                @rename($tmpPath, $path);
            }
        } catch (\Throwable $e) {
            // Ignore file write errors
        }
    }

    protected static function deleteMeta(string $key): void
    {
        try {
            if (class_exists(DB::class)) {
                $prefix = function_exists('config') ? (string) config('tracernest.table_prefix', 'tracenest_') : 'tracenest_';
                $conn = function_exists('config') ? config('tracernest.connection', null) : null;
                DB::connection($conn)->table($prefix . 'meta')->where('key', $key)->delete();
            }
        } catch (\Throwable $e) {
            // Ignore DB cleanup error
        }

        try {
            $path = self::getMetaFilePath();
            if (file_exists($path)) {
                $data = json_decode((string) file_get_contents($path), true);
                if (is_array($data) && array_key_exists($key, $data)) {
                    unset($data[$key]);
                    @file_put_contents($path, json_encode($data));
                }
            }
        } catch (\Throwable $e) {
            // Ignore file cleanup error
        }
    }
}
