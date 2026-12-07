FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY integrations ./integrations
RUN npm run build

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S tracernest && adduser -S tracernest -G tracernest
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/integrations ./integrations
RUN mkdir -p /data /logs/archive && chown -R tracernest:tracernest /data /logs /app
USER tracernest

EXPOSE 4321
VOLUME ["/data", "/logs/archive"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4321/tracernest-logger/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/bin/server.js"]
