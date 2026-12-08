export interface CacheConfig {
  redisUrl?: string;
  /** Largest serialized value kept in Redis or in memory; larger values go to GCS when configured. */
  maxObjectBytes: number;
  gcsBucket?: string;
  /** Total serialized bytes the in-memory store may hold when Redis is not configured. */
  memoryMaxBytes?: number;
}

export const CACHE_CONFIG = 'CACHE_CONFIG';
export const GCS_BUCKET = 'GCS_BUCKET';
export const DEFAULT_MEMORY_MAX_BYTES = 64_000_000;
