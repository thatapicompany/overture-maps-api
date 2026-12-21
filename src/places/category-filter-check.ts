import { HttpException } from '@nestjs/common';
import { recordUsageError } from '../usage/usage.context';
import { CATEGORY_LIST_HINT, CategoryCheck, CategoryFilter, CategoryVocabulary } from './category-vocabulary';

export const UNKNOWN_CATEGORIES_HEADER = 'X-Unknown-Categories';

export interface CategoryFilterQuery {
  categories?: string[];
  taxonomy?: string[];
}

/**
 * Rejects a request whose `categories` or `taxonomy` filter names only
 * categories that don't exist (it could only ever return nothing), with
 * suggestions in the message. When some names are known and some aren't, the
 * request runs as before and the unknown names come back in the
 * X-Unknown-Categories header. Both cases are recorded on the usage row.
 *
 * `legacyCategories`: while the place table still has the pre-taxonomy
 * `categories` column, `categories` also matches that vocabulary, which the
 * snapshot doesn't cover, so that filter is not checked.
 */
export function checkCategoryFilters(
  query: CategoryFilterQuery,
  vocabulary: CategoryVocabulary,
  options: { legacyCategories: boolean },
  setHeader?: (name: string, value: string) => void,
): void {
  if (!vocabulary || vocabulary.size === 0) return;

  const checks: { filter: CategoryFilter; values: string[]; result: CategoryCheck }[] = [];
  if (query.categories?.length && !options.legacyCategories) {
    checks.push({ filter: 'categories', values: query.categories, result: vocabulary.check(query.categories, 'categories') });
  }
  if (query.taxonomy?.length) {
    checks.push({ filter: 'taxonomy', values: query.taxonomy, result: vocabulary.check(query.taxonomy, 'taxonomy') });
  }

  const withUnknown = checks.filter((c) => c.result.unknown.length > 0);
  if (!withUnknown.length) return;

  const unknown = withUnknown.flatMap((c) => c.result.unknown);
  const allUnknown = withUnknown.some((c) => new Set(c.values).size === c.result.unknown.length);

  if (allUnknown) {
    recordUsageError('unknown_category');
    const message = [...withUnknown.map((c) => vocabulary.describe(c.result, c.filter, false)), CATEGORY_LIST_HINT].join(' ');
    throw new HttpException(
      {
        statusCode: 400,
        error: 'unknown_category',
        message,
        unknown,
        suggestions: Object.assign({}, ...withUnknown.map((c) => c.result.suggestions)),
      },
      400,
    );
  }

  recordUsageError('unknown_category_partial');
  const header = unknown.join(',').replace(/[^\x20-\x7E]/g, '?').slice(0, 1000);
  setHeader?.(UNKNOWN_CATEGORIES_HEADER, header);
}
