FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY integrations ./integrations
RUN npm run build

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runner
WORKDIR /app
ENV NODE_ENV=production \
    TRACERNEST_PORT=4321 \
    TRACERNEST_BASE_PATH=/tracernest-logger \
    TRACERNEST_DATA_DIR=/data
RUN addgroup -S tracernest && adduser -S tracernest -G tracernest
COPY package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/integrations ./integrations
RUN mkdir -p /data /logs/archive && chown -R tracernest:tracernest /data /logs /app
USER tracernest

EXPOSE 4321
VOLUME ["/data", "/logs/archive"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.TRACERNEST_PORT||4321;const b=process.env.TRACERNEST_BASE_PATH||'/tracernest-logger';fetch('http://127.0.0.1:'+p+b+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "set -- --port \"${TRACERNEST_PORT:-4321}\" --path \"${TRACERNEST_BASE_PATH:-/tracernest-logger}\" --folder \"${TRACERNEST_DATA_DIR:-/data}\"; [ -n \"${TRACERNEST_MASTER_KEY:-}\" ] && set -- \"$@\" --key \"$TRACERNEST_MASTER_KEY\"; exec node dist/bin/server.js \"$@\""]
