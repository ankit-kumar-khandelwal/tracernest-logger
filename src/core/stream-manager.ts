import type { ServerResponse } from 'node:http';
import type { LogEntry, LogLevel, StreamHealthStats } from '../types';
import { LogSanitizer } from '../security/log-sanitizer';

export interface StreamClient {
  id: string;
  res: ServerResponse;
  levelFilter?: LogLevel | 'all';
  searchFilter?: string;
  paused: boolean;
  pendingChunks: string[];
  pendingBytes: number;
  droppedCount: number;
  onClose?: () => void;
  onError?: () => void;
  onDrain?: () => void;
}

export interface StreamManagerOptions {
  maxClients?: number;
  maxBufferedBytes?: number;
  maxQueueSize?: number;
  heartbeatIntervalMs?: number;
}

const DEFAULT_MAX_CLIENTS = 100;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MB per slow client
const DEFAULT_MAX_QUEUE_SIZE = 256;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15000;

export class StreamManager {
  private clients = new Map<string, StreamClient>();
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private readonly maxClients: number;
  private readonly maxBufferedBytes: number;
  private readonly maxQueueSize: number;
  private rejectedConnections: number = 0;
  private droppedEvents: number = 0;
  private serializationFailures: number = 0;

  constructor(options?: StreamManagerOptions) {
    this.maxClients = options?.maxClients ?? DEFAULT_MAX_CLIENTS;
    this.maxBufferedBytes = options?.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.maxQueueSize = options?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    const heartbeatMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat();
    }, heartbeatMs);

    if (this.heartbeatInterval.unref) {
      this.heartbeatInterval.unref();
    }
  }

  public getMaxClients(): number {
    return this.maxClients;
  }

  /**
   * Registers a new SSE client response stream.
   * Returns `false` if the configured concurrent client capacity has been reached.
   */
  public addClient(
    id: string,
    res: ServerResponse,
    filters?: { level?: LogLevel | 'all'; search?: string }
  ): boolean {
    if (this.clients.size >= this.maxClients) {
      this.rejectedConnections++;
      return false;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const client: StreamClient = {
      id,
      res,
      levelFilter: filters?.level || 'all',
      searchFilter: filters?.search ? filters.search.toLowerCase() : undefined,
      paused: false,
      pendingChunks: [],
      pendingBytes: 0,
      droppedCount: 0
    };

    client.onClose = () => {
      this.removeClient(id);
    };
    client.onError = () => {
      this.removeClient(id);
    };
    client.onDrain = () => {
      this.flushClientQueue(id);
    };

    if (typeof res.on === 'function') {
      res.on('close', client.onClose);
      res.on('error', client.onError);
      res.on('drain', client.onDrain);
    }

    this.clients.set(id, client);

    const welcomePayload = `event: connected\ndata: ${JSON.stringify({ id, timestamp: Date.now() })}\n\n`;
    this.enqueueOrWrite(client, welcomePayload);
    return true;
  }

  private removeClient(id: string): void {
    const client = this.clients.get(id);
    if (!client) return;

    if (typeof client.res.removeListener === 'function') {
      if (client.onClose) client.res.removeListener('close', client.onClose);
      if (client.onError) client.res.removeListener('error', client.onError);
      if (client.onDrain) client.res.removeListener('drain', client.onDrain);
    }
    client.pendingChunks.length = 0;
    client.pendingBytes = 0;
    this.clients.delete(id);
  }

  private isWritable(res: ServerResponse): boolean {
    return (res as any).writableEnded !== true && (res as any).destroyed !== true;
  }

  /**
   * Writes immediately when the socket buffer has capacity, or queues/bounds payloads
   * under backpressure until `drain` fires so slow consumers cannot exhaust memory.
   */
  private enqueueOrWrite(client: StreamClient, payload: string): void {
    if (!this.isWritable(client.res)) {
      this.removeClient(client.id);
      return;
    }

    const payloadBytes = Buffer.byteLength(payload, 'utf8');

    if (!client.paused && client.pendingChunks.length === 0) {
      try {
        const canContinue = client.res.write(payload);
        if (canContinue === false) {
          client.paused = true;
        }
        return;
      } catch {
        this.removeClient(client.id);
        return;
      }
    }

    // Single payload larger than the entire per-client buffer limit cannot fit safely
    if (payloadBytes > this.maxBufferedBytes) {
      client.droppedCount++;
      this.droppedEvents++;
      return;
    }

    // Evict oldest buffered events while queue would exceed memory or item bounds
    while (
      client.pendingChunks.length > 0 &&
      (client.pendingBytes + payloadBytes > this.maxBufferedBytes ||
        client.pendingChunks.length >= this.maxQueueSize)
    ) {
      const evicted = client.pendingChunks.shift();
      if (evicted !== undefined) {
        client.pendingBytes = Math.max(0, client.pendingBytes - Buffer.byteLength(evicted, 'utf8'));
        client.droppedCount++;
        this.droppedEvents++;
      }
    }

    if (
      client.pendingBytes + payloadBytes <= this.maxBufferedBytes &&
      client.pendingChunks.length < this.maxQueueSize
    ) {
      client.pendingChunks.push(payload);
      client.pendingBytes += payloadBytes;
    } else {
      client.droppedCount++;
      this.droppedEvents++;
    }
  }

  private flushClientQueue(id: string): void {
    const client = this.clients.get(id);
    if (!client) return;
    if (!this.isWritable(client.res)) {
      this.removeClient(id);
      return;
    }

    client.paused = false;

    if (client.droppedCount > 0 && client.pendingChunks.length === 0) {
      const dropped = client.droppedCount;
      client.droppedCount = 0;
      const notice = `event: backpressure\ndata: ${JSON.stringify({ dropped, timestamp: Date.now() })}\n\n`;
      try {
        if (client.res.write(notice) === false) {
          client.paused = true;
          return;
        }
      } catch {
        this.removeClient(id);
        return;
      }
    }

    while (client.pendingChunks.length > 0) {
      const nextChunk = client.pendingChunks.shift()!;
      client.pendingBytes = Math.max(0, client.pendingBytes - Buffer.byteLength(nextChunk, 'utf8'));
      try {
        const canContinue = client.res.write(nextChunk);
        if (canContinue === false) {
          client.paused = true;
          return;
        }
      } catch {
        this.removeClient(id);
        return;
      }
    }

    if (client.droppedCount > 0) {
      const dropped = client.droppedCount;
      client.droppedCount = 0;
      const notice = `event: backpressure\ndata: ${JSON.stringify({ dropped, timestamp: Date.now() })}\n\n`;
      try {
        if (client.res.write(notice) === false) {
          client.paused = true;
        }
      } catch {
        this.removeClient(id);
      }
    }
  }

  /**
   * Broadcast a log entry to all eligible connected clients with fail-safe serialization
   * so circular references, BigInt values, or throwing getters never disrupt execution.
   */
  public broadcast(entry: LogEntry): void {
    if (this.clients.size === 0 || !entry || typeof entry !== 'object') return;

    let entryLevel: string = 'info';
    let entryMessageLower = '';
    let fallbackPayload: Record<string, unknown> = {
      id: `log_${Date.now()}`,
      timestamp: Date.now(),
      level: 'info',
      source: 'internal',
      message: '[Log Entry Serialization Fallback]',
      serializationFallback: true
    };

    try {
      entryLevel = typeof (entry as any).level === 'string' ? (entry as any).level : 'info';
      const rawMsg = typeof (entry as any).message === 'string'
        ? (entry as any).message
        : String((entry as any).message ?? '');
      entryMessageLower = rawMsg.toLowerCase();
      fallbackPayload = {
        id: typeof (entry as any).id === 'string' ? (entry as any).id : fallbackPayload.id,
        timestamp: typeof (entry as any).timestamp === 'number' ? (entry as any).timestamp : fallbackPayload.timestamp,
        level: entryLevel,
        source: typeof (entry as any).source === 'string' ? (entry as any).source : 'internal',
        message: rawMsg || '[Log Entry Serialization Fallback]',
        serializationFallback: true
      };
    } catch {
      this.serializationFailures++;
      entryMessageLower = '';
    }

    const result = LogSanitizer.safeJsonStringify(entry, { fallbackPayload });
    if (!result.ok || result.fallbackUsed) {
      this.serializationFailures++;
    }

    const dataPayload = `event: log\ndata: ${result.json}\n\n`;

    for (const [id, client] of Array.from(this.clients.entries())) {
      try {
        if (
          client.levelFilter &&
          client.levelFilter !== 'all' &&
          client.levelFilter !== entryLevel
        ) {
          continue;
        }

        if (client.searchFilter && !entryMessageLower.includes(client.searchFilter)) {
          continue;
        }

        this.enqueueOrWrite(client, dataPayload);
      } catch {
        this.removeClient(id);
      }
    }
  }

  private sendHeartbeat(): void {
    if (this.clients.size === 0) return;
    const hb = `: heartbeat ${Date.now()}\n\n`;
    for (const [id, client] of Array.from(this.clients.entries())) {
      // Skip heartbeats while socket is already experiencing backpressure
      if (client.paused || client.pendingChunks.length > 0) {
        continue;
      }
      if (!this.isWritable(client.res)) {
        this.removeClient(id);
        continue;
      }
      try {
        const ok = client.res.write(hb);
        if (ok === false) {
          client.paused = true;
        }
      } catch {
        this.removeClient(id);
      }
    }
  }

  public getActiveCount(): number {
    return this.clients.size;
  }

  public getStats(): StreamHealthStats {
    let backpressuredClients = 0;
    for (const client of this.clients.values()) {
      if (client.paused || client.pendingChunks.length > 0) {
        backpressuredClients++;
      }
    }
    return {
      activeClients: this.clients.size,
      maxClients: this.maxClients,
      rejectedConnections: this.rejectedConnections,
      droppedEvents: this.droppedEvents,
      backpressuredClients,
      serializationFailures: this.serializationFailures
    };
  }

  public destroy(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    for (const [id, client] of Array.from(this.clients.entries())) {
      try {
        if (typeof client.res.end === 'function' && this.isWritable(client.res)) {
          client.res.end();
        }
      } catch {}
      this.removeClient(id);
    }
  }
}
