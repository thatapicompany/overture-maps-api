import { CategoryVocabulary, CategoryVocabularyData, editDistance, normaliseCategoryName, spellingVariants } from './category-vocabulary';
import { CATEGORY_VOCABULARY_SNAPSHOT } from './category-vocabulary.data';
import { PROVIDER_CATEGORY_ALIASES } from './category-aliases';

const small: CategoryVocabularyData = {
  builtAt: '2026-01-01',
  names: {
    bakery: [500, 0, 510],
    restaurant: [2000, 6000, 6000],
    pizza_restaurant: [800, 0, 800],
    pizza_delivery_service: [50, 0, 50],
    theatre_venue: [300, 300, 300],
    veterinarian: [900, 0, 900],
    veterinary_care: [20, 0, 1000],
    animal_adoption_or_rescue: [0, 0, 120],
    food_and_drink: [100, 100, 20000],
  },
};

describe('normaliseCategoryName and spellingVariants', () => {
  it('normalises case, spaces and punctuation to the underscore form', () => {
    expect(normaliseCategoryName('  Pet Store ')).toBe('pet_store');
    expect(normaliseCategoryName('Bars & Pubs')).toBe('bars_pubs');
    expect(normaliseCategoryName('art-gallery/museum')).toBe('art_gallery_museum');
  });

  it('offers singular forms and -re/-er swaps', () => {
    expect(spellingVariants('bakeries')).toContain('bakery');
    expect(spellingVariants('pizza_restaurants')).toContain('pizza_restaurant');
    expect(spellingVariants('theater')).toContain('theatre');
    expect(spellingVariants('glass')).not.toContain('glas');
  });

  it('measures edit distance with transpositions and stops early', () => {
    expect(editDistance('resturant', 'restaurant', 2)).toBe(1);
    expect(editDistance('bakrey', 'bakery', 2)).toBe(1);
    expect(editDistance('cinema', 'restaurant', 2)).toBe(3);
  });
});

describe('CategoryVocabulary', () => {
  const vocab = new CategoryVocabulary(small, { cinema: ['movie_theater', 'theatre_venue'] });

  it('knows which names each filter matches', () => {
    expect(vocab.isKnown('bakery', 'categories')).toBe(true);
    expect(vocab.isKnown('animal_adoption_or_rescue', 'categories')).toBe(false);
    expect(vocab.isKnown('animal_adoption_or_rescue', 'taxonomy')).toBe(true);
    expect(vocab.isKnown('bakeries', 'taxonomy')).toBe(false);
  });

  it('passes known names and lists unknown ones with suggestions', () => {
    const check = vocab.check(['bakery', 'bakeries', 'resturant'], 'categories');
    expect(check.unknown).toEqual(['bakeries', 'resturant']);
    expect(check.suggestions.bakeries[0]).toBe('bakery');
    expect(check.suggestions.resturant[0]).toBe('restaurant');
  });

  it('suggests aliases first, keeping only names that exist', () => {
    expect(vocab.suggest('cinema', 'categories')).toEqual(['theatre_venue']);
  });

  it('suggests names that contain the guess, most specific first', () => {
    expect(vocab.suggest('pizza', 'categories')).toEqual(['pizza_restaurant', 'pizza_delivery_service']);
    expect(vocab.suggest('theater', 'categories')[0]).toBe('theatre_venue');
  });

  it('suggests the right case for a name sent in capitals', () => {
    expect(vocab.suggest('Bakery', 'categories')).toEqual(['bakery']);
  });

  it('points parent levels at the taxonomy filter', () => {
    const check = vocab.check(['animal_adoption_or_rescue'], 'categories');
    expect(check.parents).toEqual(['animal_adoption_or_rescue']);
    expect(vocab.describe(check, 'categories')).toContain('taxonomy=animal_adoption_or_rescue');
  });

  it('writes one message with every unknown name', () => {
    const message = vocab.describe(vocab.check(['bakeries'], 'categories'), 'categories');
    expect(message).toBe('"bakeries" is not a category name. Did you mean "bakery"? GET /places/categories lists the category names used in an area.');
  });

  it('checks nothing when it has no vocabulary', () => {
    const empty = new CategoryVocabulary({ builtAt: '', names: {} });
    expect(empty.check(['anything'], 'categories').unknown).toEqual([]);
  });
});

describe('the bundled snapshot', () => {
  const vocab = new CategoryVocabulary(CATEGORY_VOCABULARY_SNAPSHOT, PROVIDER_CATEGORY_ALIASES);

  it('holds the current vocabulary', () => {
    expect(vocab.size).toBeGreaterThan(2000);
    for (const name of ['restaurant', 'cafe', 'bakery', 'veterinarian', 'hotel', 'museum']) {
      expect(vocab.isKnown(name, 'categories')).toBe(true);
    }
  });

  it('maps every provider alias to a category that exists', () => {
    for (const [alias, targets] of Object.entries(PROVIDER_CATEGORY_ALIASES)) {
      for (const target of targets) {
        expect([alias, target, vocab.isKnown(target, 'categories')]).toEqual([alias, target, true]);
      }
    }
  });

  it('suggests the right names for common guesses', () => {
    expect(vocab.suggest('veterinary', 'categories')[0]).toBe('veterinarian');
    expect(vocab.suggest('cinema', 'categories')[0]).toBe('movie_theater');
    expect(vocab.suggest('nightclub', 'categories')).toContain('dance_club');
    expect(vocab.suggest('fast_food', 'categories')[0]).toBe('fast_food_restaurant');
    expect(vocab.suggest('supermarkets', 'categories')[0]).toBe('grocery_store');
    expect(vocab.suggest('coffee shop', 'categories')[0]).toBe('coffee_shop');
    expect(vocab.suggest('coffe', 'categories')[0]).toBe('coffee_shop');
    expect(vocab.suggest('jazz_club', 'categories')).toEqual(['jazz_and_blues_venue']);
    expect(vocab.suggest('live_music_venue', 'categories')[0]).toBe('music_venue');
    expect(vocab.suggest('concert_hall', 'categories')).not.toContain('town_hall');
  });
});
