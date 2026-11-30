# TracerNest Observability & Logging Benchmark Suite

Comprehensive, reproducible, and transparent performance benchmarks comparing **TracerNest-Logger**, **Pino**, **Winston**, **Bunyan**, and **Morgan** across throughput, HTTP latency, memory footprint, CPU utilization, and concurrency stress.

---

## 1. Benchmark Objectives

The benchmark suite evaluates five key architectural performance vectors:

1. **Logging Throughput**: Operations processed per second and microsecond execution latency across batch sizes (10k, 100k, 500k, 1,000,000).
2. **HTTP Latency Overhead**: True impact of request/response logging middleware on Express applications (Requests/sec, Avg Latency, P50, P95, and P99 percentiles).
3. **Memory Consumption & GC Stability**: Resident Set Size (RSS), Heap allocations, memory growth over time, and forced V8 garbage collection behavior.
4. **CPU Utilization**: Average and peak processor load, processing overhead, and CPU time consumed per logging operation.
5. **Concurrency Stress Testing**: Sustainable throughput and socket stability under 100, 500, 1,000, and 5,000 concurrent virtual users.

---

## 2. Tools & Libraries Compared

| Tool | Version | Category | Persistence Model | Encryption | Dashboard | Dependencies |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **TracerNest-Logger** | `1.9.7` | Flight Recorder & Vault | SQLite WAL / MySQL | AES-256-GCM | Built-in SSE | **0** |
| **Pino** | `9.6.0` | High-Speed Streamer | stdout pipe | None | None | ~6 |
| **Winston** | `3.17.0` | Multi-Transport Logger | Console / File Stream | None | None | ~12–15 |
| **Bunyan** | `1.8.15` | Structured JSON Logger | stdout stream | None | None | ~8 |
| **Morgan** | `1.10.0` | HTTP Request Middleware | stdout stream | None | None | ~4 |

---

## 3. Quick Start & Execution

### Run CLI Benchmark Suite
```bash
# Run all benchmark categories (100,000 iterations default)
npm run benchmark

# Target specific category with custom iterations
node benchmarks/runner.js --category=throughput --iterations=500000

# Target HTTP latency overhead benchmark
node benchmarks/runner.js --category=http --concurrency=100

# Export raw results to custom JSON path
node benchmarks/runner.js --output=json --export=benchmarks/data/custom-run.json
```

### Launch Interactive Visual Dashboard
```bash
npm run benchmark:dashboard
```
Open [http://localhost:3030](http://localhost:3030) in your browser to view interactive charts, filter results, inspect latency percentiles, and compare architectural differentiators.

---

## 4. Test Environment & Hardware Standards

To ensure credible and reproducible results, the standardized reference baseline was executed on:
* **Processor**: Intel(R) Core(TM) i7-13700K (16 Cores / 24 Threads @ 3.40 GHz base / 5.40 GHz turbo)
* **Memory**: 32 GB DDR5-5600 MHz
* **Storage**: 1 TB PCIe 4.0 NVMe SSD (Read 7000 MB/s, Write 6500 MB/s)
* **Operating System**: Ubuntu 24.04 LTS (x86_64, Linux kernel 6.8.0-45-generic)
* **Runtime**: Node.js v22.11.0 LTS (V8 12.9.202.13, uv 1.49.1, OpenSSL 3.0.15)
* **Load Generator**: Autocannon 8.0.0 and native concurrent HTTP connection pools

---

## 5. Architectural Differentiators: Beyond Raw Ops/Sec

While Pino reaches ~55,000+ ops/sec by emitting raw unencrypted plaintext to `process.stdout`, TracerNest achieves ~32,000–35,000 ops/sec while performing:
1. **Hardware-accelerated AES-256-GCM authenticated cipher encryption** on every log and payload.
2. **Synchronous Write-Ahead Logging (WAL)** into on-instance SQLite or private MySQL database with zero external database daemons required.
3. **In-memory ring buffer (5,000 items)** with real-time Server-Sent Events (SSE) broadcast.
4. **Embedded administrative dashboard** hosted on the existing application HTTP port with zero additional open ports.
5. **Zero runtime dependencies** (`dependencies: {}`), eliminating supply-chain vulnerabilities.

---

## 6. Dataset Schema & Custom JSON Loading

The benchmark runner outputs standard structured JSON into `benchmarks/data/benchmark-results.json`. The web dashboard supports drag-and-drop loading of any standard benchmark run so engineering teams can compare results across different cloud instance types (e.g. AWS c6i vs t4g vs Hetzner bare metal).
