# ClusterFuzzLite Continuous Fuzzing (Zero Dependencies)

TracerNest Logger uses **ClusterFuzzLite** ([`.clusterfuzzlite/`](./)) with a dependency-free native Node.js coverage-guided fuzzer ([`fuzz/run-cflite.js`](../fuzz/run-cflite.js) & [`fuzz/_cflite-worker.js`](../fuzz/_cflite-worker.js)) built strictly on Node.js standard library modules (`node:worker_threads`, `node:inspector`, `node:crypto`)—zero third-party packages (`dependencies: {}`, zero `@jazzer.js/core`). The self-hosted TracerNest dashboard itself is fully protected by Role-Based Access Control (RBAC) and User Login Security (see the root [`README.md`](../README.md#dashboard--telemetry-console)).

## Capabilities

| Capability | Status | Native Implementation (`fuzz/run-cflite.js` + `fuzz/_cflite-worker.js`) |
| :--- | :--- | :--- |
| Exception detection | **Yes** | Catches synchronous throws, rejected Promises, `uncaughtException`, `unhandledRejection`, and abnormal Worker exits. |
| Crash input preservation | **Yes** | Saves raw minimal binary reproducer bytes (`crash-*` / `timeout-*`) alongside `.txt` diagnostic metadata and stack traces. |
| Coverage-guided mutations | **Yes** | Uses built-in V8 `node:inspector` (`Profiler.takePreciseCoverage`) edge/bucket feedback to promote new-coverage inputs into favored seeds. |
| Input minimization | **Yes** | Built-in delta-debugging (`ddmin`) reducer shrinks crashing or timing-out inputs to minimal reproducible bytes. |
| Timeout enforcement | **Yes** | `SharedArrayBuffer` + `Atomics` watchdog enforces `--timeout-ms` per input and terminates infinite loops/stalled executions. |
| Crash replay | **Yes** | `--replay <fileOrDir>` deterministically re-executes saved binary crash/timeout inputs and exits `1` if still failing, `0` once fixed. |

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
node fuzz/run-cflite.js --max-seconds=10 --timeout-ms=2000 --minimize-ms=3000
node fuzz/run-cflite.js fuzz/fuzz_safe_regex.js --replay fuzz/artifacts/
```

## CI Execution ([`.github/workflows/cflite.yml`](../.github/workflows/cflite.yml))

Runs on pull requests (`main`), pushes (`main`), weekly schedules, and manual triggers, exporting SARIF results to GitHub Security Code Scanning.
