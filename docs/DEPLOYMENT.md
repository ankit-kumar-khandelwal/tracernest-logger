# TracerNest-Logger Production Deployment & Benchmarking Guide

## 1. Docker & Docker Compose

```bash
cp deploy/docker/.env.example deploy/docker/.env
# Edit deploy/docker/.env with strong TRACERNEST_MASTER_KEY and TRACERNEST_ADMIN_PASS
docker compose -f deploy/docker/docker-compose.yml up -d --build
```

- Persistent data is stored in `/data` (`tracernest_data` volume) and NDJSON archives in `/logs/archive`.
- Healthcheck probes `GET /tracernest-logger/api/health`.

### Sidecar Pattern

To run TracerNest as a sidecar alongside an application container:

```bash
docker compose -f deploy/docker/docker-compose.sidecar.yml up -d
```

Application containers send structured logs to `http://tracernest-sidecar:4321/tracernest-logger/api/logs/ingest`.

## 2. Kubernetes & Helm

```bash
helm upgrade --install tracernest deploy/helm/tracernest-logger \
  --set secrets.masterKey="your-32-byte-hex-key" \
  --set secrets.adminPassword="your-strong-password"
```

- Includes `Deployment` (with liveness/readiness probes & resource limits), `Service`, `ConfigMap`, `Secret`, `PersistentVolumeClaim`, optional `Ingress`, and optional `HorizontalPodAutoscaler`.

## 3. Throughput Benchmarking

Run the built-in zero-dependency benchmark after `npm run build`:

```bash
node scripts/benchmark.js --count=50000 --payloadBytes=128
node scripts/benchmark.js --count=10000 --persist=true --json
```
