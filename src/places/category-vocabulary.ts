/**
 * The category names the /places filters can match, and suggestions for names
 * that match nothing.
 *
 * `categories` matches a place's taxonomy.primary or basic_category, so a name
 * that is neither silently returns nothing. `taxonomy` also matches every
 * ancestor in the taxonomy hierarchy, so it accepts the parent levels too.
 * Without a check, a plausible guess ("bakeries", "cinema", "theater") answers
 * 200 with an empty list and the caller concludes there are no such places.
 */

/** Per name: places with it as taxonomy.primary, as basic_category, and at or under it in the hierarchy. */
export interface CategoryVocabularyData {
  builtAt: string;
  names: Record<string, [number, number, number]>;
}

export type CategoryFilter = 'categories' | 'taxonomy';

export interface CategoryCheck {
  /** Names that match nothing for this filter, in the order given. */
  unknown: string[];
  /** Up to three suggestions per unknown name (may be empty). */
  suggestions: Record<string, string[]>;
  /** Unknown `categories` names that are parent levels: they work with `taxonomy`. */
  parents: string[];
}

const MAX_SUGGESTIONS = 3;

export const CATEGORY_LIST_HINT = 'GET /places/categories lists the category names used in an area.';

export function normaliseCategoryName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s\-\/&.,'’()+]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

/** Spelling variants worth trying: singular forms and -re/-er endings. */
export function spellingVariants(name: string): string[] {
  const out = new Set<string>();
  const words = name.split('_');
  const last = words[words.length - 1];
  const swapLast = (w: string) => [...words.slice(0, -1), w].join('_');
  if (last.endsWith('ies') && last.length > 4) out.add(swapLast(last.slice(0, -3) + 'y'));
  if (last.endsWith('es') && last.length > 3) out.add(swapLast(last.slice(0, -2)));
  if (last.endsWith('s') && !last.endsWith('ss') && last.length > 2) out.add(swapLast(last.slice(0, -1)));
  for (const w of words) {
    if (w.endsWith('re') && w.length > 3) out.add(name.replace(w, w.slice(0, -2) + 'er'));
    if (w.endsWith('er') && w.length > 3) out.add(name.replace(w, w.slice(0, -2) + 're'));
  }
  out.delete(name);
  return [...out];
}

/** Optimal string alignment distance, stopping early once it exceeds `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i++) {
    rows.push(new Array(b.length + 1).fill(0));
    rows[i][0] = i;
  }
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, rows[i - 2][j - 2] + 1);
      }
      rows[i][j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
  }
  return rows[a.length][b.length];
}

export class CategoryVocabulary {
  private readonly names: Map<string, [number, number, number]>;
  private readonly aliases: Map<string, string[]>;
  readonly builtAt: string;

  constructor(data: CategoryVocabularyData, aliases: Record<string, string[]> = {}) {
    this.names = new Map(Object.entries(data?.names ?? {}));
    this.builtAt = data?.builtAt ?? '';
    this.aliases = new Map();
    for (const [from, to] of Object.entries(aliases)) {
      this.aliases.set(normaliseCategoryName(from), to);
    }
  }

  get size(): number {
    return this.names.size;
  }

  isKnown(name: string, filter: CategoryFilter): boolean {
    const counts = this.names.get(name);
    if (!counts) return false;
    const [primary, basic, tree] = counts;
    return filter === 'categories' ? primary > 0 || basic > 0 : tree > 0 || primary > 0;
  }

  /** How many places a name matches as a `categories` value (primary or basic). */
  directCount(name: string): number {
    const counts = this.names.get(name);
    return counts ? Math.max(counts[0], counts[1]) : 0;
  }

  private popularity(name: string, filter: CategoryFilter): number {
    const counts = this.names.get(name);
    if (!counts) return 0;
    return filter === 'categories' ? Math.max(counts[0], counts[1]) : counts[2];
  }

  check(values: string[] | undefined, filter: CategoryFilter): CategoryCheck {
    const result: CategoryCheck = { unknown: [], suggestions: {}, parents: [] };
    if (!values?.length || this.size === 0) return result;
    for (const value of values) {
      if (this.isKnown(value, filter) || result.unknown.includes(value)) continue;
      result.unknown.push(value);
      result.suggestions[value] = this.suggest(value, filter);
      if (filter === 'categories' && this.isKnown(value, 'taxonomy')) result.parents.push(value);
    }
    return result;
  }

  suggest(value: string, filter: CategoryFilter, max = MAX_SUGGESTIONS): string[] {
    const picked: string[] = [];
    const add = (name: string) => {
      if (picked.length < max && name !== value && !picked.includes(name) && this.isKnown(name, filter)) {
        picked.push(name);
      }
    };
    const byPopularity = (a: string, b: string) => this.popularity(b, filter) - this.popularity(a, filter);

    const n = normaliseCategoryName(value);
    if (!n) return picked;
    const forms = [n, ...spellingVariants(n)];

    for (const form of forms) for (const target of this.aliases.get(form) ?? []) add(target);
    for (const form of forms) add(form);
    if (picked.length >= max) return picked;

    // Names that contain every word of the guess: "pizza" -> pizza_restaurant.
    const known = [...this.names.keys()].filter((name) => this.isKnown(name, filter));
    for (const form of forms) {
      const words = form.split('_');
      const containing = known
        .filter((name) => {
          const parts = name.split('_');
          return words.every((w) => parts.includes(w));
        })
        .sort((a, b) => Number(b.startsWith(form)) - Number(a.startsWith(form)) || byPopularity(a, b));
      containing.slice(0, max).forEach(add);
      if (picked.length >= max) return picked;
    }

    // Names that contain every word of the guess, allowing a typo in each
    // longer word: "coffe" -> coffee_shop.
    const wordLimit = (w: string) => (w.length >= 8 ? 2 : w.length >= 4 ? 1 : 0);
    const fuzzy = known
      .filter((name) => {
        const parts = name.split('_');
        return n.split('_').every((w) => parts.some((p) => editDistance(w, p, wordLimit(w)) <= wordLimit(w)));
      })
      .sort(byPopularity);
    fuzzy.slice(0, max).forEach(add);
    if (picked.length >= max) return picked;

    // Names sharing the guess's most distinctive words: "jazz_club" ->
    // jazz_and_blues_venue. At least half the guess's words must match, and a
    // single shared word must be rare, so "concert_hall" doesn't suggest every hall.
    const guessWords = [...new Set(n.split('_'))];
    const frequency = new Map(guessWords.map((w) => [w, known.filter((name) => name.split('_').includes(w)).length]));
    const scored = known
      .map((name) => {
        const shared = guessWords.filter((w) => name.split('_').includes(w));
        const score = shared.reduce((sum, w) => sum + 1 / (frequency.get(w) || 1), 0);
        return { name, shared, score };
      })
      .filter((c) => c.shared.length * 2 >= guessWords.length && (c.shared.length > 1 || (frequency.get(c.shared[0]) ?? 99) <= 3))
      .sort((a, b) => b.shared.length - a.shared.length || b.score - a.score || byPopularity(a.name, b.name));
    scored.slice(0, max).forEach((c) => add(c.name));
    if (picked.length >= max) return picked;

    // Closest spellings: "resturant" -> restaurant.
    const limit = Math.min(3, Math.max(1, Math.floor(n.length / 4)));
    const close = known
      .map((name) => ({ name, d: editDistance(n, name, limit) }))
      .filter((c) => c.d <= limit)
      .sort((a, b) => a.d - b.d || byPopularity(a.name, b.name));
    close.forEach((c) => add(c.name));
    return picked;
  }

  /** One message covering every unknown name, written to be shown to a person. */
  describe(check: CategoryCheck, filter: CategoryFilter, footer = true): string {
    const sentences = check.unknown.map((name) => {
      if (check.parents.includes(name)) {
        return `"${name}" is a parent category, so it matches nothing in categories: use taxonomy=${name} to get every place under it.`;
      }
      const suggestions = check.suggestions[name] ?? [];
      const label = filter === 'categories' ? 'a category name' : 'a taxonomy category';
      if (!suggestions.length) return `"${name}" is not ${label}.`;
      return `"${name}" is not ${label}. Did you mean ${suggestions.map((s) => `"${s}"`).join(', ')}?`;
    });
    if (footer) sentences.push(CATEGORY_LIST_HINT);
    return sentences.join(' ');
  }
}
