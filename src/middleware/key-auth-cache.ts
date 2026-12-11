import { createHash } from 'crypto';
import { LRUCache } from 'lru-cache';

export interface KeyAuthCacheOptions {
  /** How long a key that authenticated is trusted without asking again. */
  freshMs: number;
  /** How long a key that did not authenticate is remembered as invalid. */
  negativeMs: number;
  /**
   * How long a key that authenticated may still be trusted when the key
   * service cannot answer (rate limited, erroring or unreachable).
   */
  staleMs: number;
  maxEntries: number;
  now?: () => number;
}

type Entry<T> = { value: T | null; checkedAt: number };

const envMs = (name: string, fallback: number): number => {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export function keyAuthCacheOptionsFromEnv(): KeyAuthCacheOptions {
  return {
    freshMs: envMs('AUTH_CACHE_TTL_MS', 60_000),
    negativeMs: envMs('AUTH_CACHE_NEGATIVE_TTL_MS', 15_000),
    staleMs: envMs('AUTH_CACHE_STALE_MS', 600_000),
    maxEntries: Math.max(1, envMs('AUTH_CACHE_MAX_ENTRIES', 10_000)),
  };
}

/**
 * Remembers recent API key checks so a burst of requests with one key makes
 * one call to the key service, not one per request. Simultaneous checks of the
 * same key share a single call. Keys are stored only as SHA-256 hashes.
 *
 * A key that authenticated is reused for freshMs. After that it is checked
 * again, but if the key service cannot answer, the last good result is used
 * for up to staleMs, so an outage there is not an outage here. A key that did
 * not authenticate is remembered for negativeMs. Other failures (for example a
 * disallowed origin) are never cached.
 */
export class KeyAuthCache<T> {
  private readonly entries: LRUCache<string, Entry<T>>;
  private readonly inFlight = new Map<string, Promise<T | null>>();
  private readonly now: () => number;

  constructor(private readonly options: KeyAuthCacheOptions) {
    this.now = options.now ?? Date.now;
    this.entries = new LRUCache<string, Entry<T>>({ max: options.maxEntries });
  }

  async lookup(
    key: string,
    origin: string | undefined,
    check: () => Promise<T | null>,
    isUnavailable: (error: unknown) => boolean,
  ): Promise<T | null> {
    const id = KeyAuthCache.id(key, origin);
    const cached = this.entries.get(id);
    if (cached) {
      const age = this.now() - cached.checkedAt;
      const fresh = cached.value ? this.options.freshMs : this.options.negativeMs;
      if (age < fresh) return cached.value;
    }

    let pending = this.inFlight.get(id);
    if (!pending) {
      pending = check()
        .then((value) => {
          this.entries.set(id, { value, checkedAt: this.now() });
          return value;
        })
        .finally(() => this.inFlight.delete(id));
      this.inFlight.set(id, pending);
    }

    try {
      return await pending;
    } catch (error) {
      if (
        cached?.value &&
        this.now() - cached.checkedAt < this.options.staleMs &&
        isUnavailable(error)
      ) {
        return cached.value;
      }
      throw error;
    }
  }

  size(): number {
    return this.entries.size;
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  static id(key: string, origin: string | undefined): string {
    return createHash('sha256').update(key).digest('hex') + '|' + (origin ?? '');
  }
}
