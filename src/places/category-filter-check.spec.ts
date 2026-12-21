import { HttpException } from '@nestjs/common';
import { checkCategoryFilters, UNKNOWN_CATEGORIES_HEADER } from './category-filter-check';
import { CategoryVocabulary } from './category-vocabulary';
import { usageStorage } from '../usage/usage.context';

const vocab = new CategoryVocabulary({
  builtAt: '2026-01-01',
  names: {
    bakery: [500, 0, 510],
    cafe: [400, 400, 400],
    food_and_drink: [100, 100, 20000],
    animal_adoption_or_rescue: [0, 0, 120],
  },
});

function run(query: { categories?: string[]; taxonomy?: string[] }, legacyCategories = false) {
  const headers: Record<string, string> = {};
  const store: any = { requestId: 'r', startTime: 0, jobs: [] };
  let error: any;
  usageStorage.run(store, () => {
    try {
      checkCategoryFilters(query, vocab, { legacyCategories }, (k, v) => (headers[k] = v));
    } catch (e) {
      error = e;
    }
  });
  return { headers, usageError: store.error, error };
}

describe('checkCategoryFilters', () => {
  it('lets known names through untouched', () => {
    const r = run({ categories: ['bakery', 'cafe'], taxonomy: ['food_and_drink'] });
    expect(r.error).toBeUndefined();
    expect(r.headers).toEqual({});
    expect(r.usageError).toBeUndefined();
  });

  it('rejects a filter whose names are all unknown, with suggestions', () => {
    const r = run({ categories: ['bakeries'] });
    expect(r.error).toBeInstanceOf(HttpException);
    expect(r.error.getStatus()).toBe(400);
    const body = r.error.getResponse();
    expect(body.error).toBe('unknown_category');
    expect(body.unknown).toEqual(['bakeries']);
    expect(body.suggestions).toEqual({ bakeries: ['bakery'] });
    expect(body.message).toContain('Did you mean "bakery"?');
    expect(r.usageError).toBe('unknown_category');
  });

  it('rejects an unknown taxonomy value even when categories are fine', () => {
    const r = run({ categories: ['bakery'], taxonomy: ['food_and_drinks'] });
    expect(r.error.getStatus()).toBe(400);
    expect(r.error.getResponse().suggestions.food_and_drinks).toContain('food_and_drink');
  });

  it('serves a mixed list and names the unknown values in a header', () => {
    const r = run({ categories: ['bakery', 'bakeries'] });
    expect(r.error).toBeUndefined();
    expect(r.headers[UNKNOWN_CATEGORIES_HEADER]).toBe('bakeries');
    expect(r.usageError).toBe('unknown_category_partial');
  });

  it('keeps the header to printable characters', () => {
    const r = run({ categories: ['bakery', 'caf\u00e9'] });
    expect(r.headers[UNKNOWN_CATEGORIES_HEADER]).toBe('caf?');
  });

  it('tells a caller who sends a parent level to categories to use taxonomy', () => {
    const r = run({ categories: ['animal_adoption_or_rescue'] });
    expect(r.error.getResponse().message).toContain('taxonomy=animal_adoption_or_rescue');
  });

  it('skips categories while the legacy column still exists', () => {
    expect(run({ categories: ['bakeries'] }, true).error).toBeUndefined();
  });
});
