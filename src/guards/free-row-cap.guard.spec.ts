import { ExecutionContext } from '@nestjs/common';
import { FREE_ROW_LIMIT_HEADER, FreeRowCapGuard, freeRowsPerRequest, isFreePlan } from './free-row-cap.guard';
import { ResolvedPlan } from '../tiers/plan-lookup.service';

const context = (query: Record<string, unknown>, user: unknown) => {
  const headers: Record<string, string> = {};
  const request = { query, res: { locals: { user } } };
  const response = { setHeader: (k: string, v: string) => (headers[k] = v) };
  const ctx = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ExecutionContext;
  return { ctx, request, headers };
};

const guardFor = (plan: ResolvedPlan | Error) =>
  new FreeRowCapGuard({ getPlan: jest.fn(async () => { if (plan instanceof Error) throw plan; return plan; }) } as any);

describe('FreeRowCapGuard', () => {
  const before = process.env.FREE_ROWS_PER_REQUEST;
  beforeEach(() => { process.env.FREE_ROWS_PER_REQUEST = '100'; });
  afterAll(() => { if (before === undefined) delete process.env.FREE_ROWS_PER_REQUEST; else process.env.FREE_ROWS_PER_REQUEST = before; });

  it('lowers a large limit on the Free plan and says so in a header', async () => {
    const { ctx, request, headers } = context({ limit: '25000' }, { accountId: 'free-acct' });
    await expect(guardFor({ status: 'free', planId: 'price_free' }).canActivate(ctx)).resolves.toBe(true);
    expect(request.query.limit).toBe('100');
    expect(headers[FREE_ROW_LIMIT_HEADER]).toBe('100');
  });

  it('keeps a smaller limit on the Free plan', async () => {
    const { ctx, request } = context({ limit: '20' }, { accountId: 'free-acct' });
    await guardFor({ status: 'free' }).canActivate(ctx);
    expect(request.query.limit).toBe('20');
  });

  it('sets the cap when no limit was asked for', async () => {
    const { ctx, request } = context({}, { accountId: 'free-acct' });
    await guardFor({ status: 'free' }).canActivate(ctx);
    expect(request.query.limit).toBe('100');
  });

  it.each<[string, ResolvedPlan | Error]>([
    ['a paid plan', { status: 'paid', planId: 'price_paid' }],
    ['an unknown plan (fail open)', { status: 'unknown' }],
    ['an active override', { status: 'paid', override: { plan: 'Premium', until: new Date(Date.now() + 86_400_000) } }],
    ['a failed plan lookup', new Error('timeout')],
  ])('never caps %s', async (_label, plan) => {
    const { ctx, request, headers } = context({ limit: '5000' }, { accountId: 'some-acct' });
    await expect(guardFor(plan).canActivate(ctx)).resolves.toBe(true);
    expect(request.query.limit).toBe('5000');
    expect(headers[FREE_ROW_LIMIT_HEADER]).toBeUndefined();
  });

  it('never caps the paid-account override, the demo key or a request with no account', async () => {
    for (const user of [{ accountId: 'paid-acct', isPaidAccount: true }, { accountId: 'demo', isDemoAccount: true }, undefined]) {
      const { ctx, request } = context({ limit: '5000' }, user);
      await guardFor({ status: 'free' }).canActivate(ctx);
      expect(request.query.limit).toBe('5000');
    }
  });

  it('does nothing when FREE_ROWS_PER_REQUEST is unset or not a positive number', async () => {
    for (const value of [undefined, '', '0', 'abc']) {
      if (value === undefined) delete process.env.FREE_ROWS_PER_REQUEST; else process.env.FREE_ROWS_PER_REQUEST = value;
      expect(freeRowsPerRequest()).toBeUndefined();
      const { ctx, request } = context({ limit: '5000' }, { accountId: 'free-acct' });
      await guardFor({ status: 'free' }).canActivate(ctx);
      expect(request.query.limit).toBe('5000');
    }
  });

  it('treats an expired override as the plan underneath', () => {
    expect(isFreePlan({ status: 'free', override: { plan: 'Premium', until: new Date(Date.now() - 1000) } })).toBe(true);
  });
});
