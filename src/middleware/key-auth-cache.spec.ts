import { AuthAPIMiddleware } from './auth-api.middleware';
import { KeyAuthCache } from './key-auth-cache';

const makeReqRes = (apiKey: string, origin?: string) => {
  const locals: any = {};
  const res: any = {
    locals,
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
  const req: any = {
    get: (name: string) => (name === 'X-Api-Key' ? apiKey : undefined),
    query: {},
    headers: origin ? { origin } : {},
    res,
  };
  return { req, res };
};

const upstreamError = (statusCode: number, message = 'upstream') => {
  const error: any = new Error(`(${statusCode}): ${message}`);
  error.statusCode = statusCode;
  error.message = message;
  return error;
};

const validKey = {
  customMetaData: { isDemoAccount: false },
  customAccountId: 'acc-1',
  customUserId: 'user-1',
};

function setup(authenticateKey: jest.Mock) {
  let clock = 1_000_000;
  const middleware = new AuthAPIMiddleware();
  (middleware as any).theAuthAPI = { apiKeys: { authenticateKey } };
  (middleware as any).keyCache = new KeyAuthCache({
    freshMs: 60_000,
    negativeMs: 15_000,
    staleMs: 600_000,
    maxEntries: 100,
    now: () => clock,
  });
  const run = async (key = 'live_key', origin?: string) => {
    const { req, res } = makeReqRes(key, origin);
    const next = jest.fn();
    await middleware.use(req, res, next);
    return { req, res, next };
  };
  return { middleware, run, advance: (ms: number) => (clock += ms) };
}

describe('AuthAPIMiddleware key check cache', () => {
  it('checks a key once for a burst of simultaneous requests', async () => {
    const authenticateKey = jest.fn(
      () => new Promise((resolve) => setTimeout(() => resolve(validKey), 50)),
    );
    const { run } = setup(authenticateKey);

    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 477 }, () => run()));

    expect(authenticateKey).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.next.mock.calls.length === 1)).toBe(true);
    expect(results.every((r) => r.res.status.mock.calls.length === 0)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('reuses a good result for a minute, then checks again', async () => {
    const authenticateKey = jest.fn().mockResolvedValue(validKey);
    const { run, advance } = setup(authenticateKey);

    await run();
    advance(59_000);
    const second = await run();
    expect(authenticateKey).toHaveBeenCalledTimes(1);
    expect(second.req.user).toEqual(expect.objectContaining({ accountId: 'acc-1' }));

    advance(2_000);
    await run();
    expect(authenticateKey).toHaveBeenCalledTimes(2);
  });

  it('gives each request its own user object', async () => {
    const { run } = setup(jest.fn().mockResolvedValue(validKey));
    const a = await run();
    const b = await run();
    expect(a.req.user).toEqual(b.req.user);
    expect(a.req.user).not.toBe(b.req.user);
  });

  it('checks the same key separately for each origin, since origins can be restricted per key', async () => {
    const authenticateKey = jest.fn().mockResolvedValue(validKey);
    const { run } = setup(authenticateKey);

    await run('live_key', 'https://a.example');
    await run('live_key', 'https://b.example');
    await run('live_key', 'https://a.example');

    expect(authenticateKey).toHaveBeenCalledTimes(2);
    expect(authenticateKey).toHaveBeenCalledWith('live_key', 'https://b.example');
  });

  it('remembers an invalid key briefly, answering 401 without asking again', async () => {
    const authenticateKey = jest.fn().mockResolvedValue(null);
    const { run, advance } = setup(authenticateKey);

    const first = await run('live_wrong');
    const second = await run('live_wrong');
    expect(first.res.status).toHaveBeenCalledWith(401);
    expect(second.res.status).toHaveBeenCalledWith(401);
    expect(authenticateKey).toHaveBeenCalledTimes(1);

    advance(16_000);
    await run('live_wrong');
    expect(authenticateKey).toHaveBeenCalledTimes(2);
  });

  it('treats an upstream 404 as an invalid key and remembers it', async () => {
    const authenticateKey = jest.fn().mockRejectedValue(upstreamError(404, 'Not Found'));
    const { run } = setup(authenticateKey);

    expect((await run('live_wrong')).res.status).toHaveBeenCalledWith(401);
    expect((await run('live_wrong')).res.status).toHaveBeenCalledWith(401);
    expect(authenticateKey).toHaveBeenCalledTimes(1);
  });

  it('keeps serving a recently confirmed key when TheAuthAPI rate limits us', async () => {
    const authenticateKey = jest
      .fn()
      .mockResolvedValueOnce(validKey)
      .mockRejectedValue(upstreamError(429, 'Too many requests'));
    const { run, advance } = setup(authenticateKey);

    await run();
    advance(5 * 60_000);
    const during = await run();

    expect(authenticateKey).toHaveBeenCalledTimes(2);
    expect(during.next).toHaveBeenCalled();
    expect(during.res.status).not.toHaveBeenCalled();
  });

  it('keeps serving a recently confirmed key when TheAuthAPI is down, for up to ten minutes', async () => {
    const authenticateKey = jest
      .fn()
      .mockResolvedValueOnce(validKey)
      .mockRejectedValue(new Error('connect ECONNREFUSED'));
    const { run, advance } = setup(authenticateKey);

    await run();
    advance(9 * 60_000);
    expect((await run()).next).toHaveBeenCalled();

    advance(2 * 60_000);
    const late = await run();
    expect(late.next).not.toHaveBeenCalled();
    expect(late.res.status).toHaveBeenCalledWith(503);
  });

  it('does not fall back to a cached key when TheAuthAPI says the origin is not allowed', async () => {
    const authenticateKey = jest
      .fn()
      .mockResolvedValueOnce(validKey)
      .mockRejectedValue(upstreamError(403, 'Origin domain is not allowed for this API key'));
    const { run, advance } = setup(authenticateKey);

    await run();
    advance(61_000);
    const after = await run();
    expect(after.next).not.toHaveBeenCalled();
    expect(after.res.status).toHaveBeenCalledWith(403);
  });

  it('never falls back to a remembered invalid key during an outage', async () => {
    const authenticateKey = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValue(upstreamError(503, 'Unavailable'));
    const { run, advance } = setup(authenticateKey);

    await run('live_wrong');
    advance(20_000);
    const after = await run('live_wrong');
    expect(after.next).not.toHaveBeenCalled();
    expect(after.res.status).toHaveBeenCalledWith(503);
  });

  it('a failed check is not cached, so the next request asks again', async () => {
    const authenticateKey = jest
      .fn()
      .mockRejectedValueOnce(upstreamError(500, 'boom'))
      .mockResolvedValue(validKey);
    const { run } = setup(authenticateKey);

    expect((await run()).res.status).toHaveBeenCalledWith(503);
    expect((await run()).next).toHaveBeenCalled();
    expect(authenticateKey).toHaveBeenCalledTimes(2);
  });

  it('stores keys only as hashes', async () => {
    const { middleware, run } = setup(jest.fn().mockResolvedValue(validKey));
    await run('live_secret_key_value');
    const ids = ((middleware as any).keyCache as KeyAuthCache<unknown>).ids();
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toContain('live_secret_key_value');
  });

  it('stays within its entry limit', async () => {
    const authenticateKey = jest.fn().mockResolvedValue(validKey);
    const { middleware, run } = setup(authenticateKey);
    for (let i = 0; i < 250; i++) await run(`live_key_${i}`);
    expect(((middleware as any).keyCache as KeyAuthCache<unknown>).size()).toBe(100);
  });
});
