import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { User } from '../decorators/authed-user.decorator';
import { PlanLookupService, ResolvedPlan } from '../tiers/plan-lookup.service';

// The most rows one request returns on the Free plan, from FREE_ROWS_PER_REQUEST.
// Unset or not a positive number: no cap. Free is for trying every endpoint and
// building against them; pulling a whole area a page of 25,000 at a time is what
// the paid plans and the account app's exports are for. A Free request can still
// page through a larger result with `page`, a request at a time.
export const FREE_ROW_LIMIT_HEADER = 'X-Plan-Row-Limit';

export function freeRowsPerRequest(): number | undefined {
  const n = Number.parseInt(process.env.FREE_ROWS_PER_REQUEST ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** True when the cap applies: a Free plan with no active override. Unknown never caps (fail open). */
export function isFreePlan(plan: ResolvedPlan): boolean {
  if (plan.override && plan.override.until.getTime() > Date.now()) return plan.override.plan.toLowerCase() === 'free';
  return plan.status === 'free';
}

/**
 * Lowers `limit` to FREE_ROWS_PER_REQUEST for Free accounts on the routes that
 * return map data. It runs before validation, so it edits the raw query string
 * value, and says so in the X-Plan-Row-Limit header; Pagination-Limit then
 * reports the page size actually used. Demo keys have their own smaller limits.
 * Paid accounts, overrides and accounts whose plan cannot be read are never capped.
 */
@Injectable()
export class FreeRowCapGuard implements CanActivate {
  private readonly logger = new Logger('FreeRowCapGuard');

  constructor(private readonly plans: PlanLookupService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const cap = freeRowsPerRequest();
    if (!cap) return true;
    const request: Request = context.switchToHttp().getRequest();
    const user = (request['user'] || request.res?.locals?.user) as User | undefined;
    if (!user?.accountId || user.isDemoAccount || user.isPaidAccount) return true;

    let plan: ResolvedPlan;
    try {
      plan = await this.plans.getPlan(user.accountId);
    } catch (error) {
      this.logger.warn(`Plan lookup failed for the row cap; not capping: ${error instanceof Error ? error.message : error}`);
      return true;
    }
    if (!isFreePlan(plan)) return true;

    const asked = Number.parseInt(String(request.query.limit ?? ''), 10);
    if (!Number.isFinite(asked) || asked > cap) request.query.limit = String(cap);
    (context.switchToHttp().getResponse() as Response).setHeader(FREE_ROW_LIMIT_HEADER, String(cap));
    return true;
  }
}
