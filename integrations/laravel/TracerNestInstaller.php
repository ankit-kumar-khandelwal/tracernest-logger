<?php

namespace TracerNest;

/**
 * TracerNest Automated Runtime Scaffolding & Kernel Integration
 *
 * Automatically verifies, scaffolds, and publishes required files:
 * 1. config/tracernest.php
 * 2. app/Http/Controllers/TracerNestController.php
 * 3. resources/views/tracernest/dashboard.html (configurable via --view or tracernest.dashboard_view)
 * 4. app/Http/Middleware/TracerNestMiddleware.php
 * 5. app/Logging/TracerNestMonologHandler.php
 *
 * And automatically registers TracerNestMiddleware in the Laravel HTTP Kernel:
 * - app/Http/Kernel.php (Laravel 9, 10 & legacy setups)
 * - bootstrap/app.php (Laravel 11, 12, 13)
 * - In-memory runtime Kernel push ($kernel->pushMiddleware)
 */
class TracerNestInstaller
{
    protected static bool $alreadyRan = false;

    /**
     * Normalizes a relative view path under resources/views/ (e.g. 'your_folder_name/file_name').
     */
    public static function normalizeDashboardViewPath(?string $viewPath = null): string
    {
        $raw = $viewPath;
        if ($raw === null || trim($raw) === '') {
            $raw = function_exists('config')
                ? config('tracernest.dashboard_view', 'tracernest/dashboard.html')
                : 'tracernest/dashboard.html';
        }

        $clean = str_replace('\\', '/', trim((string) $raw));
        $clean = ltrim($clean, '/');
        if (str_starts_with($clean, 'resources/views/')) {
            $clean = substr($clean, strlen('resources/views/'));
        } elseif (str_starts_with($clean, 'resources/view/')) {
            $clean = substr($clean, strlen('resources/view/'));
        }
        $clean = preg_replace('#/+#', '/', trim($clean, '/')) ?? '';

        if ($clean === '' || str_contains($clean, '..') || str_contains($clean, "\0")) {
            return 'tracernest/dashboard.html';
        }

        return $clean;
    }

    /**
     * Executes automatic runtime scaffolding and Kernel registration.
     */
    public static function run(bool $force = false, ?string $viewPath = null): array
    {
        if (self::$alreadyRan && !$force) {
            return ['status' => 'already_run'];
        }
        self::$alreadyRan = true;

        // Fast-path during live HTTP requests: if core scaffold files already exist,
        // avoid repeated disk scanning/parsing of Kernel/bootstrap files on every request.
        if (!$force && function_exists('app_path')) {
            $hasController = file_exists(app_path('Http/Controllers/TracerNestController.php'));
            $hasMiddleware = file_exists(app_path('Http/Middleware/TracerNestMiddleware.php'));
            if ($hasController && $hasMiddleware) {
                self::registerRuntimeMiddleware();
                return ['status' => 'fast_boot'];
            }
        }

        $results = [
            'config' => self::createConfigFile($force),
            'controller' => self::createControllerFile($force),
            'dashboard' => self::createDashboardFile($force, $viewPath),
            'middleware' => self::createMiddlewareFile($force),
            'monolog' => self::createMonologHandlerFile($force),
            'telemetry' => self::createTelemetryFile($force),
            'routes' => self::createRoutesFile($force),
            'kernel' => self::defineInKernel(),
        ];

        self::registerRuntimeMiddleware();

        return $results;
    }

    /**
     * Resolves the Laravel application base path.
     */
    public static function getBasePath(string $relative = ''): string
    {
        if (function_exists('base_path')) {
            return base_path($relative);
        }

        $dir = __DIR__;
        for ($i = 0; $i < 6; $i++) {
            if (file_exists($dir . '/artisan') || file_exists($dir . '/composer.json')) {
                return rtrim($dir . '/' . ltrim($relative, '/'), '/');
            }
            $parent = dirname($dir);
            if ($parent === $dir) {
                break;
            }
            $dir = $parent;
        }

        return rtrim(getcwd() . '/' . ltrim($relative, '/'), '/');
    }

    /**
     * Automatically creates config/tracernest.php if not present.
     */
    public static function createConfigFile(bool $force = false): string
    {
        $target = function_exists('config_path') 
            ? config_path('tracernest.php') 
            : self::getBasePath('config/tracernest.php');

        $source = __DIR__ . '/tracernest.php';

        return self::copyIfMissing($source, $target, $force, 'config/tracernest.php');
    }

    /**
     * Automatically creates app/Http/Controllers/TracerNestController.php if not present.
     */
    public static function createControllerFile(bool $force = false): string
    {
        $target = function_exists('app_path') 
            ? app_path('Http/Controllers/TracerNestController.php') 
            : self::getBasePath('app/Http/Controllers/TracerNestController.php');

        $source = __DIR__ . '/TracerNestController.php';

        return self::copyIfMissing($source, $target, $force, 'app/Http/Controllers/TracerNestController.php');
    }

    /**
     * Automatically creates resources/views/<folder>/<file> dashboard view if not present.
     */
    public static function createDashboardFile(bool $force = false, ?string $viewPath = null): string
    {
        $relView = self::normalizeDashboardViewPath($viewPath);
        $relTarget = 'resources/views/' . $relView;
        $target = function_exists('resource_path')
            ? resource_path('views/' . $relView)
            : self::getBasePath($relTarget);

        $source = __DIR__ . '/dashboard.html';
        $res = self::copyIfMissing($source, $target, $force, $relTarget);

        // Keep config/tracernest.php 'dashboard_view' synchronized when custom --view is given
        if ($viewPath !== null && trim($viewPath) !== '') {
            $configTarget = function_exists('config_path')
                ? config_path('tracernest.php')
                : self::getBasePath('config/tracernest.php');
            if (file_exists($configTarget) && is_writable($configTarget)) {
                $cfgContent = file_get_contents($configTarget);
                if (is_string($cfgContent) && str_contains($cfgContent, "'dashboard_view'")) {
                    $escapedView = str_replace(["\\", "'"], ["\\\\", "\\'"], $relView);
                    $updatedCfg = preg_replace(
                        "/('dashboard_view'\s*=>\s*env\(\s*'TRACERNEST_DASHBOARD_VIEW'\s*,\s*')[^']*('\s*\))/",
                        '${1}' . $escapedView . '${2}',
                        $cfgContent,
                        1
                    );
                    if ($updatedCfg && $updatedCfg !== $cfgContent) {
                        @file_put_contents($configTarget, $updatedCfg);
                    }
                }
            }
        }

        return $res;
    }

    /**
     * Automatically creates app/Http/Middleware/TracerNestMiddleware.php if not present.
     */
    public static function createMiddlewareFile(bool $force = false): string
    {
        $target = function_exists('app_path') 
            ? app_path('Http/Middleware/TracerNestMiddleware.php') 
            : self::getBasePath('app/Http/Middleware/TracerNestMiddleware.php');

        $source = __DIR__ . '/TracerNestMiddleware.php';

        return self::copyIfMissing($source, $target, $force, 'app/Http/Middleware/TracerNestMiddleware.php');
    }

    /**
     * Automatically creates app/Logging/TracerNestMonologHandler.php if not present.
     */
    public static function createMonologHandlerFile(bool $force = false): string
    {
        $target = function_exists('app_path') 
            ? app_path('Logging/TracerNestMonologHandler.php') 
            : self::getBasePath('app/Logging/TracerNestMonologHandler.php');

        $source = __DIR__ . '/TracerNestMonologHandler.php';

        return self::copyIfMissing($source, $target, $force, 'app/Logging/TracerNestMonologHandler.php');
    }

    /**
     * Automatically creates routes/TracerNestTelemetry.php if not present.
     */
    public static function createTelemetryFile(bool $force = false): string
    {
        $target = function_exists('base_path')
            ? base_path('routes/TracerNestTelemetry.php')
            : self::getBasePath('routes/TracerNestTelemetry.php');

        $source = __DIR__ . '/TracerNestTelemetry.php';

        return self::copyIfMissing($source, $target, $force, 'routes/TracerNestTelemetry.php');
    }

    /**
     * Automatically creates routes/tracernest.php if not present.
     */
    public static function createRoutesFile(bool $force = false): string
    {
        $target = function_exists('base_path') 
            ? base_path('routes/tracernest.php') 
            : self::getBasePath('routes/tracernest.php');

        $source = __DIR__ . '/routes.php';

        return self::copyIfMissing($source, $target, $force, 'routes/tracernest.php');
    }

    /**
     * Safely copies source file to target directory if missing or forced.
     */
    protected static function copyIfMissing(string $source, string $target, bool $force, string $label): string
    {
        if (!file_exists($source)) {
            return "skipped (source missing: {$source})";
        }

        if (file_exists($target) && !$force) {
            return "exists ({$label})";
        }

        $dir = dirname($target);
        if (!is_dir($dir)) {
            @mkdir($dir, 0755, true);
        }

        if (@copy($source, $target)) {
            return "created ({$label})";
        }

        return "failed to write ({$label})";
    }

    /**
     * Inserts TracerNestMiddleware into Kernel::\$middleware while ensuring
     * any preceding entry (e.g. SecureHeaders::class without a trailing comma)
     * receives a comma before appending.
     */
    public static function insertMiddlewareIntoKernelContent(string $content): string
    {
        if (str_contains($content, 'TracerNestMiddleware')) {
            return $content;
        }

        $pattern = '/^([ \t]*)(protected\s+\$middleware\s*=\s*\[)([^\]]*?)([ \t]*\];)/m';
        if (preg_match($pattern, $content, $match, PREG_OFFSET_CAPTURE) !== 1) {
            return $content;
        }

        $baseIndent = $match[1][0];
        $prefix = $match[2][0];
        $inner = $match[3][0];
        $closing = $match[4][0];
        $itemIndent = $baseIndent . '    ';

        $lastCodeIdx = -1;
        $len = strlen($inner);
        $i = 0;
        while ($i < $len) {
            $ch = $inner[$i];
            $next = ($i + 1 < $len) ? $inner[$i + 1] : '';
            if ($ch === '/' && $next === '/') {
                $nl = strpos($inner, "\n", $i + 2);
                if ($nl === false) {
                    break;
                }
                $i = $nl + 1;
                continue;
            }
            if ($ch === '#') {
                $nl = strpos($inner, "\n", $i + 1);
                if ($nl === false) {
                    break;
                }
                $i = $nl + 1;
                continue;
            }
            if ($ch === '/' && $next === '*') {
                $endComment = strpos($inner, '*/', $i + 2);
                if ($endComment === false) {
                    break;
                }
                $i = $endComment + 2;
                continue;
            }
            if (!ctype_space($ch)) {
                $lastCodeIdx = $i;
            }
            $i++;
        }

        $body = $inner;
        if ($lastCodeIdx !== -1 && $body[$lastCodeIdx] !== ',') {
            $body = substr($body, 0, $lastCodeIdx + 1) . ',' . substr($body, $lastCodeIdx + 1);
        }

        $body = rtrim($body, " \t");
        if ($body === '' || !str_ends_with($body, "\n")) {
            $body .= "\n";
        }

        $replacement = $baseIndent . $prefix . $body . $itemIndent . "\\App\\Http\\Middleware\\TracerNestMiddleware::class,\n" . $baseIndent . ltrim($closing);
        $startOffset = (int) $match[0][1];
        $matchLen = strlen($match[0][0]);

        return substr($content, 0, $startOffset) . $replacement . substr($content, $startOffset + $matchLen);
    }

    /**
     * Defines TracerNestMiddleware in Laravel Kernel file:
     * - Checks app/Http/Kernel.php (Laravel 9/10/legacy)
     * - Checks bootstrap/app.php (Laravel 11, 12, 13)
     */
    public static function defineInKernel(): string
    {
        $status = [];

        // 1. Check Laravel 9/10 Kernel: app/Http/Kernel.php
        $kernelPath = function_exists('app_path') 
            ? app_path('Http/Kernel.php') 
            : self::getBasePath('app/Http/Kernel.php');

        if (file_exists($kernelPath) && is_writable($kernelPath)) {
            $content = file_get_contents($kernelPath);
            if (!str_contains($content, 'TracerNestMiddleware')) {
                $updated = self::insertMiddlewareIntoKernelContent($content);
                if ($updated !== $content && file_put_contents($kernelPath, $updated) !== false) {
                    $status[] = 'defined in app/Http/Kernel.php';
                }
            } else {
                $status[] = 'already present in app/Http/Kernel.php';
            }
        }

        // 2. Check Laravel 11/12/13: bootstrap/app.php
        $bootstrapAppPath = self::getBasePath('bootstrap/app.php');
        if (file_exists($bootstrapAppPath) && is_writable($bootstrapAppPath)) {
            $content = file_get_contents($bootstrapAppPath);
            if (!str_contains($content, 'TracerNestMiddleware')) {
                // Case A: withMiddleware closure exists
                if (preg_match('/(->withMiddleware\s*\(\s*function\s*\(\s*Middleware\s*\$middleware\s*\)\s*\{)/s', $content)) {
                    $replacement = "$1\n        \$middleware->append(\\App\\Http\\Middleware\\TracerNestMiddleware::class);";
                    $updated = preg_replace('/(->withMiddleware\s*\(\s*function\s*\(\s*Middleware\s*\$middleware\s*\)\s*\{)/s', $replacement, $content, 1);
                    if ($updated && file_put_contents($bootstrapAppPath, $updated) !== false) {
                        $status[] = 'defined in bootstrap/app.php';
                    }
                } elseif (preg_match('/(->withMiddleware\s*\(\s*function\s*\(\s*\$middleware\s*\)\s*\{)/s', $content)) {
                    $replacement = "$1\n        \$middleware->append(\\App\\Http\\Middleware\\TracerNestMiddleware::class);";
                    $updated = preg_replace('/(->withMiddleware\s*\(\s*function\s*\(\s*\$middleware\s*\)\s*\{)/s', $replacement, $content, 1);
                    if ($updated && file_put_contents($bootstrapAppPath, $updated) !== false) {
                        $status[] = 'defined in bootstrap/app.php';
                    }
                }
            } else {
                $status[] = 'already present in bootstrap/app.php';
            }
        }

        if (empty($status)) {
            return 'in-memory runtime registered';
        }

        return implode(', ', $status);
    }

    /**
     * Dynamically registers the middleware into the active HTTP Kernel in memory.
     * Guarantees that TracerNest intercepts requests even if physical file write permissions are restricted.
     */
    public static function registerRuntimeMiddleware(): void
    {
        if (!function_exists('app')) {
            return;
        }

        try {
            $app = app();
            $kernelRegistered = false;
            if ($app && $app->bound(\Illuminate\Contracts\Http\Kernel::class)) {
                $kernel = $app->make(\Illuminate\Contracts\Http\Kernel::class);
                if (method_exists($kernel, 'hasMiddleware') && $kernel->hasMiddleware(\App\Http\Middleware\TracerNestMiddleware::class)) {
                    $kernelRegistered = true;
                } elseif (method_exists($kernel, 'pushMiddleware')) {
                    $kernel->pushMiddleware(\App\Http\Middleware\TracerNestMiddleware::class);
                    $kernelRegistered = true;
                }
            }

            // Only push to 'web' group if global Kernel registration was unavailable,
            // preventing double middleware execution per request.
            if (!$kernelRegistered && $app && $app->bound('router')) {
                $router = $app->make('router');
                if (method_exists($router, 'pushMiddlewareToGroup')) {
                    $router->pushMiddlewareToGroup('web', \App\Http\Middleware\TracerNestMiddleware::class);
                }
            }
        } catch (\Throwable $e) {
            // Silently continue
        }
    }

    /**
     * Removes TracerNestMiddleware entries from Kernel/bootstrap file contents.
     */
    public static function unregisterMiddlewareFromKernelContent(string $content): string
    {
        if (!str_contains($content, 'TracerNestMiddleware')) {
            return $content;
        }

        $updated = preg_replace(
            '/^[ \t]*[^\r\n]*TracerNestMiddleware::class[^\r\n]*(?:\r?\n)?/m',
            '',
            $content
        );

        return is_string($updated) ? $updated : $content;
    }

    /**
     * Cleanly removes all scaffolded TracerNest files, Kernel registrations, and routes/web.php mounts.
     */
    public static function uninstall(?string $viewPath = null): array
    {
        $configuredView = self::normalizeDashboardViewPath($viewPath);
        $configTarget = function_exists('config_path')
            ? config_path('tracernest.php')
            : self::getBasePath('config/tracernest.php');

        if ($viewPath === null && file_exists($configTarget)) {
            $cfgContent = @file_get_contents($configTarget);
            if (is_string($cfgContent) && preg_match("/'dashboard_view'\s*=>\s*env\(\s*'TRACERNEST_DASHBOARD_VIEW'\s*,\s*'([^']+)'/", $cfgContent, $m)) {
                $configuredView = self::normalizeDashboardViewPath($m[1]);
            }
        }

        $deleteIfPresent = static function (string $path, string $label): string {
            if (!file_exists($path)) {
                return "not present ({$label})";
            }
            return @unlink($path) ? "removed ({$label})" : "failed to remove ({$label})";
        };

        $dashTarget = function_exists('resource_path')
            ? resource_path('views/' . $configuredView)
            : self::getBasePath('resources/views/' . $configuredView);
        $defaultDashTarget = function_exists('resource_path')
            ? resource_path('views/tracernest/dashboard.html')
            : self::getBasePath('resources/views/tracernest/dashboard.html');

        $dashResult = $deleteIfPresent($dashTarget, 'resources/views/' . $configuredView);
        if ($defaultDashTarget !== $dashTarget && file_exists($defaultDashTarget)) {
            @unlink($defaultDashTarget);
        }
        $defaultDashDir = dirname($defaultDashTarget);
        if (is_dir($defaultDashDir)) {
            $remaining = @scandir($defaultDashDir);
            if (is_array($remaining) && count(array_diff($remaining, ['.', '..'])) === 0) {
                @rmdir($defaultDashDir);
            }
        }

        $results = [
            'config' => $deleteIfPresent($configTarget, 'config/tracernest.php'),
            'controller' => $deleteIfPresent(
                function_exists('app_path') ? app_path('Http/Controllers/TracerNestController.php') : self::getBasePath('app/Http/Controllers/TracerNestController.php'),
                'app/Http/Controllers/TracerNestController.php'
            ),
            'dashboard' => $dashResult,
            'middleware' => $deleteIfPresent(
                function_exists('app_path') ? app_path('Http/Middleware/TracerNestMiddleware.php') : self::getBasePath('app/Http/Middleware/TracerNestMiddleware.php'),
                'app/Http/Middleware/TracerNestMiddleware.php'
            ),
            'monolog' => $deleteIfPresent(
                function_exists('app_path') ? app_path('Logging/TracerNestMonologHandler.php') : self::getBasePath('app/Logging/TracerNestMonologHandler.php'),
                'app/Logging/TracerNestMonologHandler.php'
            ),
            'telemetry' => $deleteIfPresent(
                function_exists('base_path') ? base_path('routes/TracerNestTelemetry.php') : self::getBasePath('routes/TracerNestTelemetry.php'),
                'routes/TracerNestTelemetry.php'
            ),
            'routes' => $deleteIfPresent(
                function_exists('base_path') ? base_path('routes/tracernest.php') : self::getBasePath('routes/tracernest.php'),
                'routes/tracernest.php'
            ),
        ];

        $kernelCleaned = [];
        $kernelPath = function_exists('app_path') ? app_path('Http/Kernel.php') : self::getBasePath('app/Http/Kernel.php');
        if (file_exists($kernelPath) && is_writable($kernelPath)) {
            $content = file_get_contents($kernelPath);
            if (is_string($content) && str_contains($content, 'TracerNestMiddleware')) {
                $updated = self::unregisterMiddlewareFromKernelContent($content);
                if ($updated !== $content && @file_put_contents($kernelPath, $updated) !== false) {
                    $kernelCleaned[] = 'cleaned app/Http/Kernel.php';
                }
            }
        }

        $bootstrapAppPath = self::getBasePath('bootstrap/app.php');
        if (file_exists($bootstrapAppPath) && is_writable($bootstrapAppPath)) {
            $content = file_get_contents($bootstrapAppPath);
            if (is_string($content) && str_contains($content, 'TracerNestMiddleware')) {
                $updated = self::unregisterMiddlewareFromKernelContent($content);
                if ($updated !== $content && @file_put_contents($bootstrapAppPath, $updated) !== false) {
                    $kernelCleaned[] = 'cleaned bootstrap/app.php';
                }
            }
        }
        $results['kernel'] = !empty($kernelCleaned) ? implode(', ', $kernelCleaned) : 'clean';

        $webRoutesCleaned = 'clean';
        $webRoutesPath = function_exists('base_path') ? base_path('routes/web.php') : self::getBasePath('routes/web.php');
        if (file_exists($webRoutesPath) && is_writable($webRoutesPath)) {
            $content = file_get_contents($webRoutesPath);
            if (is_string($content) && (str_contains($content, 'routes/tracernest.php') || str_contains($content, 'tracernest-logger/integrations/laravel/routes.php'))) {
                $updated = preg_replace(
                    '/\r?\n?\/\/ TracerNest Operations Dashboard & Telemetry Routes\r?\nif \(class_exists\(\\\\App\\\\Http\\\\Controllers\\\\TracerNestController::class\)\) \{[\s\S]*?\r?\n\s*\}\r?\n\}/',
                    '',
                    $content
                );
                if (!is_string($updated) || $updated === $content) {
                    $updated = preg_replace(
                        '/\r?\n?\/\/ TracerNest Operations Dashboard & Telemetry Routes\r?\nif \(file_exists\(base_path\(\'routes\/tracernest\.php\'\)\)\) \{[\s\S]*?\r?\n\}/',
                        '',
                        $content
                    );
                }
                if (is_string($updated) && $updated !== $content && @file_put_contents($webRoutesPath, rtrim($updated) . "\n") !== false) {
                    $webRoutesCleaned = 'cleaned routes/web.php';
                }
            }
        }
        $results['web_routes'] = $webRoutesCleaned;

        return $results;
    }
}
