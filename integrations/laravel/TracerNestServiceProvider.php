<?php

namespace TracerNest;

use Illuminate\Support\ServiceProvider;
use TracerNest\Console\TracerNestInstallCommand;
use TracerNest\Console\TracerNestUninstallCommand;

/**
 * TracerNest Laravel Service Provider
 *
 * Automatically discovered by Laravel via package discovery.
 * On explicit CLI installation (`php artisan tracernest:install` or `vendor:publish`):
 * 1. Scaffolds Controller, Middleware, Dashboard View, and Config files.
 * 2. Defines TracerNestMiddleware in the Laravel Kernel.
 * 3. Registers dashboard and API routes when TracerNest is installed & enabled.
 * 4. Never auto-scaffolds or re-creates files silently during runtime boot.
 */
class TracerNestServiceProvider extends ServiceProvider
{
    /**
     * Register any application services.
     */
    public function register(): void
    {
        $configPath = __DIR__ . '/tracernest.php';
        if (file_exists($configPath)) {
            $this->mergeConfigFrom($configPath, 'tracernest');
        }
    }

    /**
     * Bootstrap any application services.
     */
    public function boot(): void
    {
        $hasConfigFile = function_exists('config_path') && file_exists(config_path('tracernest.php'));
        $hasController = class_exists(\App\Http\Controllers\TracerNestController::class);
        $isEnabled = !function_exists('config') || config('tracernest.enabled', true) !== false;

        // 1. Initialize privacy-first opt-in usage telemetry only when TracerNest is installed & enabled
        if ($isEnabled && ($hasConfigFile || $hasController)) {
            TracerNestTelemetry::register($this->app);
        }

        // 2. Automatically load TracerNest routes only when scaffolded Controller exists & enabled
        $routesPath = __DIR__ . '/routes.php';
        if ($isEnabled && $hasController && file_exists($routesPath)) {
            $this->loadRoutesFrom($routesPath);
        }

        // 3. Register Publishing Tags & Artisan Commands
        if ($this->app->runningInConsole()) {
            $this->publishes([
                __DIR__ . '/tracernest.php' => config_path('tracernest.php'),
            ], 'tracernest-config');

            $this->publishes([
                __DIR__ . '/TracerNestController.php' => app_path('Http/Controllers/TracerNestController.php'),
            ], 'tracernest-controller');

            $this->publishes([
                __DIR__ . '/TracerNestMiddleware.php' => app_path('Http/Middleware/TracerNestMiddleware.php'),
            ], 'tracernest-middleware');

            $this->publishes([
                __DIR__ . '/TracerNestMonologHandler.php' => app_path('Logging/TracerNestMonologHandler.php'),
            ], 'tracernest-monolog');

            $this->publishes([
                __DIR__ . '/dashboard.html' => resource_path('views/tracernest/dashboard.html'),
            ], 'tracernest-dashboard');

            $this->publishes([
                __DIR__ . '/dashboard.html' => public_path('vendor/tracernest/dashboard.html'),
            ], 'tracernest-assets');

            $this->publishes([
                __DIR__ . '/routes.php' => base_path('routes/tracernest.php'),
            ], 'tracernest-routes');

            $this->publishes([
                __DIR__ . '/tracernest.php' => config_path('tracernest.php'),
                __DIR__ . '/TracerNestController.php' => app_path('Http/Controllers/TracerNestController.php'),
                __DIR__ . '/dashboard.html' => resource_path('views/tracernest/dashboard.html'),
                __DIR__ . '/TracerNestMiddleware.php' => app_path('Http/Middleware/TracerNestMiddleware.php'),
                __DIR__ . '/TracerNestMonologHandler.php' => app_path('Logging/TracerNestMonologHandler.php'),
                __DIR__ . '/routes.php' => base_path('routes/tracernest.php'),
            ], 'tracernest');

            $this->commands([
                TracerNestInstallCommand::class,
                TracerNestUninstallCommand::class,
            ]);
        }
    }
}
