import { Inject, Injectable, Optional } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Bucket } from '@google-cloud/storage';
import { LRUCache } from 'lru-cache';
import {
  CACHE_CONFIG,
  GCS_BUCKET,
  CacheConfig,
  DEFAULT_MEMORY_MAX_BYTES,
} from './cache.constants';

type MemoryEntry = { value: unknown; bytes: number };
const GCS_POINTER = { gcs: true };
const POINTER_BYTES = 16;

/**
 * Caches query results in Redis when REDIS_URL is set, otherwise in a
 * size-bounded in-memory LRU. Values over maxObjectBytes go to GCS when a
 * bucket is configured; without one they are not cached in memory, since a
 * single large page can be tens of megabytes.
 *
 * TTLs are given in seconds. cache-manager and lru-cache both take
 * milliseconds, so they are converted here.
 */
@Injectable()
export class CacheService {
  private readonly memory?: LRUCache<string, MemoryEntry>;

  constructor(
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    @Inject(CACHE_CONFIG) private config: CacheConfig,
    @Optional() @Inject(GCS_BUCKET) private bucket?: Bucket | null,
  ) {
    if (!config.redisUrl) {
      this.memory = new LRUCache<string, MemoryEntry>({
        maxSize: Math.max(1, config.memoryMaxBytes ?? DEFAULT_MEMORY_MAX_BYTES),
        sizeCalculation: (entry) => Math.max(1, entry.bytes),
      });
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.memory
      ? this.memory.get(key)?.value
      : await this.cacheManager.get<any>(key);
    if (!entry) {
      return undefined;
    }
    if ((entry as any)?.gcs && this.bucket) {
      const [data] = await this.bucket.file(key).download();
      return JSON.parse(data.toString()) as T;
    }
    return entry as T;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const serialized = JSON.stringify(value);
    const byteLength = Buffer.byteLength(serialized);
    const ttlMs = ttlSeconds && ttlSeconds > 0 ? ttlSeconds * 1000 : undefined;
    const fits = byteLength <= this.config.maxObjectBytes;

    if (this.memory) {
      if (this.bucket) {
        await this.bucket.file(key).save(serialized, { resumable: false });
        this.remember(key, GCS_POINTER, POINTER_BYTES, ttlMs);
      } else if (fits) {
        this.remember(key, value, byteLength, ttlMs);
      } else {
        this.memory.delete(key);
      }
      return;
    }

    if (fits) {
      await this.cacheManager.set(key, value, ttlMs);
      return;
    }

    if (this.bucket) {
      await this.bucket.file(key).save(serialized, { resumable: false });
      await this.cacheManager.set(key, GCS_POINTER, ttlMs);
      return;
    }

    await this.cacheManager.set(key, value, ttlMs);
  }

  async del(key: string): Promise<void> {
    const entry = this.memory
      ? this.memory.get(key)?.value
      : await this.cacheManager.get<any>(key);
    if (this.memory) {
      this.memory.delete(key);
    } else {
      await this.cacheManager.del(key);
    }
    if ((entry as any)?.gcs && this.bucket) {
      try {
        await this.bucket.file(key).delete();
      } catch {}
    }
  }

  /** Bytes held by the in-memory store, for tests and diagnostics. */
  memoryBytes(): number {
    return this.memory?.calculatedSize ?? 0;
  }

  private remember(key: string, value: unknown, bytes: number, ttlMs?: number) {
    this.memory!.set(key, { value, bytes }, ttlMs ? { ttl: ttlMs } : undefined);
  }
}
