<?php

namespace TracerNest\Console;

use Illuminate\Console\Command;
use TracerNest\TracerNestInstaller;

/**
 * Artisan command to cleanly remove all scaffolded TracerNest files,
 * Kernel middleware registrations, and routes/web.php mounts.
 *
 * Usage:
 *   php artisan tracernest:uninstall
 *   php artisan tracernest:uninstall --view=your_folder_name/file_name
 */
class TracerNestUninstallCommand extends Command
{
    /**
     * The name and signature of the console command.
     */
    protected $signature = 'tracernest:uninstall
                            {--view= : Relative view path inside resources/views to also remove}';

    /**
     * The console command description.
     */
    protected $description = 'Cleanly removes scaffolded TracerNest files, Kernel middleware registration, and routes';

    /**
     * Execute the console command.
     */
    public function handle(): int
    {
        $rawView = $this->option('view');
        $viewPath = is_string($rawView) && trim($rawView) !== '' ? trim($rawView) : null;

        $results = TracerNestInstaller::uninstall($viewPath);

        $this->line("  • Config File        : <info>{$results['config']}</info>");
        $this->line("  • Controller File    : <info>{$results['controller']}</info>");
        $this->line("  • Dashboard View     : <info>{$results['dashboard']}</info>");
        $this->line("  • Middleware File    : <info>{$results['middleware']}</info>");
        $this->line("  • Monolog Handler    : <info>{$results['monolog']}</info>");
        $this->line("  • Telemetry Helper   : <info>{$results['telemetry']}</info>");
        $this->line("  • Routes File        : <info>{$results['routes']}</info>");
        $this->line("  • Kernel Cleanup     : <info>{$results['kernel']}</info>");
        $this->line("  • Web Routes Cleanup : <info>{$results['web_routes']}</info>");
        $this->newLine();
        $this->info('✓ TracerNest scaffolded files removed. You may now safely run composer remove tracernest/tracernest-logger.');

        return Command::SUCCESS;
    }
}
