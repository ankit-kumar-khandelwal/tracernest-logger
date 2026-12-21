# Laravel 13 Telemetry & Observability Integration
# Laravel 13 Telemetry & Observability Integration

TracerNest provides native, first-class telemetry observability and real-time flight recording for **Laravel 13** (as well as Laravel 12 and 11).

> [!IMPORTANT]
> **NO EXTRA PORTS REQUIRED**: TracerNest mounts directly inside your existing Laravel application on the **exact same port** (e.g. `http://localhost:8000/tracernest` or `https://myapp.com/tracernest`). **No extra ports, second servers, background daemons, or cloud subscriptions are required.**

---

## 🏛️ Architecture & Topology (Zero Port Overhead)

In Laravel 13, TracerNest integrates directly into Laravel's HTTP pipeline and shared database connection. Incoming API traffic is intercepted by `TracerNestMiddleware`, while dashboard requests to `/tracernest` are served directly by `TracerNestController` on the exact same HTTP port:

```text
+-----------------------------------------------------------------------------------+
|                        Client Browser / Mobile App / API                          |
+-----------------------------------------------------------------------------------+
                                         │
                                         ▼ [Single Application Port: e.g. 8000 / 443]
+───────────────────────────────────────────────────────────────────────────────────+
| Laravel 13 Application Runtime (PHP 8.2+ / Octane / FrankenPHP / Nginx)           |
|                                                                                   |
|  ┌─────────────────────────────────────────────────────────────────────────────┐  |
|  │ Laravel Router                                                              │  |
|  └───────┬─────────────────────────────────────────────────────────────┬───────┘  |
|          │                                                             │          |
|          ▼ [Standard API & Web Routes]                                 ▼ [/tracernest/*]
|  ┌────────────────────────────────────────┐       ┌────────────────────────────┐  |
|  │ TracerNestMiddleware                   │       │ TracerNestController       │  |
|  │ • Intercepts Method, URL, Status       │       │ • Serves Embedded SPA UI   │  |
|  │ • Captures Duration (0.01ms precision) │       │ • Streams Real-time SSE    │  |
|  │ • Redacts Passwords, Tokens & Cards    │       │ • Executes Filter Queries  │  |
|  │ • Respects Body Size & Excluded Routes │       │ • Authenticates Operators  │  |
|  └───────────────────┬────────────────────┘       └────────────┬───────────────┘  |
|                      │                                         │                  |
|                      ▼                                         ▼                  |
|  ┌─────────────────────────────────────────────────────────────────────────────┐  |
|  │ Shared Database Connection (Laravel DB::connection())                       │  |
|  │ Table: tracenest_logs (Zero Network Overhead / 0ms Direct Insert)           │  |
|  └─────────────────────────────────────────────────────────────────────────────┘  |
+───────────────────────────────────────────────────────────────────────────────────+
```

---

## ⚡ Quick Start: 3 Simple Steps

### Step 1: Install TracerNest in Your Laravel Project

Choose either Composer or npm:

```bash
# Method A: Via Composer (Laravel Package Auto-Discovery)
composer require tracernest/tracernest-logger

# Method B: Via npm
npm install tracernest-logger
```

---

### Step 2: Automated Scaffolding & Kernel Registration
TracerNest **automatically creates** all required files on runtime and defines the middleware in your Kernel:
- **`config/tracernest.php`** — Created automatically on runtime if missing.
- **`app/Http/Controllers/TracerNestController.php`** — Created automatically on runtime if missing.
- **`app/Http/Middleware/TracerNestMiddleware.php`** — Created automatically on runtime if missing.
- **`app/Logging/TracerNestMonologHandler.php`** — Created automatically on runtime if missing.
- **Kernel Definition** — Automatically registers `TracerNestMiddleware` in `bootstrap/app.php` (Laravel 11/12/13) or `app/Http/Kernel.php` (Laravel 9/10), and binds in-memory dynamically.

You can also run the automated CLI installer at any time:
```bash
# Via npm CLI installer (defaults dashboard view to resources/views/tracernest/dashboard.html):
npx tracernest-install-laravel
# Or customize the view folder/filename under resources/views/:
npx tracernest-install-laravel --view=your_folder_name/file_name

# Via Composer / Artisan:
php artisan tracernest:install
php artisan tracernest:install --view=your_folder_name/file_name
```

---

### Step 3: Register in Laravel 13

#### A. Mount Dashboard Routes
If installed via Composer, routes are loaded automatically by `TracerNestServiceProvider`. If installed via npm, mount in `routes/web.php`:

```php
use Illuminate\Support\Facades\Route;

// Mount TracerNest Dashboard directly on your existing Laravel port (works with or without node_modules)
if (file_exists(base_path('routes/tracernest.php'))) {
    require base_path('routes/tracernest.php');
} elseif (file_exists(base_path('node_modules/tracernest-logger/integrations/laravel/routes.php'))) {
    require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');
}
```

#### B. Middleware Registration in `bootstrap/app.php`
*(Handled automatically by the installer and ServiceProvider, but can be manually verified):*

```php
// bootstrap/app.php
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware) {
        // Automatically capture incoming HTTP requests, response payloads & durations
        $middleware->append(\App\Http\Middleware\TracerNestMiddleware::class);
    })
    ->withExceptions(function (Exceptions $exceptions) {
        //
    })->create();
```

---

### Step 4: Open Your Dashboard

Start your Laravel server as usual:

```bash
php artisan serve
```
*(Or access via Laravel Herd, Docker, FrankenPHP, Laravel Octane, or Nginx).*

Navigate to:
```text
http://localhost:8000/tracernest
```

🎉 **That's it!**
* **Zero new ports opened.**
* **Zero extra background daemons.**
* The first time you visit `/tracernest`, enter an initial administrator username and password to create the master operator account.
* Every HTTP request, error, and response body will stream live in real time.

---

## ⚙️ Configuration & Options Reference

TracerNest provides comprehensive configuration options that can be set either via **Environment Variables (`.env`)** or by customizing **`config/tracernest.php`**.

### Environment Variables (`.env`)

Add any of the following variables to your `.env` file to customize TracerNest behavior:

```ini
# ==============================================================================
# TracerNest Telemetry Configuration for Laravel 13
# ==============================================================================

# Master switch: set to false to completely disable telemetry (e.g. in testing)
TRACERNEST_ENABLED=true

# Privacy-first anonymous usage telemetry (set true to opt in, false to opt out)
TRACERNEST_TELEMETRY=false

# Storage Mode: 'database' (direct MySQL/SQLite, recommended) or 'http' (remote ingest)
TRACERNEST_MODE=database

# Custom database connection name from config/database.php (null uses default connection)
TRACERNEST_DB_CONNECTION=mysql

# Database table name prefix (default: 'tracenest_')
TRACERNEST_TABLE_PREFIX=tracenest_

# URL path where the dashboard is mounted (default: '/tracernest')
TRACERNEST_PATH=/tracernest

# Master signing & encryption key (defaults to your Laravel APP_KEY)
TRACERNEST_KEY=base64:your-laravel-app-key-here

# Log retention TTL in days (logs older than this are automatically purged, 0 = unlimited)
TRACERNEST_RETENTION_DAYS=30

# Default production-safe log retention capacity cap (default: 5000 logs)
TRACERNEST_BUFFER_SIZE=5000
TRACERNEST_MAX_LOGS=5000

# Maximum request & response body size captured in bytes (default: 65536 = 64KB)
TRACERNEST_BODY_LIMIT=65536

# Remote ingestion endpoint (only used when TRACERNEST_MODE=http)
TRACERNEST_ENDPOINT=http://127.0.0.1:8001/tracernest
```

---

### Detailed Options Catalog (`config/tracernest.php`)

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `bool` | `true` | Master toggle to enable or disable telemetry capture globally. |
| `telemetry` | `bool\|null` | `null` | Privacy-first usage telemetry opt-in (`true`) or opt-out (`false`). When `null` (unset), disabled with a one-time notice. See [Telemetry Guide](telemetry.md). |
| `telemetry_endpoint` | `string` | Official collector URL | Optional override URL for the usage telemetry collector. |
| `mode` | `string` | `'database'` | Telemetry write mode: `'database'` (zero-overhead direct insert) or `'http'` (remote server ingest). |
| `connection` | `string\|null` | `null` | Name of the database connection from `config/database.php` (e.g. `'mysql'`, `'sqlite'`). `null` uses default DB. |
| `table_prefix` | `string` | `'tracenest_'` | Prefix for generated database tables (`tracenest_logs`, `tracenest_users`). |
| `path` | `string` | `'/tracernest'` | URI prefix for the web dashboard on your Laravel server. Automatically synchronized with `endpoint` path if customized. |
| `key` | `string` | `env('APP_KEY')` | Secret key used for HMAC session tokens and AES-256-GCM payload encryption. |
| `endpoint` | `string` | `'http://127.0.0.1:8001/tracernest'` | Target URL when operating in remote `'http'` mode. Routing prefix is automatically resolved to guarantee ingest requests never 404. |
| `expose_root_api` | `bool` | `true` | Registers root `/api/logs/ingest` and `/api/ingest` aliases in addition to the prefixed routes, preventing 404s when microservices omit the route prefix. |
| `exclude_routes` | `array` | `['/up', '/healthz', ...]` | Array of route paths or wildcard patterns (`'/livewire/*'`) excluded from telemetry capture. |
| `sanitize_fields`| `array` | `['password', 'token', ...]` | Array of JSON and query parameter keys masked with `••••••••••••` before saving. |
| `body_size_limit`   | `int` | `65536` (64 KB) | Byte limit for request and response body storage to protect database and RAM overhead. |
| `buffer_size`       | `int` | `5000`           | Production-safe buffer capacity reference (matches `TRACERNEST_BUFFER_SIZE`). |
| `max_persisted_logs`| `int` | `5000`           | Production-safe default cap on persisted logs when custom capacity is not set (`TRACERNEST_MAX_LOGS`). |
| `retention_days` | `int` | `30` | Number of days to retain logs before automated expiration (`expires_at`). |

---

### Customizing Excluded Routes & Sensitive Data Redaction

In `config/tracernest.php`, you can customize route exclusions and parameters to redact:

```php
// config/tracernest.php

return [
    // ...
    
    // Exclude health probes, internal routes, and high-frequency polling from telemetry:
    'exclude_routes' => [
        '/up',                      // Laravel 11/12/13 health endpoint
        '/healthz',                 // Kubernetes liveness probe
        '/livewire/update',         // Livewire AJAX updates
        '/sanctum/csrf-cookie',     // CSRF initialization
        '/horizon/*',               // Laravel Horizon dashboard
        '/telescope/*',             // Laravel Telescope
    ],

    // Automatically mask sensitive keys in request payloads & query strings:
    'sanitize_fields' => [
        'password',
        'password_confirmation',
        'current_password',
        'secret',
        'token',
        'api_key',
        'access_token',
        'refresh_token',
        'authorization',
        'credit_card',
        'card_number',
        'cvv',
        'cvc',
        'ssn',
    ],
];
```

---

## 🗺️ Complete Laravel 13 Route Catalog

### 🔄 Dynamic Route Prefix Resolution & 404 Prevention
TracerNest automatically harmonizes route prefixes between your Laravel application, the frontend SPA dashboard, and external HTTP ingest clients:
1. **Endpoint & Path Synchronization**: If you configure `TRACERNEST_ENDPOINT` (e.g. `http://localhost:8000/telemetry`), `routes.php` automatically extracts the `/telemetry` path prefix so you don't have to duplicate configuration in both places.
2. **SPA Prefix Injection (`window.__TRACERNEST_BASE_PATH__`)**: `TracerNestController` injects the exact runtime base path into the dashboard HTML, ensuring all AJAX fetches (logs, health, auth, alerts) query the correct prefix without 404 errors.
3. **Trailing Slash Resilience**: Both `Route::get('')` and `Route::get('/')` are registered under the prefix, allowing `/tracernest` and `/tracernest/` to resolve seamlessly without redirects or 404s.
4. **Root Ingestion Alias**: `POST /api/logs/ingest` and `POST /api/ingest` are registered at both the prefixed path (`/tracernest/api/logs/ingest`) and root path (`/api/logs/ingest`), ensuring third-party microservices or log forwarders never receive 404s if they omit the route prefix.

TracerNest registers the full operations and telemetry routing suite directly inside your Laravel application under your configured `TRACERNEST_PATH` (default: `/tracernest`):

| HTTP Method | URI Pattern | Action / Purpose | Access / Auth |
| :--- | :--- | :--- | :--- |
| **`GET`** | `/tracernest` | Serves Single-Page Application (SPA) dashboard UI (both with and without trailing slash) | Public |
| **`GET`** | `/tracernest/login` | Direct login view | Public |
| **`GET`** | `/tracernest/setup` | Direct first-time root administrator setup view | Public |
| **`GET`** | `/tracernest/decryption` | Direct decryption utility view | Public |
| **`GET`** | `/tracernest/logs` | Direct logs flight recorder view | Authenticated |
| **`GET`** | `/tracernest/settings` | Direct system settings & retention view | Authenticated |
| **`GET`** | `/tracernest/alerts` | Direct notifications & alerts view | Admin |
| **`GET`** | `/tracernest/audit` | Direct audit logs view | Admin |
| **`GET`** | `/tracernest/users` | Direct user management view | Admin |
| **`GET`** | `/tracernest/health` | System health, database driver, memory & CPU load | Public / Operator |
| **`GET`** | `/tracernest/api/health` | Diagnostic probe for orchestrators & monitoring | Public / Operator |
| **`GET`** | `/tracernest/api/metrics` | Real-time throughput, error counts & peak memory stats (2s micro-cached) | Operator / Admin |
| **`GET`** | `/tracernest/api/runtime/metrics` | Real-time PHP/V8 memory & runtime latency telemetry (2s micro-cached) | Operator / Admin |
| **`GET`** | `/tracernest/api/auth/status` | Detects first-time setup or active user state | Public |
| **`POST`** | `/tracernest/api/auth/setup` | Provisions initial root administrator account | First-time Only |
| **`POST`** | `/tracernest/api/auth/login` | Authenticates operator credentials & sets session cookie | Public |
| **`POST`** | `/tracernest/api/auth/reset` | Web reset protection (CLI-only security response) | Protected |
| **`GET`** | `/tracernest/api/auth/me` | Returns authenticated operator profile & permissions | Bearer / Cookie |
| **`POST`** | `/tracernest/api/auth/change-password` | Updates password & revokes previous session tokens | Authenticated |
| **`POST`** | `/tracernest/api/auth/logout` | Revokes session and clears authentication cookies | Authenticated |
| **`GET`** | `/tracernest/api/logs` | Query, filter & paginate logs with multi-field search | Authenticated |
| **`GET`** | `/tracernest/api/logs/stream` | Server-Sent Events (SSE) real-time log event stream | Ticket / Token |
| **`POST`** | `/tracernest/api/logs/stream/ticket` | Generates short-lived 15-second SSE event ticket | Authenticated |
| **`DELETE`**| `/tracernest/api/logs` | Clears/truncates telemetry log records | Operator / Admin |
| **`GET`** | `/tracernest/api/logs/export` | Exports logs in JSON, NDJSON, or CSV format | Authenticated |
| **`POST`** | `/tracernest/api/logs/decrypt` | On-demand AES-256-GCM request/response decryption | Authenticated |
| **`POST`** | `/tracernest/api/logs/decrypt-payload` | Alias for payload decryption | Authenticated |
| **`POST`** | `/tracernest/api/logs/ingest` | Remote log ingestion for external microservices | API Key / Token |
| **`POST`** | `/tracernest/api/ingest` | Ingest API alias | API Key / Token |
| **`GET`** | `/tracernest/api/ttl` | Lists data retention policies & total purged count | Authenticated |
| **`POST`** | `/tracernest/api/ttl/rules` | Creates automated retention rule (level, source, TTL)| Admin |
| **`DELETE`**| `/tracernest/api/ttl/rules/{id}` | Deletes automated data retention policy | Admin |
| **`POST`** | `/tracernest/api/ttl/purge` | Executes immediate retention sweep for expired records | Admin |
| **`GET`** | `/tracernest/api/users` | Lists operator user accounts & access roles | Admin |
| **`POST`** | `/tracernest/api/users` | Creates operator account with hashed credentials | Admin |
| **`DELETE`**| `/tracernest/api/users/{id}` | Deletes operator account (prevents self-deletion) | Admin |
| **`PUT/PATCH`**| `/tracernest/api/users/{id}` | Modifies user role & revokes active tokens | Admin |
| **`GET`** | `/tracernest/api/alerts` | Lists notification configurations (Email, Teams) | Admin |
| **`POST`** | `/tracernest/api/alerts` | Saves encrypted alert destination credentials | Admin |
| **`POST`** | `/tracernest/api/alerts/test` | Triggers synthetic test notification dispatch | Admin |
| **`GET`** | `/tracernest/api/audit` | Retrieves security audit logs of all operator actions | Admin |
| **`GET`** | `/tracernest/api/excluded-routes` | Lists static & dynamic route exclusion rules | Authenticated |
| **`POST`** | `/tracernest/api/excluded-routes` | Creates dynamic route exclusion rule | Admin |
| **`POST/PATCH`**| `/tracernest/api/excluded-routes/{id}/toggle` | Toggles route exclusion on or off in real time | Admin |
| **`DELETE`**| `/tracernest/api/excluded-routes/{id}` | Deletes route exclusion rule | Admin |

---

## 📝 Laravel Monolog 3 Logging Integration

To automatically stream standard Laravel logs (`Log::info()`, `Log::error()`, `Log::warning()`) and unhandled PHP exception stack traces directly into TracerNest:

### 1. Copy the Monolog Handler
```bash
mkdir -p app/Logging
cp node_modules/tracernest-logger/integrations/laravel/TracerNestMonologHandler.php app/Logging/
```

### 2. Register the Channel in `config/logging.php`
Add `tracernest` to your logging channels array and append it to your `stack` channel:

```php
// config/logging.php

'channels' => [
    'stack' => [
        'driver' => 'stack',
        'channels' => ['single', 'tracernest'],
        'ignore_exceptions' => false,
    ],

    'tracernest' => [
        'driver' => 'custom',
        'via' => \App\Logging\TracerNestMonologHandler::class,
        'level' => env('LOG_LEVEL', 'debug'),
    ],
    
    // ... other channels
],
```

Now, every log entry written via `Log::error('Order checkout failed', ['order_id' => 123])` is immediately recorded into TracerNest with its full context, channel name, and exception stack trace!

---

## 🚀 Production Deployment & Scaling

### Zero node_modules Architecture in Production
A frequent requirement in production PHP environments (Docker, Laravel Forge, AWS, Kubernetes, Apache, or Nginx) is eliminating Node.js or `node_modules` from the production deployment artifact.

> **Does TracerNest require `node_modules` on the production PHP server?**  
> **NO.** In production PHP deployments, **`node_modules` is NEVER required, NEVER accessed by web clients, and does NOT need to be deployed.**

#### How It Works:
1. **Self-Contained Standalone PHP Code**: When installed via `npx tracernest-install-laravel` or Composer, all required components are scaffolded directly into your application codebase:
   - `config/tracernest.php` &mdash; Application configuration
   - `app/Http/Controllers/TracerNestController.php` &mdash; Telemetry & Auth controller
   - `resources/views/tracernest/dashboard.html` &mdash; Single-file zero-dependency SPA dashboard view (customizable via `--view=your_folder_name/file_name` or `TRACERNEST_DASHBOARD_VIEW`)
   - `app/Http/Middleware/TracerNestMiddleware.php` &mdash; Non-blocking telemetry capture
   - `app/Logging/TracerNestMonologHandler.php` &mdash; Laravel Monolog 3 logger
   - `routes/tracernest.php` &mdash; Complete operations route definitions
2. **Web Server Security Boundary**: Standard Nginx and Apache configurations point the document root strictly to `public/` and intentionally block access to parent directories and `node_modules/`. TracerNest does **not** rely on Nginx serving static files from disk; it renders the dashboard directly via `TracerNestController@dashboard` through Laravel's standard index pipeline (`index.php?$query_string`).
3. **Automated Standalone Routes Mount**: In your `routes/web.php`, TracerNest mounts with native fallback:
   ```php
   // TracerNest Operations Dashboard & Telemetry Routes
   if (file_exists(base_path('routes/tracernest.php'))) {
       require base_path('routes/tracernest.php');
   } elseif (file_exists(base_path('node_modules/tracernest-logger/integrations/laravel/routes.php'))) {
       require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');
   }
   ```
   Because `routes/tracernest.php` exists directly inside your project's `routes/` directory, Laravel loads it natively without touching `node_modules`.

### Production Deployment Workflow (Forge / Vapor / Docker / CI/CD)

1. **Commit Scaffolded Files to Git**:
   ```bash
   git add config/tracernest.php app/Http/Controllers/TracerNestController.php \
           resources/views/tracernest/dashboard.html app/Http/Middleware/TracerNestMiddleware.php \
           app/Logging/TracerNestMonologHandler.php routes/tracernest.php routes/web.php
   git commit -m "feat(telemetry): add TracerNest standalone telemetry flight recorder"
   ```
2. **Docker Multi-Stage Build Best Practice**:
   In your `Dockerfile` or `.dockerignore`, completely exclude `node_modules`:
   ```dockerfile
   # .dockerignore
   node_modules/
   ```
   Your production PHP container only needs PHP 8.2+ with `pdo`, `openssl`, and `json` extensions.
3. **CI/CD Deployment Script (Laravel Forge / GitHub Actions / Deployer)**:
   ```bash
   cd /home/forge/app.example.com
   git pull origin main
   composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader
   php artisan config:cache
   php artisan route:cache
   php artisan view:cache
   sudo -S service php8.2-fpm reload
   ```

### Non-Blocking Middleware, SSE Rollover & Laravel Octane (`v2.1.12`)
TracerNest is engineered for sub-millisecond capture overhead and works seamlessly on `php artisan serve`, PHP-FPM, Nginx, and **Laravel Octane** (FrankenPHP / RoadRunner / Swoole):
* **Post-Response Persistence (`terminate()`)**: `TracerNestMiddleware` computes request timings in memory (`microtime(true)`) and persists telemetry in Laravel's `terminate()` lifecycle hook **after** the HTTP response has been flushed to the client.
* **Session-Lock-Free Dashboard APIs**: TracerNest routes strip `StartSession` and `ShareErrorsFromSession` so concurrent dashboard calls (`/api/metrics`, `/api/health`, `/api/runtime/metrics`, `/api/logs`) never serialize on PHP session file locks.
* **Non-Blocking SSE Rollover**: `streamLogs()` closes any active PHP session (`session_write_close()`), honors single-worker `php artisan serve` (`cli-server`) with instant cursor-based `event: reconnect` handshakes instead of holding a 60-second loop, and uses 2-second micro-cached analytics (`getCachedAnalytics`) with lightweight `message`-only parsing in `runtimeMetrics()` to prevent multi-second or >50s API stalls.
* **Upgrading & Clean Uninstallation**: Run `npx tracernest-install-laravel --force` (or `php artisan tracernest:install --force`) after updating `tracernest-logger` to refresh published `TracerNestController.php`, `routes/tracernest.php`, and `dashboard.html` files. To remove all scaffolded files and Kernel/route registrations before removing the package, run `npx tracernest-install-laravel --uninstall` or `php artisan tracernest:uninstall` (TracerNest never auto-creates files on application boot or package removal).

### MySQL Database Tuning
For high-traffic production workloads ($> 1,000$ requests/sec):
* TracerNest uses indexed columns (`timestamp`, `level`, `source`) and automatically applies schema optimizations.
* Enable `retention_days` (e.g. `14` or `30`) to keep the `tracenest_logs` table lean and fast.
* You can configure a dedicated read/write database connection via `TRACERNEST_DB_CONNECTION=telemetry_db` to isolate telemetry writes from application business data.

---

## 🔒 Security Best Practices for Laravel Operators

1. **Protect the `/tracernest` Route in Production:**
   You can wrap the routes in `routes/web.php` with an authentication or role-check middleware if desired:
   ```php
   Route::middleware(['web', 'auth', 'can:access-telemetry'])->group(function () {
       if (file_exists(base_path('routes/tracernest.php'))) {
           require base_path('routes/tracernest.php');
       } elseif (file_exists(base_path('node_modules/tracernest-logger/integrations/laravel/routes.php'))) {
           require base_path('node_modules/tracernest-logger/integrations/laravel/routes.php');
       }
   });
   ```
2. **Reverse Proxy & Load Balancers:**
   Ensure `TrustProxies` is properly enabled in Laravel (`bootstrap/app.php`) so `TracerNestMiddleware` extracts the true client IP via `X-Forwarded-For` or `CF-Connecting-IP`.
3. **Payload Redaction:**
   Always review `sanitize_fields` in `config/tracernest.php` whenever new payment or PII parameters are added to your application.
