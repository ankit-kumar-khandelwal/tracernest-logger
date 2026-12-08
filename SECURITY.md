# Security Policy

The TracerNest team and community take the security and integrity of `tracernest-logger` seriously. Because TracerNest runs inside production Node.js applications and handles telemetry, terminal streams, and operations data, our codebase is designed with defense-in-depth principles.

---

## Supported Versions

Only the latest active minor release receives patches for critical, high, and medium severity security vulnerabilities.

| Version | Supported          |
| :------ | :----------------- |
| `2.1.x` | :white_check_mark: |
| `2.0.x` | Limited (90-day critical security support) |
| `1.9.x` | Limited (90-day critical security support) |
| `< 1.9` | :x: (End of Life)  |

We strongly encourage all operators to upgrade to the latest patch release immediately when a security update is published.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

If you discover a potential security vulnerability in TracerNest Logger, report it through one of the following private channels:

1. **GitHub Private Security Advisory (Preferred):**  
   Navigate to the repository's [Security Advisories](https://github.com/ankit-kumar-khandelwal/tracernest-logger/security/advisories) tab and click **"Report a vulnerability"**. This creates an isolated, encrypted discussion channel with the maintainers.

2. **Direct Security Email:**  
   Send an encrypted or plain email to: **`security@tracernest.online`**  
   *(Backup maintainer contact: `ankit@tracernest.online`)*

### What to Include in Your Report

To help us triage and resolve the issue quickly, include:
- Description of the vulnerability and its potential impact.
- Affected versions and deployment conditions (e.g., direct-to-app, reverse proxy, standalone HTTP).
- Clear, step-by-step Proof of Concept (PoC) code or synthetic reproduction script.
- Any suggested remediation or defensive mitigation.

### Our Response Timeline

- **Initial Acknowledgment:** Within **24 to 48 hours**.
- **Assessment & Triage:** Within **3 business days**.
- **Fix & Patch Release:** Dependent on severity, typically within **7 business days**.
- **Public Disclosure:** Coordinated after a patched release is published to npm, allowing downstream users sufficient time to upgrade.

---

## Security Architecture & Design Principles

TracerNest Logger is engineered with strict operational constraints:

1. **Zero Runtime Dependencies:**  
   The production package has exactly `dependencies: {}`. By eliminating third-party transitive dependencies, TracerNest is immune to supply-chain attacks, malicious dependency takeovers, and prototype pollution vulnerabilities originating from nested packages.

2. **Isolated Cryptographic Keys:**  
   Master keys for AES-256-GCM encryption (`FastCrypto`, `hkdfSync`) are **never stored inside SQLite log/alert tables or SQL dump files**. Keys are supplied explicitly by the host application via configuration (`masterKey` / `secret`), CLI arguments, or isolated external `.master.key` files with restricted filesystem permissions.

3. **Stream Memory Bounding (SEC-09):**  
   All HTTP body parsing enforces strict size caps (1 MiB default). If an incoming request stream crosses the threshold, data event listeners are detached immediately, the stream is safely drained via `req.resume()`, memory accumulators are freed, and an HTTP `413 Payload Too Large` error is returned.

4. **Trusted Proxy Verification & Dual Throttling (SEC-10):**  
   Client IP extraction defaults strictly to the immediate TCP socket peer. Forwarding headers (`X-Forwarded-For`, `CF-Connecting-IP`, etc.) are only evaluated when the immediate socket connection is confirmed in an explicit `trustProxy` allowlist. Rate limiting enforces both peer IP throttling and account-level throttling with bounded memory eviction (FIFO/LRU).

5. **Automatic PII & Secret Redaction & ReDoS-Safe Matching:**  
   Terminal outputs, HTTP headers/URLs, W3C baggage, and JSON payloads are scanned via [`Sanitizer`](src/security/sanitizer.ts) and [`HttpLogger`](src/middleware/http-logger.ts) to mask API keys, bearer tokens, JWTs, credit card numbers (`13–19` digits), query secrets, and passwords before buffering or storage. Search/filter regexes compile into a linear-time Thompson NFA ([`SafeRegex`](src/security/safe-regex.ts), `MAX_NFA_STATES = 1024`) without invoking `new RegExp(userInput)`.

6. **Timing Attack Protection:**  
   Authentication hashes and stateless session tokens are verified using `crypto.timingSafeEqual` to eliminate timing side-channel attacks.

7. **Supply Chain Security & Socket.dev Verification:**  
   TracerNest Logger is designed to pass strict supply-chain and capability security audits (e.g., [Socket.dev](https://socket.dev/npm/package/tracernest-logger)):
   - **Zero Transitive Dependencies:** `dependencies: {}` ensures zero attack vectors from nested supply-chain packages.
   - **Zero Eval / Dynamic Code Execution:** Zero instances of `eval()`, `new Function()`, or dynamic code evaluation in production code.
   - **Zero Application Log Egress / Opt-In Usage Telemetry Only:** Application logs, HTTP payloads, credentials, and PII never leave your host infrastructure. Optional package adoption telemetry (`src/telemetry/telemetry-client.ts`) is **disabled by default** (`undefined` treats as `false`) and transmits only an anonymous CSPRNG UUID and version/runtime/adapter metadata when `telemetry: true` is explicitly configured (see [`docs/telemetry.md`](docs/telemetry.md) & [`docs/privacy-policy.md`](docs/privacy-policy.md)).
   - **Authorized Maintainers & Cryptographic Provenance (`Unstable ownership` Disclosure):**
     From `v2.0.1` onward, package publishing permissions have been explicitly granted to an authenticated, authorized project maintainer alongside mandatory 2FA on npm and GitHub Actions OIDC provenance attestations (`npm publish --provenance --access public` via `.github/workflows/publish.yml`). Downstream consumers can cryptographically verify every release tarball via `npm audit signatures`.
   - **Declared Architectural Capabilities (Full Socket.dev Module Analysis):**
     - `networkAccess` (`node:http`, `node:tls`, `fetch`):
       - **Local Interception & Dashboard Router (`src/core/logvault.ts`, `src/middleware/http-logger.ts`, `src/middleware/handler.ts`, `src/bin/server.ts`):** Uses `node:http` strictly to passively observe application HTTP traffic and serve the embedded dashboard / REST & SSE endpoints.
       - **Native PostgreSQL / TimescaleDB Client (`src/security/pg-client.ts`):** Uses `node:tls` exclusively to connect to the host-configured PostgreSQL endpoint with SSL/TLS verification.
       - **Alert Dispatcher (`src/alerts/alert-dispatcher.ts`):** Dispatches email/Teams alerts **only when explicitly configured by the host administrator**. SMTP uses implicit `node:tls` (`rejectUnauthorized: true`, CRLF guards, zero `node:net`); Teams webhooks enforce `https:`, allowlisted Microsoft/Office domains, and SSRF IP/IMDS guards.
     - `filesystemAccess` (`node:fs`, `node:sqlite`):
       - **Encrypted SQLite Persistence (`src/security/sql-store.ts`):** Persists local SQLite WAL databases, `.sql` schema/backup exports, and restricted `0600` `.master.key` files inside the configured `dataDir` (cleaning obsolete SQLite files only upon verified MySQL/PostgreSQL migration).
       - **CLI Scaffolding (`src/bin/install-laravel.ts`, `src/bin/server.ts`):** Copies Laravel PHP bridge templates and reads optional user `--config` files during CLI invocation.
     - `urlStrings`: Zero external CDN links and zero `schema.org` schema URLs (Teams alerts use standard Adaptive Card JSON without `@context` URLs). Only W3C SVG `xmlns` (`http://www.w3.org/2000/svg`) remains in standalone SVG assets and base64 vector icons where required by browser SVG specs.
     - `envVars`: TracerNest maintains a strict zero-env-access architecture internally. Configuration values (such as master encryption key, port, and credentials) are injected explicitly by host application code into constructor options (e.g. `masterKey: process.env.TRACERNEST_MASTER_KEY`) or via CLI arguments (`--key`, `--port`).

### Socket.dev Integration for Downstream Projects

If your organization enforces security gating using `socket.yml`, declare TracerNest's expected observability capabilities:

```yaml
# socket.yml
project:
  ignore:
    - package: "tracernest-logger"
      issue: "networkAccess"
      reason: "Self-hosted HTTP observability dashboard requiring local HTTP interception and dashboard routing."
```

---

## Continuous Fuzzing (ClusterFuzzLite, OSS-Fuzz & Jazzer.js)

TracerNest Logger includes coverage-guided fuzz harnesses under [`fuzz/`](fuzz/) targeting ReDoS/regex compilation, ANSI/HTML/SVG sanitization, W3C Trace Context parsing, real client-IP extraction, timing-safe/AEAD error handling, and prototype-pollution resilience:

- **ClusterFuzzLite Integration (Active):** [`.clusterfuzzlite/`](.clusterfuzzlite/) (`project.yaml`, digest-pinned `Dockerfile`, `build.sh`) paired with [`.github/workflows/cflite.yml`](.github/workflows/cflite.yml) runs continuous ClusterFuzzLite (`code-change` on PRs, `batch` weekly, SARIF export to Code Scanning) directly inside repository CI without requiring upstream OSS-Fuzz onboarding yet.
- **Native Jazzer.js CI & Regression:** [`.github/workflows/oss-fuzz.yml`](.github/workflows/oss-fuzz.yml) runs deterministic seed/mutation regression tests (`dist/tests/fuzz.test.js`) plus locked `@jazzer.js/core` (`fuzz/package-lock.json`) fuzzing on Node 22 while preserving zero runtime dependencies (`dependencies: {}`).
- **OSS-Fuzz Template (Future Upstream Onboarding):** [`oss-fuzz/`](oss-fuzz/) provides the matching upstream `google/oss-fuzz` project definition for future maturity onboarding. See [`oss-fuzz/README.md`](oss-fuzz/README.md).

---

## Supply Chain Verification, SBOM, VEX & Threat Model

- **Software Bill of Materials (SBOM):** [`sbom.spdx.json`](sbom.spdx.json) (`SPDX-2.3`, describing zero-dependency `pkg:npm/tracernest-logger@2.1.3`).
- **Vulnerability Exploitability eXchange (VEX):** [`vex.json`](vex.json) (`OpenVEX v0.2.0` statement ledger for active releases).
- **Threat Model & Detailed Security Architecture:** [`THREAT_MODEL.md`](THREAT_MODEL.md) (STRIDE analysis mapped to source modules) and [`docs/security.md`](docs/security.md) (OSPS credential, release integrity, EOL, SBOM, and SCA policies).
- **CI/CD Security Gates:** OpenSSF Scorecard ([`.github/workflows/scorecard.yml`](.github/workflows/scorecard.yml)), DCO v1.1 enforcement ([`.github/workflows/dco.yml`](.github/workflows/dco.yml)), and PR integration/supply-chain checks ([`.github/workflows/pr-integeration.yml`](.github/workflows/pr-integeration.yml)).

---

## Security Advisories & CVEs

Historical security reviews, audit reports, and vulnerability remediation disclosures are documented in the [`artifacts/security-review.md`](artifacts/security-review.md) ledger.

