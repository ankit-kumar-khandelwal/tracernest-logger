import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { ArchiveConfig, ArchiveResult, LogEntry } from '../types';
import type { SqlStore } from '../security/sql-store';

function resolveIntervalMs(interval: ArchiveConfig['interval']): number {
  if (typeof interval === 'number' && interval > 0) return interval;
  switch (interval) {
    case 'hourly':
      return 60 * 60 * 1000;
    case 'weekly':
      return 7 * 24 * 60 * 60 * 1000;
    case 'daily':
    default:
      return 24 * 60 * 60 * 1000;
  }
}

function formatArchiveFilename(now: number, compression: 'gzip' | 'none', directory: string): string {
  const dateStr = new Date(now).toISOString().slice(0, 10); // YYYY-MM-DD
  const ext = compression === 'gzip' ? '.ndjson.gz' : '.ndjson';
  const baseName = `tracernest-${dateStr}${ext}`;
  const fullPath = join(directory, baseName);
  if (!existsSync(fullPath)) {
    return fullPath;
  }
  return join(directory, `tracernest-${dateStr}-${now}${ext}`);
}

export class LogArchiver {
  private readonly sqlStore: SqlStore;
  private readonly config: Required<Pick<ArchiveConfig, 'enabled' | 'directory' | 'compression' | 'batchSize' | 'verifyArchive'>> & {
    intervalMs: number;
    maxAgeMs?: number;
  };
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(sqlStore: SqlStore, config: ArchiveConfig = {}) {
    this.sqlStore = sqlStore;
    this.config = {
      enabled: config.enabled === true,
      directory: config.directory || './logs/archive',
      compression: config.compression === 'none' ? 'none' : 'gzip',
      batchSize: Math.max(1, config.batchSize ?? 1000),
      verifyArchive: config.verifyArchive !== false,
      intervalMs: resolveIntervalMs(config.interval),
      maxAgeMs: config.maxAgeSeconds && config.maxAgeSeconds > 0 ? config.maxAgeSeconds * 1000 : undefined
    };
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public start(): void {
    if (!this.config.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.archiveNow();
    }, this.config.intervalMs);
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Stream expired (or aged-out) log records into a gzip-compressed NDJSON archive,
   * verify the archive on disk, and only then delete archived records from active storage.
   */
  public async archiveNow(now = Date.now()): Promise<ArchiveResult> {
    if (this.isRunning) {
      return { archivedCount: 0, deletedCount: 0, skipped: true, reason: 'Archival already in progress' };
    }

    this.isRunning = true;
    let tempPath: string | null = null;

    try {
      const firstBatch = this.sqlStore.getArchivableLogsBatch({
        now,
        maxAgeMs: this.config.maxAgeMs,
        limit: this.config.batchSize
      });

      if (firstBatch.length === 0) {
        return { archivedCount: 0, deletedCount: 0, skipped: true, reason: 'No expired logs to archive' };
      }

      mkdirSync(this.config.directory, { recursive: true });
      const finalPath = formatArchiveFilename(now, this.config.compression, this.config.directory);
      tempPath = `${finalPath}.tmp`;

      const archivedIds: string[] = [];
      const self = this;

      async function* ndjsonGenerator(): AsyncGenerator<string> {
        let batch: LogEntry[] = firstBatch;
        while (batch.length > 0) {
          for (const entry of batch) {
            archivedIds.push(entry.id);
            yield `${JSON.stringify(entry)}\n`;
          }

          if (batch.length < self.config.batchSize) {
            break;
          }

          const last = batch[batch.length - 1];
          batch = self.sqlStore.getArchivableLogsBatch({
            now,
            maxAgeMs: self.config.maxAgeMs,
            limit: self.config.batchSize,
            afterTimestamp: last.timestamp,
            afterId: last.id
          });
        }
      }

      const sourceStream = Readable.from(ndjsonGenerator(), { objectMode: false });
      const writeStream = createWriteStream(tempPath);

      if (this.config.compression === 'gzip') {
        await pipeline(sourceStream, createGzip(), writeStream);
      } else {
        await pipeline(sourceStream, writeStream);
      }

      if (this.config.verifyArchive) {
        const stats = statSync(tempPath);
        if (!stats.isFile() || stats.size <= 0) {
          throw new Error('Archive verification failed: output file is empty');
        }
      }

      renameSync(tempPath, finalPath);
      tempPath = null;

      const deletedCount = this.sqlStore.deleteLogsByIds(archivedIds);
      return {
        archivedCount: archivedIds.length,
        deletedCount,
        filePath: finalPath
      };
    } catch (err: any) {
      if (tempPath && existsSync(tempPath)) {
        try { unlinkSync(tempPath); } catch {}
      }
      return {
        archivedCount: 0,
        deletedCount: 0,
        skipped: true,
        reason: err?.message || 'Archival failed'
      };
    } finally {
      this.isRunning = false;
    }
  }
}
