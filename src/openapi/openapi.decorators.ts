import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiProperty,
  ApiPropertyOptional,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

/** Shape of every error body the API returns. */
export class ErrorResponseDto {
  @ApiProperty({ example: 400, description: 'HTTP status code, repeated in the body.' })
  statusCode: number;

  @ApiProperty({
    description:
      'Human-readable explanation, written to be shown to the end user or relayed by an AI assistant. ' +
      'Often says how to fix the request (a narrower filter, a lat/lng search, or a plan that allows it). ' +
      'Validation errors return an array of messages.',
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
    example: 'Radius must be 25000 meters or less.',
  })
  message: string | string[];

  @ApiPropertyOptional({
    description: 'Machine-readable reason, e.g. `monthly_quota_exceeded`, `rate_limited` or `country_level_daily_limit` on a 429.',
    example: 'monthly_quota_exceeded',
  })
  error?: string;
}

/** Response headers on every paginated list endpoint (see PaginationInterceptor). */
export const PAGINATION_HEADERS = {
  'Pagination-Count': {
    description: 'Total number of results matching the query, across all pages.',
    schema: { type: 'integer' },
  },
  'Pagination-Page': { description: 'The page served (0-indexed).', schema: { type: 'integer' } },
  'Pagination-Limit': { description: 'The page size used.', schema: { type: 'integer' } },
  'X-Total-Count': { description: 'Number of results in this response.', schema: { type: 'integer' } },
  Link: {
    description: 'URL of the next page, as `<...>; rel="next"`. Absent on the last page.',
    schema: { type: 'string' },
  },
  'X-Pagination-Hint': {
    description:
      'Sent when fetching every result at this page size would take more than 10 requests and a larger `limit` is allowed, ' +
      'e.g. `1036 pages at limit=100; 5 at limit=25000. Each page counts as a request.`',
    schema: { type: 'string' },
  },
};

/** Sent when brand_name matched no brand's whole name and was taken as the start of brand names. */
export const BRAND_FILTER_HEADERS = {
  'X-Matched-Brands': {
    description:
      'Sent when no brand\'s whole name matches `brand_name`, so it was taken as the start of brand names (`costa coff` finds Costa Coffee). ' +
      'The brands used, comma-separated, each URL-encoded: up to 10, biggest first, for a country-level query; the brands in this page for a query around a point.',
    schema: { type: 'string' },
  },
};

/** Sent when a category filter names some categories that don't exist (all unknown is a 400). */
export const CATEGORY_FILTER_HEADERS = {
  'X-Unknown-Categories': {
    description:
      'Comma-separated `categories` or `taxonomy` values that match no category and were ignored. ' +
      'Only sent when the request also named a valid category; a request whose names are all unknown gets a 400 with suggestions.',
    schema: { type: 'string' },
  },
};

/**
 * The refusals any authenticated endpoint can return. Documented once here so
 * clients, SDK generators and AI tools know how to recover from each.
 */
export function ApiStandardErrors() {
  return applyDecorators(
    ApiBadRequestResponse({
      description:
        'The query is invalid or too broad: a parameter failed validation, a required location is missing, ' +
        'or the demo key was used outside its limits. The message says what to change.',
      type: ErrorResponseDto,
    }),
    ApiUnauthorizedResponse({
      description: 'No API key, or the key is not valid. Send it in the `x-api-key` header.',
      type: ErrorResponseDto,
    }),
    ApiForbiddenResponse({
      description:
        'The key is valid but its plan does not allow this query (for example a country-level /places query on the Free plan). ' +
        'Search by `lat`/`lng`/`radius` instead, or upgrade.',
      type: ErrorResponseDto,
    }),
    ApiTooManyRequestsResponse({
      description:
        'Rate limited. `error` is `rate_limited` for the per-minute limit, `monthly_quota_exceeded` for the plan\'s monthly limit, or `country_level_daily_limit` when an account has run an exceptional volume of large country-level queries within a day (queries by lat, lng and radius are not affected). ' +
        'Wait for `Retry-After` seconds before retrying; do not retry immediately.',
      type: ErrorResponseDto,
      headers: {
        'Retry-After': { description: 'Seconds to wait before retrying.', schema: { type: 'integer' } },
      },
    }),
  );
}
