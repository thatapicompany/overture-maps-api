import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { Response, Request } from 'express';
import { wrapAsGeoJSON } from '../utils/geojson';
import { toCsv } from '../utils/csv';
import { Format } from '../common/dto/requests/get-by-location.dto';
import { FREE_ROW_LIMIT_HEADER } from '../guards/free-row-cap.guard';

export const PAGINATION_HINT_HEADER = 'X-Pagination-Hint';
export const MAX_PAGE_SIZE = 25000;
// A hint is worth sending once fetching everything takes more requests than this.
const HINT_MIN_PAGES = 10;

/** The request's own path and query with `page` replaced, for the Link header. */
export function pageUrl(originalUrl: string | undefined, page: number): string | undefined {
  if (!originalUrl) return undefined;
  const url = new URL(originalUrl, 'http://localhost');
  url.searchParams.set('page', String(page));
  return `${url.pathname}${url.search}`;
}

/**
 * Says how many requests fetching every result takes at this page size and at
 * the largest one, when the difference matters. Callers often keep the default
 * of 100 and walk hundreds of pages, each a request against their allowance.
 * Not sent where a larger page isn't allowed: Free accounts capped by
 * X-Plan-Row-Limit and demo keys.
 */
export function paginationHint(totalCount: number, pageSize: number, capped: boolean): string | undefined {
  if (capped || pageSize >= MAX_PAGE_SIZE || pageSize <= 0) return undefined;
  const pages = Math.ceil(totalCount / pageSize);
  if (pages <= HINT_MIN_PAGES) return undefined;
  const fewest = Math.ceil(totalCount / MAX_PAGE_SIZE);
  return `${pages} pages at limit=${pageSize}; ${fewest} at limit=${MAX_PAGE_SIZE}. Each page counts as a request.`;
}

/**
 * Result envelope services/controllers return for paginated endpoints. The
 * interceptor unwraps it, so the response body clients receive stays exactly
 * what it always was (an array, a GeoJSON FeatureCollection, or CSV text for
 * format=csv) — pagination
 * metadata travels in headers only:
 *
 *   Pagination-Count — total results matching the query (across all pages)
 *   Pagination-Page  — the page served (0-indexed)
 *   Pagination-Limit — the page size
 *   X-Total-Count    — number of results in THIS response (legacy, unchanged)
 *   Link             — rel="next" URL, absent on the last page
 *   X-Pagination-Hint — when a bigger page would save more than 10 requests
 *
 * Pagination-* are already in the CORS exposedHeaders list in main.ts.
 */
export interface PaginatedResult<T = any> {
  results: T[];
  totalCount: number;
  page?: number;
  limit?: number;
}

export const isPaginatedResult = (data: any): data is PaginatedResult =>
  !!data && typeof data === 'object' && Array.isArray(data.results) && 'totalCount' in data;

@Injectable()
export class PaginationInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const http = context.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();

    return next.handle().pipe(
      map((data) => {
        if (!data) return data;

        if (isPaginatedResult(data)) {
          const { results, totalCount, page = 0, limit } = data;
          response.set('Pagination-Count', String(totalCount));
          response.set('Pagination-Page', String(page));
          if (limit !== undefined) response.set('Pagination-Limit', String(limit));
          response.set('X-Total-Count', String(results.length));

          const pageSize = limit ?? 0;
          if (pageSize > 0 && (page + 1) * pageSize < totalCount) {
            const next = pageUrl(request.originalUrl ?? request.url, page + 1);
            if (next) response.set('Link', `<${next}>; rel="next"`);
          }
          const user = (request as any).user ?? (response as any).locals?.user;
          const capped = !!response.getHeader?.(FREE_ROW_LIMIT_HEADER) || !!user?.isDemoAccount;
          const hint = paginationHint(totalCount, pageSize, capped);
          if (hint) response.set(PAGINATION_HINT_HEADER, hint);

          if (request.query.format === Format.CSV) {
            // Same rows and headers as the JSON response, as a spreadsheet.
            response.set('Content-Type', 'text/csv; charset=utf-8');
            return toCsv(results);
          }
          return request.query.format === Format.GEOJSON ? wrapAsGeoJSON(results) : results;
        }

        // Plain arrays (unpaginated endpoints like /places/brands): keep the
        // legacy header behaviour and mirror it into Pagination-Count.
        if (Array.isArray(data)) {
          response.set('X-Total-Count', String(data.length));
          response.set('Pagination-Count', String(data.length));
        }
        return data;
      }),
    );
  }
}
