import { CacheService } from './cache.service';
import { CacheConfig } from './cache.constants';
import { Cache } from 'cache-manager';
import { Bucket } from '@google-cloud/storage';

// simple in-memory cache mock
function createCache(): { store: Map<string, any>; cache: Cache } {
  const store = new Map<string, any>();
  const cache: Cache = {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: any) => {
      store.set(key, value);
    },
    del: async (key: string) => {
      store.delete(key);
    },
  } as any;
  return { store, cache };
}

// simple GCS bucket mock
function createBucket() {
  const gcsStore = new Map<string, Buffer>();
  const bucket: Bucket = {
    file: (name: string) => ({
      save: async (data: string | Buffer) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        gcsStore.set(name, buf);
      },
      download: async () => [gcsStore.get(name) as Buffer],
      delete: async () => {
        gcsStore.delete(name);
      },
    }) as any,
  } as any;
  return { bucket, gcsStore };
}

describe('CacheService hybrid storage', () => {
  it('stores small payload in cache when redis configured', async () => {
    const { store, cache } = createCache();
    const { bucket, gcsStore } = createBucket();
    const config: CacheConfig = {
      redisUrl: 'redis://example',
      maxObjectBytes: 1000,
      gcsBucket: 'bucket',
    };
    const service = new CacheService(cache, config, bucket);
    const value = { foo: 'bar' };

    await service.set('key', value);
    expect(store.get('key')).toEqual(value);
    expect(gcsStore.size).toBe(0);
    await service.del('key');
    expect(store.has('key')).toBe(false);
  });

  it('stores large payloads in GCS when size exceeds threshold', async () => {
    const { store, cache } = createCache();
    const { bucket, gcsStore } = createBucket();
    const config: CacheConfig = {
      redisUrl: 'redis://example',
      maxObjectBytes: 10,
      gcsBucket: 'bucket',
    };
    const service = new CacheService(cache, config, bucket);
    const value = { foo: 'a'.repeat(50) };

    await service.set('key', value);
    expect(store.get('key')).toEqual({ gcs: true });
    expect(gcsStore.size).toBe(1);
    const fetched = await service.get<typeof value>('key');
    expect(fetched).toEqual(value);
    await service.del('key');
    expect(gcsStore.size).toBe(0);
  });

  it('stores payloads in GCS when redis is absent', async () => {
    const { store, cache } = createCache();
    const { bucket, gcsStore } = createBucket();
    const config: CacheConfig = {
      maxObjectBytes: 1000,
      gcsBucket: 'bucket',
    };
    const service = new CacheService(cache, config, bucket);
    const value = { foo: 'bar' };

    await service.set('key', value);
    expect(store.size).toBe(0);
    expect(gcsStore.size).toBe(1);
    const fetched = await service.get<typeof value>('key');
    expect(fetched).toEqual(value);
    await service.del('key');
    expect(gcsStore.size).toBe(0);
  });

  it('passes TTLs to cache-manager in milliseconds', async () => {
    const ttls: (number | undefined)[] = [];
    const { cache } = createCache();
    (cache as any).set = async (_key: string, _value: any, ttl?: number) => {
      ttls.push(ttl);
    };
    const config: CacheConfig = { redisUrl: 'redis://example', maxObjectBytes: 1000 };
    const service = new CacheService(cache, config, null);

    await service.set('key', { foo: 'bar' }, 86400);
    expect(ttls).toEqual([86_400_000]);
  });
});

describe('CacheService in memory, without Redis or GCS', () => {
  const page = (rows: number, seed = 0) =>
    Array.from({ length: rows }, (_, i) => ({ id: `place-${seed}-${i}`, name: 'x'.repeat(80) }));

  function memoryService(config: Partial<CacheConfig> = {}) {
    const { store, cache } = createCache();
    const service = new CacheService(
      cache,
      { maxObjectBytes: 1_000_000, memoryMaxBytes: 2_000_000, ...config },
      null,
    );
    return { service, store };
  }

  it('keeps small results in its own store, not the cache-manager default', async () => {
    const { service, store } = memoryService();
    const value = { results: page(10), totalCount: 10 };

    await service.set('key', value, 60);
    expect(await service.get('key')).toEqual(value);
    expect(store.size).toBe(0);
    await service.del('key');
    expect(await service.get('key')).toBeUndefined();
    expect(service.memoryBytes()).toBe(0);
  });

  it('does not keep a result larger than maxObjectBytes', async () => {
    const { service } = memoryService({ maxObjectBytes: 10_000 });

    await service.set('big', { results: page(1_000) }, 60);
    expect(await service.get('big')).toBeUndefined();
    expect(service.memoryBytes()).toBe(0);
  });

  it('stays within its byte budget however many distinct results are cached', async () => {
    const { service } = memoryService({ memoryMaxBytes: 1_000_000 });
    const one = Buffer.byteLength(JSON.stringify({ results: page(500, 0) }));

    for (let i = 0; i < 500; i++) {
      await service.set(`key-${i}`, { results: page(500, i) }, 86400);
      expect(service.memoryBytes()).toBeLessThanOrEqual(1_000_000);
    }
    expect(one).toBeGreaterThan(40_000);
    expect(await service.get('key-0')).toBeUndefined();
    expect(await service.get('key-499')).toEqual({ results: page(500, 499) });
  });

  it('expires entries after their TTL in seconds', async () => {
    const { service } = memoryService();

    await service.set('short', { a: 1 }, 0.05);
    await service.set('day', { a: 2 }, 86400);
    expect(await service.get('short')).toEqual({ a: 1 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await service.get('short')).toBeUndefined();
    expect(await service.get('day')).toEqual({ a: 2 });
  });
});
