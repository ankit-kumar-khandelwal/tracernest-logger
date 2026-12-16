<?php

namespace TracerNest\Console;

use Illuminate\Console\Command;
use TracerNest\TracerNestInstaller;

/**
 * Artisan command to scaffold TracerNest Controller, Middleware, Config,
 * and define TracerNestMiddleware in the Laravel Kernel file.
 *
 * Usage:
 *   php artisan tracernest:install
 *   php artisan tracernest:install --view=your_folder_name/file_name
 *   php artisan tracernest:install --force
 */
class TracerNestInstallCommand extends Command
{
    /**
     * The name and signature of the console command.
     */
    protected $signature = 'tracernest:install
                            {--force : Overwrite existing files if they already exist}
                            {--view= : Relative view path inside resources/views (e.g. your_folder_name/file_name, default tracernest/dashboard.html)}';

    /**
     * The console command description.
     */
    protected $description = 'Automatically installs TracerNest Controller, View, Middleware, Config, and registers in Kernel';

    /**
     * Execute the console command.
     */
    public function handle(): int
    {
        $this->info('╔═══════════════════════════════════════════════════════════════════╗');
        $this->info('║  TracerNest Telemetry & Flight Recorder Laravel 13 Installer     ║');
        $this->info('╚═══════════════════════════════════════════════════════════════════╝');
        $this->newLine();

        $force = (bool) $this->option('force');
        $rawView = $this->option('view');
        $viewPath = is_string($rawView) && trim($rawView) !== '' ? trim($rawView) : null;

        $this->comment('Verifying and scaffolding required components...');

        $results = TracerNestInstaller::run($force, $viewPath);

        $this->line("  • Config File        : <info>{$results['config']}</info>");
        $this->line("  • Controller File    : <info>{$results['controller']}</info>");
        $this->line("  • Dashboard View     : <info>{$results['dashboard']}</info>");
        $this->line("  • Middleware File    : <info>{$results['middleware']}</info>");
        $this->line("  • Monolog Handler    : <info>{$results['monolog']}</info>");
        $this->line("  • Kernel Registration: <info>{$results['kernel']}</info>");

        $this->newLine();
        $this->info('✓ TracerNest successfully configured and active in your Laravel application!');
        $this->line('  Dashboard URL: <comment>' . url(config('tracernest.path', '/tracernest')) . '</comment>');
        $this->newLine();
        $this->comment('  Usage Telemetry: Disabled by default. Add TRACERNEST_TELEMETRY=true (opt-in) or TRACERNEST_TELEMETRY=false (opt-out) to your .env.');
        $this->line('  Collects only anonymous install ID, versions, framework, storage driver, and app env — never logs, requests, or credentials.');

        return Command::SUCCESS;
    }
}
