# ClusterFuzzLite Continuous Fuzzing (Zero Dependencies)

TracerNest Logger uses **ClusterFuzzLite** ([`.clusterfuzzlite/`](./)) with a dependency-free native Node.js mutation fuzzer ([`fuzz/run-cflite.js`](../fuzz/run-cflite.js))—zero third-party packages (`dependencies: {}`, zero `@jazzer.js/core`).

## Fuzz Targets (`fuzz/`)

| Target | Modules Under Test | Security Invariants Verified |
| :--- | :--- | :--- |
| `fuzz/fuzz_safe_regex.js` | `SafeRegex`, `HttpLogger.matchGlobLinear` | ReDoS (`CWE-1333`) bounds, Thompson NFA caps (`MAX_NFA_STATES = 1024`), bounded linear glob matching. |
| `fuzz/fuzz_sanitizer_and_svg.js` | `Sanitizer`, `sanitizeSvg` | ANSI stripping, HTML entity escaping, secret/PII redaction, SVG XSS guard (`<script>`, `<foreignObject>`). |
| `fuzz/fuzz_trace_and_ip.js` | `TraceContextManager`, `client-ip` | W3C header control-char & all-zero rejection, bounded `tracestate`/`baggage`, CIDR proxy IP extraction. |
| `fuzz/fuzz_crypto_and_http_sanitize.js` | `CryptoSecurity`, `FastCrypto`, `HttpLogger.sanitizeUrl` / `sanitizeObject` | Timing-safe compares, malformed AEAD error safety, URL token redaction, prototype-pollution immunity. |

## Running Locally

```bash
npm run build
node --test dist/tests/fuzz.test.js
node fuzz/run-cflite.js --max-seconds=10
```

## CI Execution ([`.github/workflows/cflite.yml`](../.github/workflows/cflite.yml))

Runs on pull requests (`main`), pushes (`main`), weekly schedules, and manual triggers, exporting SARIF results to GitHub Security Code Scanning.
