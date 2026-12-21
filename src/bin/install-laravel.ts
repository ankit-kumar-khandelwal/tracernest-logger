#!/usr/bin/env node

/**
 * TracerNest Telemetry & Flight Recorder Laravel 13 Installer CLI
 *
 * Automatically scaffolds Controller, Middleware, Config, and registers
 * TracerNestMiddleware in Laravel's Kernel file (app/Http/Kernel.php or bootstrap/app.php).
 *
 * Usage:
 *   npx tracernest-install-laravel
 *   npx tracernest-install-laravel --view=your_folder_name/file_name
 *   npx tracernest-install-laravel --force
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';

export function normalizeDashboardViewPath(rawView?: string): string {
  if (!rawView || !rawView.trim()) {
    return 'tracernest/dashboard.html';
  }
  let clean = rawView.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.startsWith('resources/views/')) {
    clean = clean.slice('resources/views/'.length);
  } else if (clean.startsWith('resources/view/')) {
    clean = clean.slice('resources/view/'.length);
  }
  clean = clean.replace(/\/+/g, '/').replace(/\/+$/, '');
  const segments = clean.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..') || clean.includes('\0')) {
    throw new Error(`Invalid --view path "${rawView}": must be a safe relative path inside resources/views/ (e.g. tracernest/dashboard.html).`);
  }
  return segments.join('/');
}

export function registerMiddlewareInKernelPhp(content: string): string {
  if (content.includes('TracerNestMiddleware')) {
    return content;
  }

  const pattern = /^([ \t]*)(protected\s+\$middleware\s*=\s*\[)([^\]]*?)([ \t]*\];)/m;
  const match = pattern.exec(content);
  if (!match) {
    return content;
  }

  const baseIndent = match[1];
  const prefix = match[2];
  const inner = match[3];
  const closing = match[4];
  const itemIndent = `${baseIndent}    `;

  let lastCodeIdx = -1;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    const next = inner[i + 1] || '';
    if (ch === '/' && next === '/') {
      const nl = inner.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (ch === '#') {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const endComment = inner.indexOf('*/', i + 2);
      if (endComment === -1) break;
      i = endComment + 2;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastCodeIdx = i;
    }
    i++;
  }

  let body = inner;
  if (lastCodeIdx !== -1 && body[lastCodeIdx] !== ',') {
    body = body.slice(0, lastCodeIdx + 1) + ',' + body.slice(lastCodeIdx + 1);
  }

  body = body.replace(/[ \t]+$/, '');
  if (body.length > 0 && !body.endsWith('\n')) {
    body += '\n';
  } else if (body.length === 0) {
    body = '\n';
  }

  const replacement = `${baseIndent}${prefix}${body}${itemIndent}\\App\\Http\\Middleware\\TracerNestMiddleware::class,\n${baseIndent}${closing.trimStart()}`;
  return content.slice(0, match.index) + replacement + content.slice(match.index + match[0].length);
}

export function unregisterMiddlewareInKernelPhp(content: string): string {
  if (!content.includes('TracerNestMiddleware')) {
    return content;
  }
  return content.replace(/^[ \t]*[^\r\n]*TracerNestMiddleware::class[^\r\n]*(?:\r?\n)?/gm, '');
}

export function runLaravelUninstall(cliArgs: string[] = process.argv.slice(2)): void {
  let targetDir = process.cwd();
  let customViewArg: string | undefined;

  for (let i = 0; i < cliArgs.length; i++) {
    if (cliArgs[i] === '--path' || cliArgs[i] === '-p') {
      targetDir = resolve(cliArgs[i + 1] || targetDir);
    } else if (cliArgs[i].startsWith('--path=')) {
      targetDir = resolve(cliArgs[i].slice(7));
    } else if (cliArgs[i] === '--view' || cliArgs[i] === '-V') {
      customViewArg = cliArgs[i + 1];
    } else if (cliArgs[i].startsWith('--view=')) {
      customViewArg = cliArgs[i].slice(7);
    }
  }

  let configuredView = normalizeDashboardViewPath(customViewArg);
  const configPath = join(targetDir, 'config', 'tracernest.php');
  if (!customViewArg && existsSync(configPath)) {
    try {
      const cfgContent = readFileSync(configPath, 'utf8');
      const m = cfgContent.match(/'dashboard_view'\s*=>\s*env\(\s*'TRACERNEST_DASHBOARD_VIEW'\s*,\s*'([^']+)'/);
      if (m && m[1]) {
        configuredView = normalizeDashboardViewPath(m[1]);
      }
    } catch { }
  }

  const removeIfExists = (relPath: string): string => {
    const full = join(targetDir, relPath);
    if (!existsSync(full)) return `not present (${relPath})`;
    try {
      unlinkSync(full);
      return `removed (${relPath})`;
    } catch (e: any) {
      return `failed (${e.message})`;
    }
  };

  console.log('\nRemoving scaffolded TracerNest Laravel integration files:');
  console.log(`  • Config File        : ${removeIfExists('config/tracernest.php')}`);
  console.log(`  • Controller File    : ${removeIfExists('app/Http/Controllers/TracerNestController.php')}`);
  console.log(`  • Dashboard View     : ${removeIfExists(`resources/views/${configuredView}`)}`);
  if (configuredView !== 'tracernest/dashboard.html') {
    removeIfExists('resources/views/tracernest/dashboard.html');
  }
  const defaultDashDir = join(targetDir, 'resources', 'views', 'tracernest');
  if (existsSync(defaultDashDir)) {
    try {
      if (readdirSync(defaultDashDir).length === 0) {
        rmdirSync(defaultDashDir);
      }
    } catch { }
  }
  console.log(`  • Middleware File    : ${removeIfExists('app/Http/Middleware/TracerNestMiddleware.php')}`);
  console.log(`  • Monolog Handler    : ${removeIfExists('app/Logging/TracerNestMonologHandler.php')}`);
  console.log(`  • Telemetry Helper   : ${removeIfExists('routes/TracerNestTelemetry.php')}`);
  console.log(`  • Routes File        : ${removeIfExists('routes/tracernest.php')}`);

  for (const relKernel of ['app/Http/Kernel.php', 'bootstrap/app.php']) {
    const full = join(targetDir, relKernel);
    if (existsSync(full)) {
      try {
        const content = readFileSync(full, 'utf8');
        const cleaned = unregisterMiddlewareInKernelPhp(content);
        if (cleaned !== content) {
          writeFileSync(full, cleaned, 'utf8');
          console.log(`  • Kernel Cleanup     : cleaned ${relKernel}`);
        }
      } catch { }
    }
  }

  const webRoutesFile = join(targetDir, 'routes', 'web.php');
  if (existsSync(webRoutesFile)) {
    try {
      const content = readFileSync(webRoutesFile, 'utf8');
      let cleaned = content.replace(
        /\r?\n?\/\/ TracerNest Operations Dashboard & Telemetry Routes\r?\nif \(class_exists\(\\App\\Http\\Controllers\\TracerNestController::class\)\) \{[\s\S]*?\r?\n\s*\}\r?\n\}/,
        ''
      );
      if (cleaned === content) {
        cleaned = content.replace(
          /\r?\n?\/\/ TracerNest Operations Dashboard & Telemetry Routes\r?\nif \(file_exists\(base_path\('routes\/tracernest\.php'\)\)\) \{[\s\S]*?\r?\n\}/,
          ''
        );
      }
      if (cleaned !== content) {
        writeFileSync(webRoutesFile, cleaned.trimEnd() + '\n', 'utf8');
        console.log('  • Web Routes Cleanup : cleaned routes/web.php');
      }
    } catch { }
  }

  console.log('\n✓ TracerNest Laravel files and registrations cleanly removed.\n');
}

export function runLaravelInstaller(cliArgs: string[] = process.argv.slice(2)): void {
  if (cliArgs.includes('--uninstall') || cliArgs.includes('--remove')) {
    runLaravelUninstall(cliArgs);
    return;
  }
  const force = cliArgs.includes('--force') || cliArgs.includes('-f');
  let targetDir = process.cwd();
  let customViewArg: string | undefined;

  for (let i = 0; i < cliArgs.length; i++) {
    if (cliArgs[i] === '--path' || cliArgs[i] === '-p') {
      targetDir = resolve(cliArgs[i + 1] || targetDir);
    } else if (cliArgs[i].startsWith('--path=')) {
      targetDir = resolve(cliArgs[i].slice(7));
    } else if (cliArgs[i] === '--view' || cliArgs[i] === '-V') {
      customViewArg = cliArgs[i + 1];
    } else if (cliArgs[i].startsWith('--view=')) {
      customViewArg = cliArgs[i].slice(7);
    }
  }

  const dashboardViewRel = normalizeDashboardViewPath(customViewArg);
  const dashboardViewTarget = `resources/views/${dashboardViewRel}`;

  console.log('\x1b[36m╔═══════════════════════════════════════════════════════════════════╗\x1b[0m');
  console.log('\x1b[36m║  TracerNest Telemetry & Flight Recorder Laravel 13 Installer     ║\x1b[0m');
  console.log('\x1b[36m╚═══════════════════════════════════════════════════════════════════╝\x1b[0m\n');

  // Verify Laravel root directory
  const isLaravel = existsSync(join(targetDir, 'artisan')) || existsSync(join(targetDir, 'bootstrap', 'app.php'));
  if (!isLaravel) {
    console.warn(`\x1b[33mWarning:\x1b[0m Directory '${targetDir}' does not appear to be a Laravel root folder (artisan not found).`);
  }

  // Locate integrations/laravel folder
  const possibleSourceDirs = [
    resolve(__dirname, '..', '..', 'integrations', 'laravel'),
    resolve(__dirname, '..', 'integrations', 'laravel'),
    resolve(targetDir, 'node_modules', 'tracernest-logger', 'integrations', 'laravel'),
    resolve(__dirname, 'integrations', 'laravel')
  ];

  let sourceDir = '';
  for (const dir of possibleSourceDirs) {
    if (existsSync(join(dir, 'TracerNestMiddleware.php'))) {
      sourceDir = dir;
      break;
    }
  }

  if (!sourceDir) {
    console.error('\x1b[31mError:\x1b[0m Could not locate TracerNest Laravel integration assets.');
    process.exit(1);
  }

  function copyFile(relSource: string, relTarget: string, label: string): string {
    const src = join(sourceDir, relSource);
    const dst = join(targetDir, relTarget);

    if (!existsSync(src)) {
      return `\x1b[33mskipped (missing source: ${relSource})\x1b[0m`;
    }

    if (existsSync(dst) && !force) {
      return `\x1b[90malready exists (${relTarget})\x1b[0m`;
    }

    const parent = dirname(dst);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true });
    }

    try {
      copyFileSync(src, dst);
      return `\x1b[32mcreated (${relTarget})\x1b[0m`;
    } catch (e: any) {
      return `\x1b[31mfailed (${e.message})\x1b[0m`;
    }
  }

  console.log('Scaffolding TracerNest components:');
  const configRes = copyFile('tracernest.php', 'config/tracernest.php', 'config');
  const ctrlRes = copyFile('TracerNestController.php', 'app/Http/Controllers/TracerNestController.php', 'controller');
  const dashRes = copyFile('dashboard.html', dashboardViewTarget, 'dashboard');
  const midRes = copyFile('TracerNestMiddleware.php', 'app/Http/Middleware/TracerNestMiddleware.php', 'middleware');
  const monoRes = copyFile('TracerNestMonologHandler.php', 'app/Logging/TracerNestMonologHandler.php', 'monolog');
  const teleRes = copyFile('TracerNestTelemetry.php', 'routes/TracerNestTelemetry.php', 'telemetry');
  const routesRes = copyFile('routes.php', 'routes/tracernest.php', 'routes');

  if (customViewArg !== undefined) {
    const cfgPath = join(targetDir, 'config', 'tracernest.php');
    if (existsSync(cfgPath)) {
      try {
        const cfg = readFileSync(cfgPath, 'utf8');
        const escapedView = dashboardViewRel.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const updatedCfg = cfg.replace(
          /('dashboard_view'\s*=>\s*env\(\s*'TRACERNEST_DASHBOARD_VIEW'\s*,\s*')[^']*('\s*\))/,
          `$1${escapedView}$2`
        );
        if (updatedCfg !== cfg) {
          writeFileSync(cfgPath, updatedCfg, 'utf8');
        }
      } catch { }
    }
  }

  console.log(`  • Config File        : ${configRes}`);
  console.log(`  • Controller File    : ${ctrlRes}`);
  console.log(`  • Dashboard View     : ${dashRes}`);
  console.log(`  • Middleware File    : ${midRes}`);
  console.log(`  • Monolog Handler    : ${monoRes}`);
  console.log(`  • Telemetry Helper   : ${teleRes}`);
  console.log(`  • Routes File        : ${routesRes}`);

  // Register in Kernel: app/Http/Kernel.php or bootstrap/app.php
  let kernelRes = '\x1b[90mnot required (runtime dynamic push)\x1b[0m';

  // 1. Check Laravel 9/10 app/Http/Kernel.php
  const kernelFile = join(targetDir, 'app', 'Http', 'Kernel.php');
  if (existsSync(kernelFile)) {
    try {
      const content = readFileSync(kernelFile, 'utf8');
      if (!content.includes('TracerNestMiddleware')) {
        const updated = registerMiddlewareInKernelPhp(content);
        if (updated !== content) {
          writeFileSync(kernelFile, updated, 'utf8');
          kernelRes = '\x1b[32mdefined in app/Http/Kernel.php\x1b[0m';
        }
      } else {
        kernelRes = '\x1b[90malready present in app/Http/Kernel.php\x1b[0m';
      }
    } catch { }
  }

  // 2. Check Laravel 11/12/13 bootstrap/app.php
  const bootstrapFile = join(targetDir, 'bootstrap', 'app.php');
  if (existsSync(bootstrapFile)) {
    try {
      const content = readFileSync(bootstrapFile, 'utf8');
      if (!content.includes('TracerNestMiddleware')) {
        if (/->withMiddleware\s*\(\s*function\s*\(\s*Middleware\s*\$middleware\s*\)\s*\{/.test(content)) {
          const updated = content.replace(
            /(->withMiddleware\s*\(\s*function\s*\(\s*Middleware\s*\$middleware\s*\)\s*\{)/,
            `$1\n        $middleware->append(\\App\\Http\\Middleware\\TracerNestMiddleware::class);`
          );
          writeFileSync(bootstrapFile, updated, 'utf8');
          kernelRes = '\x1b[32mdefined in bootstrap/app.php\x1b[0m';
        } else if (/->withMiddleware\s*\(\s*function\s*\(\s*\$middleware\s*\)\s*\{/.test(content)) {
          const updated = content.replace(
            /(->withMiddleware\s*\(\s*function\s*\(\s*\$middleware\s*\)\s*\{)/,
            `$1\n        $middleware->append(\\App\\Http\\Middleware\\TracerNestMiddleware::class);`
          );
          writeFileSync(bootstrapFile, updated, 'utf8');
          kernelRes = '\x1b[32mdefined in bootstrap/app.php\x1b[0m';
        }
      } else {
        kernelRes = '\x1b[90malready present in bootstrap/app.php\x1b[0m';
      }
    } catch { }
  }

  console.log(`  • Kernel Registration: ${kernelRes}`);

  // 3. Register routes in routes/web.php
  const webRoutesFile = join(targetDir, 'routes', 'web.php');
  if (existsSync(webRoutesFile)) {
    try {
      const content = readFileSync(webRoutesFile, 'utf8');
      if (!content.includes('routes/tracernest.php') && !content.includes('tracernest-logger/integrations/laravel/routes.php')) {
        const snippet = `\n// TracerNest Operations Dashboard & Telemetry Routes\nif (class_exists(\\App\\Http\\Controllers\\TracerNestController::class)) {\n    if (file_exists(base_path('routes/tracernest.php'))) {\n        require base_path('routes/tracernest.php');\n    } elseif (file_exists(base_path('node_modules/tracernest-logger/integrations/laravel/routes.php'))) {\n        require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');\n    }\n}\n`;
        writeFileSync(webRoutesFile, content + snippet, 'utf8');
        console.log(`  • Web Routes File    : \x1b[32mmounted in routes/web.php\x1b[0m`);
      } else {
        console.log(`  • Web Routes File    : \x1b[90malready mounted in routes/web.php\x1b[0m`);
      }
    } catch { }
  }

  console.log('\n\x1b[32m✓ TracerNest integration successfully installed!\x1b[0m');
  console.log('  Usage Telemetry (optional, disabled by default): set \x1b[36mTRACERNEST_TELEMETRY=true\x1b[0m to opt in or \x1b[36mfalse\x1b[0m to opt out silently in \x1b[33m.env\x1b[0m.');
  console.log('  Start your Laravel server (\x1b[36mphp artisan serve\x1b[0m) and open:');
  console.log('  \x1b[33mlocalhost:8000/tracernest\x1b[0m\n');
}

if (require.main === module) {
  const invokedBin = basename(process.argv[1] || '');
  if (invokedBin.includes('uninstall') || process.argv.slice(2).includes('--uninstall') || process.argv.slice(2).includes('--remove')) {
    runLaravelUninstall();
  } else {
    runLaravelInstaller();
  }
}
