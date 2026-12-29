
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { BigQuery } from '@google-cloud/bigquery';
import { Place, PlaceWithBuilding } from '../places/interfaces/place.interface';
import { Building } from '../buildings/interfaces/building.interface';
import { parsePointToGeoJSON, parsePolygonToGeoJSON } from '../utils/geojson';
import { parsePlaceRow, parsePlaceWithBuildingRow } from './row-parsers/bq-place-row.parser';
import { parseBuildingRow } from './row-parsers/bq-building-row.parser';
import { Address } from '../addresses/interfaces/address.interface';
import { parseAddressRow } from './row-parsers/bq-address-row.parser';
import { BaseFeature } from '../base/interfaces/base.interface';
import { parseBaseRow } from './row-parsers/bq-base-row.parser';
import { TransportationSegment } from '../transportation/interfaces/transportation.interface';
import { parseTransportationRow } from './row-parsers/bq-transportation-row.parser';
import { DivisionArea } from '../divisions/interfaces/division.interface';
import { parseDivisionRow } from './row-parsers/bq-division-row.parser';
import { currentRequestId, recordBqJob, recordUsageError } from '../usage/usage.context';
import { buildingCellsForCircle } from './building-grid';

// Optional per-job cap on bytes billed (BQ_MAX_BYTES_BILLED, in bytes). OFF
// unless set. BigQuery checks maximumBytesBilled against its upfront estimate,
// and for clustered tables that estimate is the upper bound for the columns
// read across the whole table, not what pruning will actually bill. A 400 m
// radius query that bills about 1 GiB is estimated at the full column size, so
// a cap below the largest table's column size refuses ordinary queries. That
// took production down on 1 Nov 2026 with a 24 GiB default. Only set this
// above the full-table estimate of every query shape, if at all; the 12 GiB
// warning below and the project-level daily quota are the real guards.
export const DEFAULT_MAX_BYTES_BILLED: number | null = null;

// Jobs billing more than this are logged as a warning, so a query shape that is
// growing (the largest country slice grows with each Overture release) shows
// up in the logs. Based on actual bytes billed, after pruning.
// BQ_WARN_BYTES_BILLED (bytes); 0 turns it off. Default 12 GiB.
export const DEFAULT_WARN_BYTES_BILLED = 12 * 2 ** 30;

export function warnBytesBilled(): number | null {
  const raw = process.env.BQ_WARN_BYTES_BILLED;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WARN_BYTES_BILLED;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_WARN_BYTES_BILLED;
  return n === 0 ? null : Math.floor(n);
}

export function maxBytesBilled(): number | null {
  const raw = process.env.BQ_MAX_BYTES_BILLED;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_BYTES_BILLED;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

export function isBytesBilledLimitError(err: any): boolean {
  const reasons = [err?.reason, ...(Array.isArray(err?.errors) ? err.errors.map((e: any) => e?.reason) : [])];
  return reasons.includes('bytesBilledLimitExceeded') || /bytesBilledLimitExceeded|bytes billed limit/i.test(String(err?.message ?? ''));
}

export const BYTES_BILLED_LIMIT_MESSAGE =
  'This query would read too much data to run. Add lat and lng with a radius, or narrow the filters (for example a smaller country or a category).';

// True when both coordinates are real numbers. Not `lat && lng`: 0 is a valid
// latitude (the equator) and longitude (Greenwich), and treating it as missing
// dropped the spatial filter and scanned the whole table.
export function hasCoords(latitude?: number | null, longitude?: number | null): boolean {
  return typeof latitude === 'number' && typeof longitude === 'number'
    && Number.isFinite(latitude) && Number.isFinite(longitude);
}

interface IQueryStatistics {
  totalBytesProcessed: number;
  totalBytesBilled: number;
  billedAmountInGB: number;
  bytesProcessedInGB: number;
  durationMs: number;
  costInUSD: number;
}

const MAX_LIMIT = 100000;

// replace this with your own dataset if you have optimised ot to only include the country you are interested in
const SOURCE_DATASET = "bigquery-public-data.overture_maps"

// The place table the API queries. Defaults to the raw public table, but in
// production set PLACE_TABLE to an in-project mirror clustered by geometry
// (see etl/build-places-mirror.sql) so radius queries prune spatially instead
// of scanning the whole ~45GB table on every request. Same schema, so no query
// changes are needed — only the table name.
const placeTable = (): string => process.env.PLACE_TABLE || `${SOURCE_DATASET}.place`;

// Country-clustered mirror of the same table (etl/build-places-country-mirror.sql)
// for queries with NO lat/lng. The geometry cluster above cannot prune a
// predicate on addresses.list[OFFSET(0)].element.country, so every
// country-level query scanned the whole ~45GB table however narrow its other
// filters were (the 14 Sep and 5 Oct 2026 spikes, 85% of September's spend).
// The mirror hoists that country code to a top-level `country` column and
// clusters on it, so a country query reads one country's slice. Optional: when
// unset, country-level queries fall back to PLACE_TABLE as before. Read per
// call so tests and runtime config changes take effect without a reload.
const placeCountryTable = (): string | undefined => process.env.PLACE_COUNTRY_TABLE || undefined;

// Two small helpers for country-level queries (etl/build-places-filter-tables.sql).
// The country mirror is clustered by country, basic_category and name, so a
// filter on anything else (taxonomy, brand) reads the whole country slice, and
// in the largest countries that is over 10 GiB a request.
//
// PLACE_FILTER_INDEX_TABLE says, per country, which basic categories a
// taxonomy value occurs in and which brand names a Wikidata id goes by. With
// it a taxonomy or categories filter is narrowed to those basic categories,
// which the mirror's clustering can prune.
//
// PLACE_BRAND_TABLE holds only the places that have a brand, clustered by
// country and brand name, so a brand query reads that brand's rows.
//
// Both optional: unset, queries run exactly as before.
const placeFilterIndexTable = (): string | undefined => process.env.PLACE_FILTER_INDEX_TABLE || undefined;
const placeBrandTable = (): string | undefined => process.env.PLACE_BRAND_TABLE || undefined;

// PLACE_NAME_TOKEN_TABLE holds the country mirror once per distinct word of each
// place's folded name (lower case, no accents: see foldName below) (etl/build-place-name-tokens.sql), clustered by
// country and that word. name_prefix matches a name that starts with the prefix
// or has a word that does, which the mirror's name clustering cannot prune, so
// a country-level name_prefix query read the whole country slice. With this
// table it reads only the rows whose word falls in the prefix's range.
// Optional: unset, queries run exactly as before.
const placeNameTokenTable = (): string | undefined => process.env.PLACE_NAME_TOKEN_TABLE || undefined;

// Name matching ignores case and accents: both the stored name and the query
// are lower-cased, a few letters that carry no combining mark are mapped to
// their base letter, then the text is decomposed (NFD), the accents in the
// Combining Diacritical Marks block (U+0300 to U+036F) are dropped, and the
// rest is composed again (NFC). "Café" and "cafe" both become "cafe", "São"
// becomes "sao", "Peña" becomes "pena". Marks outside that block, such as
// Japanese voicing marks and Indic vowel signs, change the word, so they stay. foldName() in TypeScript and foldNameSql() in BigQuery must
// give the same result, since the country mirror stores the folded name
// (etl/build-places-country-mirror.sql) and the API folds the query to match.
const FOLD_FROM = 'øłđı';
const FOLD_TO = 'oldi';

/** A name as the name and name_prefix filters compare it: lower case, no accents. */
export const foldName = (text: string): string =>
  Array.from(text.toLowerCase(), (c) => {
    const i = FOLD_FROM.indexOf(c);
    return i >= 0 ? FOLD_TO[i] : c;
  })
    .join('')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');

/** BigQuery SQL that folds a string expression the same way as foldName(). */
export const foldNameSql = (expr: string): string =>
  `NORMALIZE(REGEXP_REPLACE(NORMALIZE(TRANSLATE(LOWER(${expr}), '${FOLD_FROM}', '${FOLD_TO}'), NFD), r'[\\x{0300}-\\x{036f}]', ''), NFC)`;

// brand_name ignores case, accents and punctuation: "mcdonalds" finds
// "McDonald's", "7 eleven" finds "7-ELEVEN" and "7-Eleven". Both sides are
// folded (see foldName), apostrophes dropped and any other run of punctuation
// or spaces made a single space. It is still the brand's whole name, not a
// word search. brandKey() and brandKeySql() must give the same result: the
// filter index stores brandKeySql() of each stored brand name under kind
// 'brand_name_key' (etl/build-places-filter-tables.sql), and the API looks up
// brandKey() of the query there.
/** A brand name as the brand_name filter compares it. */
export const brandKey = (text: string): string =>
  foldName(text)
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** BigQuery SQL that turns a brand name expression into brandKey(). */
export const brandKeySql = (expr: string): string =>
  `TRIM(REGEXP_REPLACE(REGEXP_REPLACE(${foldNameSql(expr)}, r"['\\x{2019}]", ''), r'[^\\p{L}\\p{N}]+', ' '))`;

// When no brand's whole name matches, brand_name falls back to the brands whose
// name starts with it ("costa coff" finds Costa Coffee, "pret" finds Pret A
// Manger), biggest first. Names where it is whole words come first: "pret"
// takes Pret A Manger, and only if there is no such name, Preto. Only for at least BRAND_PREFIX_MIN_LENGTH characters
// of key, and at most BRAND_PREFIX_MAX_BRANDS brands, so a fragment can't pull
// in hundreds of unrelated brands. A whole name that matches is never widened:
// "Shell" stays Shell and does not pick up Shell Vacations Club.
export const BRAND_PREFIX_MIN_LENGTH = 3;
export const BRAND_PREFIX_MAX_BRANDS = 10;

/**
 * What a country-level brand_name filter resolved to: the stored names to
 * filter on (and, when they came from the start-of-name fallback, the brands
 * matched, biggest first); 'none' when no brand in the country matches at
 * all; undefined to match the value exactly, as before.
 */
export type BrandResolution = { names: string[]; matched?: string[] } | 'none' | undefined;

/** The prefix as the name_prefix predicate compares it: trimmed, single-spaced, folded. */
export const normaliseNamePrefix = (prefix: string): string => foldName(prefix.trim().replace(/\s+/g, ' '));

// A name lookup around a point is usually someone checking a business they
// already know: from their own records, a form or a scraped listing. Those
// names rarely match Overture's exactly. They carry a legal suffix ("Inc",
// "LLC"), punctuation ("&", "-", ","), a word written joined or apart
// ("Autoparts" against "Auto Parts", "JW" against "J W"), or the business's
// short name where Overture has a longer one. So around a point `name` matches
// a place whose name contains every word of the query, or whose words joined
// together equal the query's, after folding (see foldName), dropping
// apostrophes, treating any other punctuation as a space and leaving out the
// words below. Country-level lookups keep the exact folded match: they read a
// whole country, where "every word" would match far too much.
export const NAME_NOISE_WORDS = ['inc', 'llc', 'ltd', 'limited', 'co', 'corp', 'corporation', 'company', 'plc', 'gmbh', 'sa', 'srl', 'pty', 'bv', 'ag', 'the', 'and'];

// A business's map point is often a few hundred metres from the address its
// owner gives, so a name lookup around a point searches at least this far,
// whatever radius was asked for. Results come best name match first.
export const NAME_LOOKUP_MIN_RADIUS = 1000;

/**
 * The words a name lookup compares: folded, apostrophes dropped, other
 * punctuation as a space, noise words left out unless nothing else is left.
 * nameWordsSql() must give the same words for the same text.
 */
export function nameWords(name: string): string[] {
  const all = foldName(name)
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const kept = all.filter((w) => !NAME_NOISE_WORDS.includes(w));
  return kept.length ? kept : all;
}

/** BigQuery SQL for the words of a name expression, as nameWords() gives them (noise words read from @name_noise). */
export const nameWordsSql = (expr: string): string =>
  `ARRAY(SELECT w FROM UNNEST(SPLIT(REGEXP_REPLACE(REGEXP_REPLACE(${foldNameSql(expr)}, r"['\\x{2019}]", ''), r'[^\\p{L}\\p{N}]+', ' '), ' ')) AS w WHERE w != '' AND w NOT IN UNNEST(@name_noise))`;

/**
 * The words of a type-ahead prefix around a point, compared like nameWords():
 * folded, apostrophes dropped, other punctuation as a space. Every word but the
 * last is complete, so it must be one of the name's words (noise words such as
 * "the" are left out, as the name's words leave them out). The last word may be
 * half typed, so it only has to start one of the name's words. People type a
 * town or street after the name ("marios downtown"), so once at least one
 * complete word matches, a last word that matches nothing does not exclude the
 * place: it only ranks lower (see getPlacesNearby).
 */
export function namePrefixWords(prefix: string): { complete: string[]; last: string } {
  const all = foldName(prefix)
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const last = all.pop() ?? '';
  return { complete: all.filter((w) => !NAME_NOISE_WORDS.includes(w)), last };
}

/**
 * The name-token rows a normalised name_prefix can match. A match starts at the
 * beginning of the name or just after a space, which is where a token starts.
 * With a space in the prefix its first word is a whole token, so that token must
 * equal it. A single word only has to start a token: tokens from `lo` up to, not
 * including, `hi`. `hi` is `lo` with its last code point raised by one, the first
 * string past every string that starts with `lo`; it is left out when there is
 * no such code point.
 */
export function namePrefixTokenRange(prefix: string): { token: string } | { lo: string; hi?: string } {
  const space = prefix.indexOf(' ');
  if (space > 0) return { token: prefix.slice(0, space) };
  const points = Array.from(prefix);
  let next = (points.pop() ?? '').codePointAt(0)! + 1;
  if (next >= 0xd800 && next <= 0xdfff) next = 0xe000;
  if (next > 0x10ffff) return { lo: prefix };
  return { lo: prefix, hi: points.join('') + String.fromCodePoint(next) };
}
const FILTER_INDEX_TTL_MS = 6 * 60 * 60 * 1000;
const FILTER_INDEX_MAX_ENTRIES = 20000;

/** A set of values a clustered column may take; `includeNull` when rows with no value also qualify. */
export interface Narrowing {
  values: string[];
  includeNull: boolean;
}

// The public division_area table is clustered by geometry, so a lookup by `id`
// (GET /divisions/:id) scanned all ~9.7GB of it: ~9 GiB billed per call,
// 1.6 TiB in the 30 days to 11 Oct 2026. DIVISION_AREA_TABLE points at an
// in-project mirror clustered by id (etl/build-division-area-mirror.sql), so
// the lookup prunes to a block or two. Same schema, so no query change. When
// unset, lookups read the public table exactly as before.
const PUBLIC_DIVISION_AREA_TABLE = `${SOURCE_DATASET}.division_area`;
const divisionAreaTable = (): string => process.env.DIVISION_AREA_TABLE || PUBLIC_DIVISION_AREA_TABLE;

// The building table queried by getPlacesWithNearestBuilding() and
// getBuildingsNearby(). Same reasoning as PLACE_TABLE: the raw public table
// isn't clustered, so the nearest-building join and the plain radius scan
// both pay for a large scan on the buildings side even after the place side
// was fixed (see etl/build-buildings-mirror.sql). Set to an in-project mirror
// clustered by geometry once built.
const BUILDING_TABLE = process.env.BUILDING_TABLE || `${SOURCE_DATASET}.building`;

// The same building data partitioned by a coarse grid cell
// (etl/build-buildings-grid-mirror.sql, src/bigquery/building-grid.ts). When
// set, radius queries read it and name the cells their search area touches,
// which is several times cheaper than the geometry-clustered mirror alone in
// a table this large. Optional: unset, BUILDING_TABLE is read as before. Read
// per call so tests and runtime config changes take effect without a reload.
const buildingGridTable = (): string | undefined => process.env.BUILDING_GRID_TABLE || undefined;
// A building that contains a place can reach beyond the search circle. This
// much is added to the radius when choosing cells for that join.
const CONTAINING_BUILDING_MARGIN_METRES = 5000;

// How long to trust a cached place-table column list. Overture releases monthly
// and Google re-mirrors shortly after, so a few hours is plenty to pick up the
// September 2026 `categories` column removal without a redeploy.
const PLACE_COLUMNS_TTL_MS = 6 * 60 * 60 * 1000;

/** A brand row is only useful if it has a name or a Wikidata id. */
export function isNamedBrand(brand: { names?: { primary?: string | null } | null; wikidata?: string | null } | null | undefined): boolean {
  return !!(brand?.names?.primary || brand?.wikidata);
}

@Injectable()
export class BigQueryService {
  private bigQueryClient: BigQuery;
  logger = new Logger('BigQueryService');

  constructor() {

    const config: any = {
      projectId: process.env.BIGQUERY_PROJECT_ID
    };

    // Only add keyFilename if GOOGLE_APPLICATION_CREDENTIALS is set
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      config.keyFilename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    }

    this.bigQueryClient = new BigQuery(config);
  }

  private placeColumnsCache: { columns: Set<string>; fetchedAt: number } | null = null;

  /**
   * Column names of the source `place` table, from table metadata (a free API
   * call, no query cost). Lets query builders adapt to upstream schema changes
   * — most immediately the September 2026 removal of `categories` — instead of
   * throwing SQL errors when a column disappears. On metadata failure the last
   * known set is reused, falling back to the pre-taxonomy schema.
   */
  async getPlaceColumns(): Promise<Set<string>> {
    const now = Date.now();
    if (this.placeColumnsCache && now - this.placeColumnsCache.fetchedAt < PLACE_COLUMNS_TTL_MS) {
      return this.placeColumnsCache.columns;
    }
    try {
      const [projectId, datasetId] = SOURCE_DATASET.split('.');
      const [metadata] = await this.bigQueryClient
        .dataset(datasetId, { projectId })
        .table('place')
        .getMetadata();
      const columns = new Set<string>(metadata.schema.fields.map((f: any) => f.name));
      this.placeColumnsCache = { columns, fetchedAt: now };
      return columns;
    } catch (error) {
      this.logger.warn(`Could not fetch place table metadata: ${error.message}`);
      if (this.placeColumnsCache) return this.placeColumnsCache.columns;
      // Assume the long-standing schema (categories present) if we've never seen metadata.
      return new Set(['categories']);
    }
  }

  /**
   * SQL for the `categories` query filter. Matches the legacy `categories`
   * column (while it still exists upstream) and the v1.15+ `taxonomy` /
   * `basic_category` vocabulary, so client filter values from either
   * generation keep working before, during and after the September 2026
   * upstream removal of `categories`.
   */
  private categoryFilterSql(hasCategoriesColumn: boolean, prefix = ''): string {
    const legacy = `${prefix}categories.primary IN UNNEST(@categories)`;
    const taxonomy = `${prefix}taxonomy.primary IN UNNEST(@categories) OR ${prefix}basic_category IN UNNEST(@categories)`;
    return hasCategoriesColumn ? `(${legacy} OR ${taxonomy})` : `(${taxonomy})`;
  }

  /**
   * SQL for the `taxonomy` query filter: matches the primary taxonomy category
   * or any ancestor in the hierarchy, so e.g. `food_and_drink` matches every
   * descendant category.
   */
  private taxonomyFilterSql(prefix = ''): string {
    return `(${prefix}taxonomy.primary IN UNNEST(@taxonomy) OR EXISTS(SELECT 1 FROM UNNEST(${prefix}taxonomy.hierarchy.list) AS th WHERE th.element IN UNNEST(@taxonomy)))`;
  }

  // Maps a public has_contact value to its Overture array column. Contact
  // columns are Parquet-style repeated fields (STRUCT<list ARRAY<..>>), so
  // presence is at least one element that isn't blank. Overture ships some
  // places with websites = [''], which a length check counts as a website.
  // NULL columns have nothing to unnest, so they are excluded. The check reads
  // the same column as a length check, so it bills the same bytes.
  private static readonly CONTACT_COLUMNS: Record<string, string> = {
    website: 'websites',
    phone: 'phones',
    email: 'emails',
    social: 'socials',
  };

  /**
   * "At least one of the requested contact fields is present" — OR semantics,
   * so has_contact=website,social matches places with a website OR a social.
   * Values are DTO-validated against CONTACT_COLUMNS keys; unknown values are
   * ignored defensively.
   */
  private contactPresenceSql(fields: string[], prefix = ''): string | null {
    const clauses = fields
      .map((f) => BigQueryService.CONTACT_COLUMNS[f])
      .filter(Boolean)
      .map((col) => `EXISTS(SELECT 1 FROM UNNEST(${prefix}${col}.list) AS contact WHERE TRIM(contact.element) != '')`);
    return clauses.length ? `(${clauses.join(' OR ')})` : null;
  }

  /**
   * Appends LIMIT/OFFSET for pagination. Used together with a
   * `COUNT(*) OVER() AS total_count` window aggregate in the SELECT list so a
   * single query returns both the requested page and the total number of
   * matching rows (no separate COUNT query, no extra scan).
   */
  private applyPagination(queryParts: string[], params: any, limit?: number, page = 0): void {
    if (!limit) return;
    queryParts.push(`LIMIT @limit`);
    params.limit = this.applyMaxLimit(limit);
    if (page > 0) {
      queryParts.push(`OFFSET @offset`);
      params.offset = page * this.applyMaxLimit(limit);
    }
  }

  /** Total matching rows from the window aggregate; falls back to page size. */
  private extractTotalCount(rows: any[]): number {
    if (rows.length > 0 && rows[0].total_count !== undefined && rows[0].total_count !== null) {
      return Number(rows[0].total_count);
    }
    return rows.length;
  }


  // New method to get brands based on country or lat/lng/radius
  async getBrandsNearby(
    country?: string,
    latitude?: number,
    longitude?: number,
    radius: number = 1000,
    categories?: string[],
    minimum_places?: number,
    require_wikidata: boolean = false

  ): Promise<{ names: { primary: string, common: string, rules: string }; wikidata: string; counts: { places: number } }[]> {

    const source = this.placeSource(hasCoords(latitude, longitude));
    let query = `-- Overture Maps API: Get brands nearby
      SELECT DISTINCT brand , count(id) as count_places
      FROM \`${source.table}\`
    `;

    const params: any = {};
    const hasCategoriesColumn = (await this.getPlaceColumns()).has('categories');
    const whereClauses = this.buildWhereClauses({ country, latitude, longitude, radius, categories, require_wikidata, hasCategoriesColumn, params, countrySql: source.countrySql });
    // Places with no brand would otherwise come back as one unnamed "brand"
    // holding most of the area's places, at the top of the list.
    whereClauses.push('(brand.names.primary IS NOT NULL OR brand.wikidata IS NOT NULL)');
    query += ` WHERE ${whereClauses.join(' AND ')}`;

    /*
        if (country) {
          query += ` WHERE addresses.list[OFFSET(0)].element.country = "${country}"`;
        } else if (hasCoords(latitude, longitude)) {
          query += ` WHERE ST_DISTANCE(
            ST_GEOGPOINT(${longitude}, ${latitude}),
            ST_GEOGPOINT(CAST(SPLIT(SUBSTR(geometry, 7), ' ')[SAFE_OFFSET(0)] AS FLOAT64), CAST(SPLIT(SUBSTR(geometry, 7), ' ')[SAFE_OFFSET(1)] AS FLOAT64))
          ) <= ${radius}`;
        }
        query += ` AND brand IS NOT NULL`;
        if(categories && categories.length > 0){
          query += ` AND categories.primary IN UNNEST(["${categories.join('","')}"])`;
        }
        if (require_wikidata) {
          query += ` AND brand.wikidata IS NOT NULL`;
        }*/
    query += ` GROUP BY ALL`;
    if (minimum_places) {
      query += ` HAVING count_places >= @minimum_places`;
      params.minimum_places = minimum_places;
    }
    query += ` ORDER BY count_places DESC;`;

    const { rows } = await this.runQuery(query, params);

    return rows
      .map((row: any) => ({
        names: row.brand?.names,
        wikidata: row.brand?.wikidata,
        counts: {
          places: row.count_places
        }
      }))
      .filter(isNamedBrand);
  }

  async getPlaceCountsByCountry(): Promise<{ country: string; counts: { places: number, brands: number } }[]> {
    // No lat/lng by definition: use the country mirror when configured, so the
    // aggregate reads the clustered top-level column rather than digging the
    // country out of the addresses struct on every row.
    const source = this.placeSource(false);
    const countryColumn = source.isCountryMirror ? 'country' : 'addresses.list[OFFSET(0)].element.country';
    const query = `-- Overture Maps API: Get place counts by country
      SELECT ${countryColumn} AS country, COUNT(id) AS count_places, count(DISTINCT brand.names.primary ) as count_brands
      FROM \`${source.table}\`
      GROUP BY country
      ORDER BY count_places DESC;
    `;

    const { rows } = await this.runQuery(query);

    return rows.map((row: any) => ({
      country: row.country,
      counts: {
        places: row.count_places,
        brands: row.count_brands
      }
    }));
  }

  async getCategories(
    country?: string,
    latitude?: number,
    longitude?: number,
    radius: number = 1000
  ): Promise<{ primary: string; counts: { places: number } }[]> {

    // Prefer the legacy `categories` vocabulary while the column exists so the
    // response is unchanged for existing clients; once Overture removes it
    // (September 2026), serve the same response shape from `taxonomy`.
    const hasCategoriesColumn = (await this.getPlaceColumns()).has('categories');
    const categoryColumn = hasCategoriesColumn ? 'categories.primary' : 'taxonomy.primary';

    const source = this.placeSource(hasCoords(latitude, longitude));
    let query = `-- Overture Maps API: Get categories
      SELECT DISTINCT ${categoryColumn} AS category_primary,
      count(1) as count_places,
      count(distinct brand.names.primary) as count_brands
      FROM \`${source.table}\`
      WHERE ${categoryColumn} IS NOT NULL
    `;

    const params: any = {};
    const whereClauses = this.buildWhereClauses({ country, latitude, longitude, radius, params, countrySql: source.countrySql });
    if (whereClauses.length > 0) {
      query += ` AND ${whereClauses.join(' AND ')}`;
    }
    query += ` GROUP BY category_primary
      ORDER BY count_places DESC;
    `;

    const { rows } = await this.runQuery(query, params);

    return rows.map((row: any) => ({
      primary: row.category_primary,
      counts: {
        places: row.count_places,
        brands: row.count_brands
      }
    }));
  }


  async getPlacesWithNearestBuilding(
    latitude: number,
    longitude: number,
    radius: number = 1000,
    brand_wikidata?: string,
    brand_name?: string,
    country?: string,
    categories?: string[],
    min_confidence?: number,
    limit?: number,
    match_nearest_building: boolean = true,
    operating_status?: string,
    taxonomy?: string[],
    page: number = 0
  ): Promise<{ results: PlaceWithBuilding[]; totalCount: number }> {

    // Build the query
    let queryParts: string[] = [];
    const params: any = {};
    const hasCategoriesColumn = (await this.getPlaceColumns()).has('categories');

    queryParts.push(`
    -- Overture Maps API: Get Places with Buildings
    -- Single statement (no DECLARE) so BigQuery can serve identical repeat queries
    -- from its free results cache. The search area is inlined as ST_Buffer(...).
    `);
    params.longitude = longitude;
    params.latitude = latitude;
    params.radius = radius;

    // Build the WHERE clause for additional filters
    let whereClauses: string[] = [];

    if (hasCoords(latitude, longitude) && radius) {
      // Add radius condition if not already in WHERE clause
      whereClauses.push(`ST_DWithin(p.geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);
    }
    if (brand_wikidata) {
      whereClauses.push(`p.brand.wikidata = @brand_wikidata`);
      params.brand_wikidata = brand_wikidata;
    }

    if (brand_name) {
      // The brand column is read for the results anyway, so comparing keys
      // costs nothing extra here.
      const key = brandKey(brand_name);
      if (key) {
        whereClauses.push(`${brandKeySql('p.brand.names.primary')} = @brand_key`);
        params.brand_key = key;
      } else {
        whereClauses.push(`p.brand.names.primary = @brand_name`);
        params.brand_name = brand_name;
      }
    }

    if (country) {
      whereClauses.push(`p.addresses[OFFSET(0)].element.country = @country`);
      params.country = country;
    }

    if (categories && categories.length > 0) {
      whereClauses.push(this.categoryFilterSql(hasCategoriesColumn, 'p.'));
      params.categories = categories;
    }

    if (taxonomy && taxonomy.length > 0) {
      whereClauses.push(this.taxonomyFilterSql('p.'));
      params.taxonomy = taxonomy;
    }

    if (operating_status) {
      whereClauses.push(`p.operating_status = @operating_status`);
      params.operating_status = operating_status;
    }

    if (min_confidence !== undefined) {
      whereClauses.push(`p.confidence >= @min_confidence`);
      params.min_confidence = min_confidence;
    }

    // Determine if we match nearest building or only containing buildings
    if (match_nearest_building) {
      const nearest = this.buildingSource(latitude, longitude, radius, params);
      queryParts.push(`
      -- Step 2: Select buildings within the search area and calculate the distance
      WITH nearby_buildings AS (
        SELECT
          id AS building_id,
          geometry AS building_geometry,
          ST_Area(geometry) AS building_area_m2,
          ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS building_distance
        FROM
          \`${nearest.table}\`
        WHERE
          ${nearest.cellSql}ST_WITHIN(geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius))
          AND ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)
      ),
    
      -- Step 3: Select places within the search area and join to the nearest building
      place_with_nearest_building AS (
        SELECT
          p.*,
          b.building_id as building_id,
          b.building_geometry AS building_geometry,
          b.building_area_m2 AS building_area_m2,
          ST_Distance(p.geometry, b.building_geometry) AS distance_to_nearest_building,
          ROW_NUMBER() OVER (PARTITION BY p.id ORDER BY ST_Distance(p.geometry, b.building_geometry)) AS distance_rank
        FROM
          \`${placeTable()}\` AS p
        JOIN
          nearby_buildings AS b
        ON
          ST_DWithin(p.geometry, b.building_geometry, @radius)
        WHERE
          ST_WITHIN(p.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius))
        `
        + (whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : '') +
        `

      )
    
      -- Step 4: Select only the nearest building for each place
      SELECT
        * EXCEPT(distance_rank), COUNT(*) OVER() AS total_count
      FROM
        place_with_nearest_building
      WHERE
        distance_rank = 1
      `);
    } else {
      const containing = this.buildingSource(latitude, longitude, radius + CONTAINING_BUILDING_MARGIN_METRES, params, 'b.cell');
      queryParts.push(`
      -- Step 2: Select places and buildings within the search area where the building contains the place geometry
      SELECT
        p.*,
        b.id as building_id,
        b.geometry AS building_geometry,
        ST_Area(b.geometry) AS building_area_m2,
        0 as distance_to_nearest_building,
        COUNT(*) OVER() AS total_count
      FROM
        \`${placeTable()}\` AS p
      JOIN
        \`${containing.table}\` AS b
      ON
        ST_WITHIN(p.geometry, b.geometry)
      WHERE
        ${containing.cellSql}ST_WITHIN(p.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius))
        `
        + (whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : '') +
        `
      `);
    }


    // Always deterministic: stable, disjoint pages regardless of which page
    // a client requests first.
    queryParts.push(`ORDER BY distance_to_nearest_building, id`);

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    // Execute the query
    const { rows } = await this.runQuery(query, params);

    // Map results to the response type
    return {
      results: rows.map((row: any) => parsePlaceWithBuildingRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }




  async getPlacesNearby(

    latitude: number,
    longitude: number,
    radius: number = 1000,
    brand_wikidata?: string,
    brand_name?: string,
    country?: string,
    categories?: string[],
    min_confidence?: number,
    limit?: number,
    source?: string,
    operating_status?: string,
    taxonomy?: string[],
    page: number = 0,
    has_contact?: string[],
    name?: string,
    name_prefix?: string
  ): Promise<{ results: Place[]; totalCount: number; matchedBrands?: string[] }> {

    let queryParts: string[] = [];
    const params: any = {};
    const hasCategoriesColumn = (await this.getPlaceColumns()).has('categories');

    // A name lookup around a point searches at least NAME_LOOKUP_MIN_RADIUS
    // and ranks by how well the name matches (see nameWords above).
    const nameLookupNearby = !!name && hasCoords(latitude, longitude);
    // Type-ahead around a point also matches by words, best match first (see namePrefixWords).
    const namePrefixNearby = !!name_prefix && hasCoords(latitude, longitude);
    if (nameLookupNearby && radius < NAME_LOOKUP_MIN_RADIUS) radius = NAME_LOOKUP_MIN_RADIUS;

    // With lat/lng the geometry-clustered table prunes on ST_DWithin; without
    // them only the country-clustered mirror prunes. Pick the table first so
    // the FROM and the country/name predicates agree on which columns exist.
    const placeSrc = this.placeSource(hasCoords(latitude, longitude));

    // Country-level queries only: work out what the clustered columns can be
    // narrowed to before building the SQL. See placeFilterIndexTable above.
    const narrowClauses: string[] = [];
    let readsBrandTable = false;
    // Country-level brand_name: the stored names that match it once case,
    // accents and punctuation are set aside, from the filter index, so the
    // query can still filter on the exact stored names that the brand table
    // is clustered by. undefined (no index, or no entry yet) keeps the exact
    // match, which is how it worked before; see resolveBrandNames().
    const brand = placeSrc.isCountryMirror && country && brand_name
      ? await this.resolveBrandNames(country, brand_name)
      : undefined;
    // No brand in the country has this name or starts with it: nothing can
    // match, so answer without reading the brand table.
    if (brand === 'none') return { results: [], totalCount: 0 };
    const brandNames = brand?.names;
    let matchedBrands = brand?.matched;
    // Around a point, the same rule runs inside the one query: whole-name
    // matches if there are any, otherwise names starting with the value.
    const brandKeyValue = brand_name ? brandKey(brand_name) : '';
    const brandPrefixNearby = !!brand_name && hasCoords(latitude, longitude) && !namePrefixNearby
      && brandKeyValue.length >= BRAND_PREFIX_MIN_LENGTH;
    const brandExactSql = `${brandKeySql('brand.names.primary')} = @brand_key`;
    // 0: the whole name, 1: the value then more words, 2: the value then more letters.
    const brandRankSql = `CASE WHEN ${brandExactSql} THEN 0 WHEN STARTS_WITH(${brandKeySql('brand.names.primary')}, CONCAT(@brand_key, ' ')) THEN 1 ELSE 2 END`;
    if (placeSrc.isCountryMirror && country) {
      const brandTable = placeBrandTable();
      if (brandTable && (brand_name || brand_wikidata)) {
        placeSrc.table = brandTable;
        readsBrandTable = true;
        if (brand_name) {
          narrowClauses.push(brandNames ? `brand_name IN UNNEST(@brand_names)` : `brand_name = @brand_name`);
        } else {
          const names = await this.lookupFilterIndex(country, 'brand_wikidata', [brand_wikidata!]);
          if (names) {
            const narrowing = BigQueryService.narrowing(names.values());
            if (narrowing.values.length === 0 && !narrowing.includeNull) return { results: [], totalCount: 0 };
            narrowClauses.push(BigQueryService.narrowingSql('brand_name', 'narrow_brand_names', narrowing));
            if (narrowing.values.length) params.narrow_brand_names = narrowing.values;
          }
        }
      }
      if (taxonomy && taxonomy.length > 0) {
        const basics = await this.lookupFilterIndex(country, 'taxonomy', taxonomy);
        if (basics) {
          const narrowing = BigQueryService.narrowing(basics.values());
          if (narrowing.values.length === 0 && !narrowing.includeNull) return { results: [], totalCount: 0 };
          narrowClauses.push(BigQueryService.narrowingSql('basic_category', 'narrow_taxonomy_basics', narrowing));
          if (narrowing.values.length) params.narrow_taxonomy_basics = narrowing.values;
        }
      }
      // The categories filter also matches basic_category itself, and the
      // legacy categories column while a table still has one; with that
      // column present the basic category says nothing certain, so no narrowing.
      if (categories && categories.length > 0 && !hasCategoriesColumn) {
        const basics = await this.lookupFilterIndex(country, 'taxonomy', categories);
        if (basics) {
          const narrowing = BigQueryService.narrowing(basics.values(), categories);
          narrowClauses.push(BigQueryService.narrowingSql('basic_category', 'narrow_category_basics', narrowing));
          if (narrowing.values.length) params.narrow_category_basics = narrowing.values;
        }
      }
    }

    const namePrefix = name_prefix ? normaliseNamePrefix(name_prefix) : undefined;

    // Country-level name_prefix reads the name-token copy of the mirror, pruned
    // to the words in the prefix's range (see placeNameTokenTable above). A place
    // appears once per word there, so one row per id is kept before counting and
    // paging. The full name_prefix predicate below still decides what matches,
    // so the results are the same as reading the mirror. A brand query keeps the
    // brand table, which is smaller still.
    let fromSql = `\`${placeSrc.table}\``;
    const tokenTable = placeNameTokenTable();
    if (placeSrc.isCountryMirror && country && namePrefix && tokenTable && !readsBrandTable) {
      const range = namePrefixTokenRange(namePrefix);
      let tokenSql: string;
      if ('token' in range) {
        tokenSql = `name_token = @name_token`;
        params.name_token = range.token;
      } else {
        tokenSql = `name_token >= @name_token_lo${range.hi ? ' AND name_token < @name_token_hi' : ''} AND STARTS_WITH(name_token, @name_token_lo)`;
        params.name_token_lo = range.lo;
        if (range.hi) params.name_token_hi = range.hi;
      }
      fromSql = `(SELECT * EXCEPT(name_token) FROM \`${tokenTable}\` WHERE country = @country AND ${tokenSql} QUALIFY ROW_NUMBER() OVER (PARTITION BY id) = 1)`;
    }

    // Base query and distance calculation if latitude and longitude are provided
    queryParts.push(`-- Overture Maps API: Get places nearby \n`);
    if (namePrefixNearby) {
      // Counts only the rows QUALIFY keeps (see below).
      const rank = BigQueryService.namePrefixRankSql();
      queryParts.push(`SELECT *, IF(MIN(${rank}) OVER() = 2, COUNT(*) OVER(), COUNTIF(${rank} < 2) OVER()) AS total_count`);
    } else if (brandPrefixNearby) {
      // Counts only the rows QUALIFY keeps (see below).
      const r = brandRankSql;
      queryParts.push(`SELECT *, IF(COUNTIF(${r} = 0) OVER() > 0, COUNTIF(${r} = 0) OVER(), IF(COUNTIF(${r} = 1) OVER() > 0, COUNTIF(${r} = 1) OVER(), COUNT(*) OVER())) AS total_count, MIN(${r}) OVER() AS brand_match_rank`);
    } else {
      queryParts.push(`SELECT *, COUNT(*) OVER() AS total_count`);
    }

    if (hasCoords(latitude, longitude)) {
      queryParts.push(`, ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance`);
      params.latitude = latitude;
      params.longitude = longitude;
    }

    queryParts.push(`FROM ${fromSql}`);

    // Conditional filters
    let whereClauses: string[] = [];

    if (hasCoords(latitude, longitude) && radius) {
      whereClauses.push(`ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);
      params.radius = radius;
    }

    if (brand_wikidata) {
      whereClauses.push(`brand.wikidata = @brand_wikidata`);
      params.brand_wikidata = brand_wikidata;
    }
    if (brand_name) {
      const key = brandKey(brand_name);
      if (brandNames) {
        whereClauses.push(`brand.names.primary IN UNNEST(@brand_names)`);
        params.brand_names = brandNames;
      } else if (hasCoords(latitude, longitude) && key) {
        // Around a point the place table is pruned by geometry and the brand
        // column is read for the results anyway, so comparing keys costs
        // nothing extra. Country-level queries must not do this: a function of
        // brand_name stops the brand table's clustering from pruning.
        whereClauses.push(brandPrefixNearby ? `STARTS_WITH(${brandKeySql('brand.names.primary')}, @brand_key)` : brandExactSql);
        params.brand_key = key;
      } else {
        whereClauses.push(`brand.names.primary = @brand_name`);
        params.brand_name = brand_name;
      }
    }

    if (name) {
      // Additive filter on the place's own name, not a standalone text search:
      // always paired with the radius or country predicate. The SQL depends on
      // which table is being read (see placeSource()).
      whereClauses.push(placeSrc.nameSql);
      params.name = foldName(name);
      if (nameLookupNearby) {
        const words = nameWords(name);
        params.name_words = words;
        // No letters or digits at all: a compact value no place's words can join to.
        params.name_compact = words.length ? words.join('') : params.name;
        params.name_noise = NAME_NOISE_WORDS;
      }
    }

    if (namePrefix) {
      whereClauses.push(placeSrc.namePrefixSql);
      params.name_prefix = namePrefix;
      if (namePrefixNearby) {
        const { complete, last } = namePrefixWords(name_prefix!);
        // BigQuery cannot type an empty array parameter, so no complete words is sent as [''].
        params.name_prefix_words = complete.length ? complete : [''];
        params.name_prefix_has_words = complete.length > 0;
        params.name_prefix_last = last;
        params.name_noise = NAME_NOISE_WORDS;
      }
    }

    if (country) {
      whereClauses.push(placeSrc.countrySql);
      params.country = country;
    }
    // Straight after the country predicate: these are on clustered columns.
    whereClauses.push(...narrowClauses);

    if (categories && categories.length > 0) {
      whereClauses.push(this.categoryFilterSql(hasCategoriesColumn));
      params.categories = categories;
    }

    if (taxonomy && taxonomy.length > 0) {
      whereClauses.push(this.taxonomyFilterSql());
      params.taxonomy = taxonomy;
    }

    if (operating_status) {
      whereClauses.push(`operating_status = @operating_status`);
      params.operating_status = operating_status;
    }

    if (min_confidence) {
      whereClauses.push(`confidence >= @min_confidence`);
      params.min_confidence = min_confidence;
    }

    if (source) {
      // Filter for at least one sources element with matching dataset
      whereClauses.push(`EXISTS (SELECT 1 FROM UNNEST(sources) AS s WHERE s.dataset = @source)`);
      params.source = source;
    }

    if (has_contact && has_contact.length > 0) {
      const contactSql = this.contactPresenceSql(has_contact);
      if (contactSql) whereClauses.push(contactSql);
    }

    // Combine where clauses
    if (whereClauses.length > 0) {
      queryParts.push(`WHERE ${whereClauses.join(' AND ')}`);
    }

    // A type-ahead place that skips the last word ("marios down" finding
    // Mario's) is only a fallback: it is kept when nothing matches every
    // word, so "la casa" lists La Casa and not every place whose name has "la".
    if (namePrefixNearby) {
      const rank = BigQueryService.namePrefixRankSql();
      queryParts.push(`QUALIFY ${rank} < 2 OR MIN(${rank}) OVER() = 2`);
    }
    // A brand whose whole name matches keeps only those places; the brands
    // that merely start with the value are the fallback when none does,
    // whole-word starts before the rest (see brandRankSql).
    if (brandPrefixNearby) {
      queryParts.push(`QUALIFY ${brandRankSql} = MIN(${brandRankSql}) OVER()`);
    }

    // Order by distance if latitude and longitude are provided; the id
    // tiebreaker (and the id-only ordering for country queries) is applied
    // only when paginating, so pages are deterministic without changing
    // existing unpaginated behaviour.
    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (nameLookupNearby) {
      queryParts.push(`ORDER BY ${BigQueryService.nameRankSql()}, ext_distance, id`);
    } else if (namePrefixNearby) {
      queryParts.push(`ORDER BY ${BigQueryService.namePrefixRankSql()}, ext_distance, id`);
    } else if (hasCoords(latitude, longitude)) {
      queryParts.push(`ORDER BY ext_distance, id`);
    } else {
      queryParts.push(`ORDER BY id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    this.logger.debug(`Running query: ${query}`);

    const { rows } = await this.runQuery(query, params);
    const results = rows.map((row: any) => parsePlaceRow(row));
    if (brandPrefixNearby && rows.length > 0 && Number(rows[0].brand_match_rank) > 0) {
      // The start-of-name fallback ran: say which brands this page holds.
      matchedBrands = [...new Set(results.map((p: any) => p.brand?.names?.primary).filter((n: any): n is string => !!n))]
        .slice(0, BRAND_PREFIX_MAX_BRANDS);
    }
    return {
      results,
      totalCount: this.extractTotalCount(rows),
      ...(matchedBrands?.length ? { matchedBrands } : {}),
    };
  }



  async getBuildingsNearby(
    latitude: number,
    longitude: number,
    radius: number = 1000,
    limit?: number,
    page: number = 0
  ): Promise<{ results: Building[]; totalCount: number }> {

    let queryParts: string[] = [];
    const params: any = { latitude, longitude, radius };
    const source = this.buildingSource(latitude, longitude, radius, params);

    queryParts.push(
      `-- Overture Maps API: Get Buildings Nearby
    -- Single statement (no DECLARE) so BigQuery can serve identical repeat queries
    -- from its free results cache. ST_Buffer is inlined; the 'geometry' clustering
    -- is still pruned and the result set is unchanged.
SELECT
  *, COUNT(*) OVER() AS total_count
 ,ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance
 ,ST_Area(geometry) AS footprint_area_m2
FROM
  \`${source.table}\` AS s
WHERE ${source.cellSql}ST_WITHIN(s.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius)) and ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);

    // Order by distance if latitude and longitude are provided
    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (hasCoords(latitude, longitude)) {
      queryParts.push(`ORDER BY ext_distance, id`);
    } else {
      queryParts.push(`ORDER BY id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    const { rows } = await this.runQuery(query, params);
    return {
      results: rows.map((row: any) => parseBuildingRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }

  applyMaxLimit(limit: number): number {
    return Math.min(limit, MAX_LIMIT);
  }

  getDefaultLabels(): any {

    const labels: any = {
      "product": "overture-maps-api",
      "env": process.env.ENV
    }
    // Tag the BigQuery job with the API request id so INFORMATION_SCHEMA.JOBS can be
    // reconciled against the usage table. UUIDs satisfy BigQuery's label-value rules
    // ([a-z0-9_-], <=63 chars); guard anyway in case the format ever changes.
    const requestId = currentRequestId();
    if (requestId && /^[a-z0-9_-]{1,63}$/.test(requestId)) {
      labels.request_id = requestId;
    }
    return labels;
  }

  async runQuery(query: string, params?: any, labels: any = {}): Promise<{ rows: any[], statistics: IQueryStatistics }> {

    let start = Date.now()
    const options: any = {
      query: query,
      // Location must match that of the dataset(s) referenced in the query.
      location: 'US',
      labels: { ...labels, ...this.getDefaultLabels() },
    };
    if (params) {
      options.params = params;
    }
    const cap = maxBytesBilled();
    if (cap !== null) {
      options.maximumBytesBilled = String(cap);
    }

    let job: any;
    let rows: any[];
    try {
      // Run the query as a job, and wait for it to finish
      [job] = await this.bigQueryClient.createQueryJob(options);
      [rows] = await job.getQueryResults();
    } catch (err) {
      if (isBytesBilledLimitError(err)) {
        const QueryFirstLine = query.split('\n')[0];
        this.logger.warn(`BigQuery: bytes billed limit (${cap} bytes) stopped a query, not charged. Query Line 1: ${QueryFirstLine}`);
        recordUsageError('bytes_billed_limit_exceeded');
        recordBqJob({
          jobId: job?.id ?? null,
          bytesProcessed: 0,
          bytesBilled: 0,
          costUsd: 0,
          durationMs: Date.now() - start,
          statementType: null,
        });
        throw new BadRequestException(BYTES_BILLED_LIMIT_MESSAGE);
      }
      throw err;
    }
    const [result] = await job.getMetadata();

    const totalBytesProcessed = parseInt(result.statistics.totalBytesProcessed);
    const totalBytesBilled = parseInt(result.statistics.query.totalBytesBilled);

    // BigQuery on-demand analysis list price: US$6.25 per TiB (2^40 bytes).
    // Was US$5 per decimal TB (the pre-July-2023 price), which under-reported
    // cost_usd in usage.api_requests by ~12% until 10 Oct 2026.
    const costPerTiB = 6.25;
    const bytesPerTiB = 2 ** 40;
    const costInUSD = (totalBytesBilled / bytesPerTiB) * costPerTiB;

    const statistics: IQueryStatistics = {
      totalBytesProcessed,
      totalBytesBilled,
      billedAmountInGB: Math.round(totalBytesBilled / 1000000000),
      bytesProcessedInGB: Math.round(totalBytesProcessed / 1000000000),
      durationMs: Date.now() - start,
      costInUSD
    }

    const QueryFirstLine = query.split('\n')[0];
    const warnAt = warnBytesBilled();
    if (warnAt !== null && totalBytesBilled > warnAt) {
      const gib = (n: number) => (n / 2 ** 30).toFixed(1);
      this.logger.warn(
        `BigQuery: large job billed ${gib(totalBytesBilled)} GiB (warn at ${gib(warnAt)} GiB, cap ${cap === null ? 'off' : gib(cap) + ' GiB'}). ` +
        `Request ${currentRequestId() ?? '-'}. Query Line 1: ${QueryFirstLine}`,
      );
    }
    this.logger.log(`BigQuery: Duration: ${statistics.durationMs}ms. Billed ${statistics.billedAmountInGB} GB. USD $$${costInUSD.toFixed(4)}. Query Line 1: ${QueryFirstLine}`);

    // Attribute this job's cost to the current API request for per-customer usage modelling.
    recordBqJob({
      jobId: job.id ?? null,
      bytesProcessed: totalBytesProcessed,
      bytesBilled: totalBytesBilled,
      costUsd: costInUSD,
      durationMs: statistics.durationMs,
      statementType: result.statistics?.query?.statementType ?? null,
    });

    return { rows, statistics };
  }
  async getAddressesNearby(
    latitude: number,
    longitude: number,
    radius: number = 1000,
    limit?: number,
    page: number = 0
  ): Promise<{ results: Address[]; totalCount: number }> {

    let queryParts: string[] = [];
    const params: any = { latitude, longitude, radius };

    queryParts.push(
      `-- Overture Maps API: Get Addresses Nearby
    -- Single statement (no DECLARE) so BigQuery can cache identical repeat queries.
SELECT
  *, COUNT(*) OVER() AS total_count
 ,ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance
FROM
  \`bigquery-public-data.overture_maps.address\` AS s
WHERE ST_WITHIN(s.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius)) and ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);

    // Order by distance if latitude and longitude are provided
    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (hasCoords(latitude, longitude)) {
      queryParts.push(`ORDER BY ext_distance, id`);
    } else {
      queryParts.push(`ORDER BY id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    const { rows } = await this.runQuery(query, params);
    return {
      results: rows.map((row: any) => parseAddressRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }

  async getBaseNearby(
    latitude: number,
    longitude: number,
    radius: number = 1000,
    limit?: number,
    page: number = 0
  ): Promise<{ results: BaseFeature[]; totalCount: number }> {

    let queryParts: string[] = [];
    const params: any = { latitude, longitude, radius };

    queryParts.push(
      `-- Overture Maps API: Get Base Features Nearby (Land Use + Land Cover)
    -- Single statement (no DECLARE) so BigQuery can cache identical repeat queries.
    -- land_use's sources.list.element has extra fields (provider/resource/version)
    -- that land_cover's doesn't, so a bare "sources" UNION ALL fails with
    -- "incompatible types" the moment the two tables' schemas drift apart (this
    -- broke live on 2026-08-25). Rebuild sources to the same fixed shape on both
    -- sides so the union only ever depends on the fields we actually read in
    -- bq-base-row.parser.ts, not on whatever else Overture adds upstream.
WITH combined_base AS (
  SELECT id, geometry, bbox, version,
    STRUCT(ARRAY(
      SELECT AS STRUCT STRUCT(
        entry.element.property AS property,
        entry.element.dataset AS dataset,
        entry.element.record_id AS record_id,
        entry.element.license AS license
      ) AS element
      FROM UNNEST(sources.list) AS entry
    ) AS list) AS sources,
    subtype, class
  FROM \`bigquery-public-data.overture_maps.land_use\`
  UNION ALL
  SELECT id, geometry, bbox, version,
    STRUCT(ARRAY(
      SELECT AS STRUCT STRUCT(
        entry.element.property AS property,
        entry.element.dataset AS dataset,
        entry.element.record_id AS record_id,
        entry.element.license AS license
      ) AS element
      FROM UNNEST(sources.list) AS entry
    ) AS list) AS sources,
    subtype, CAST(NULL as string) as class
  FROM \`bigquery-public-data.overture_maps.land_cover\`
)
SELECT
  *, COUNT(*) OVER() AS total_count
 ,ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance
FROM
  combined_base AS s
WHERE ST_WITHIN(s.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius)) and ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);

    // Order by distance if latitude and longitude are provided
    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (hasCoords(latitude, longitude)) {
      queryParts.push(`ORDER BY ext_distance, id`);
    } else {
      queryParts.push(`ORDER BY id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    const { rows } = await this.runQuery(query, params);
    return {
      results: rows.map((row: any) => parseBaseRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }

  async getTransportationNearby(
    latitude: number,
    longitude: number,
    radius: number = 1000,
    limit?: number,
    page: number = 0
  ): Promise<{ results: TransportationSegment[]; totalCount: number }> {

    let queryParts: string[] = [];
    const params: any = { latitude, longitude, radius };

    queryParts.push(
      `-- Overture Maps API: Get Transportation Segments Nearby
    -- Single statement (no DECLARE) so BigQuery can cache identical repeat queries.
SELECT
  *, COUNT(*) OVER() AS total_count
 ,ST_Distance(geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance
FROM
  \`bigquery-public-data.overture_maps.segment\` AS s
WHERE ST_WITHIN(s.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius)) and ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);

    // Order by distance if latitude and longitude are provided
    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (hasCoords(latitude, longitude)) {
      queryParts.push(`ORDER BY ext_distance, id`);
    } else {
      queryParts.push(`ORDER BY id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    const { rows } = await this.runQuery(query, params);
    return {
      results: rows.map((row: any) => parseTransportationRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }

  async getDivisions(options: {
    latitude?: number;
    longitude?: number;
    radius?: number;
    country?: string;
    name?: string;
    subtypes?: string[];
    adminLevels?: number[];
    bbox?: number[]; // [xmin, ymin, xmax, ymax]
    limit?: number;
    page?: number;
    includeGeometry?: boolean;
  }): Promise<{ results: DivisionArea[]; totalCount: number }> {

    const { latitude, longitude, radius = 1000, country, name, subtypes, adminLevels, bbox, limit, page = 0, includeGeometry = true } = options;

    const hasPoint = latitude !== undefined && longitude !== undefined
      && !Number.isNaN(latitude) && !Number.isNaN(longitude);

    const params: any = {};
    const whereClauses: string[] = [];

    if (hasPoint) {
      whereClauses.push(`ST_WITHIN(s.geometry, ST_Buffer(ST_GeogPoint(@longitude, @latitude), @radius)) AND ST_DWithin(s.geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);
      params.latitude = latitude;
      params.longitude = longitude;
      params.radius = radius;
    }
    if (country) {
      whereClauses.push(`s.country = @country`);
      params.country = country;
    }
    if (name) {
      // Substring match on primary / English common name, or an exact ID match,
      // mirroring a typical admin-area search box.
      whereClauses.push(`(
        LOWER(s.names.primary) LIKE @name_like
        OR EXISTS(SELECT 1 FROM UNNEST(s.names.common.key_value) AS kv WHERE kv.key = 'en' AND LOWER(kv.value) LIKE @name_like)
        OR s.id = @name_exact
      )`);
      params.name_like = `%${name.toLowerCase()}%`;
      params.name_exact = name;
    }
    if (subtypes && subtypes.length > 0) {
      whereClauses.push(`s.subtype IN UNNEST(@subtypes)`);
      params.subtypes = subtypes;
    }
    if (adminLevels && adminLevels.length > 0) {
      whereClauses.push(`s.admin_level IN UNNEST(@admin_levels)`);
      params.admin_levels = adminLevels;
    }
    if (bbox && bbox.length === 4) {
      // Intersection test against the precomputed bbox columns — far cheaper
      // than ST_Intersects on the polygon geometry.
      whereClauses.push(`s.bbox.xmin <= @bbox_xmax AND s.bbox.xmax >= @bbox_xmin AND s.bbox.ymin <= @bbox_ymax AND s.bbox.ymax >= @bbox_ymin`);
      [params.bbox_xmin, params.bbox_ymin, params.bbox_xmax, params.bbox_ymax] = bbox;
    }

    if (whereClauses.length === 0) {
      // DTO validation requires at least one narrowing filter; guard against a
      // full-table scan if this is ever called directly without one.
      throw new Error('getDivisions requires at least one filter (point, country, name or bbox)');
    }

    let queryParts: string[] = [];
    queryParts.push(
      `-- Overture Maps API: Get Division Areas
    -- Single statement (no DECLARE) so BigQuery can cache identical repeat queries.
    -- Excluding geometry skips the by-far-largest column, so search-style queries scan ~99% less.
SELECT
  ${includeGeometry ? '*' : '* EXCEPT (geometry)'}, COUNT(*) OVER() AS total_count
 ${hasPoint ? ',ST_Distance(s.geometry, ST_GeogPoint(@longitude, @latitude)) AS ext_distance' : ''}
FROM
  \`bigquery-public-data.overture_maps.division_area\` AS s
WHERE ${whereClauses.join('\n  AND ')}`);

    // Always deterministic: the id tiebreaker guarantees stable, disjoint
    // pages regardless of which page a client requests first.
    if (hasPoint) {
      queryParts.push(`ORDER BY ext_distance, s.id`);
    } else {
      queryParts.push(`ORDER BY s.id`);
    }

    this.applyPagination(queryParts, params, limit, page);

    // Finalize the query
    const query = queryParts.join(' ') + ';';

    const { rows } = await this.runQuery(query, params);
    return {
      results: rows.map((row: any) => parseDivisionRow(row)),
      totalCount: this.extractTotalCount(rows),
    };
  }

  async getDivisionById(id: string): Promise<DivisionArea | null> {
    const byIdQuery = (table: string) => `-- Overture Maps API: Get Division Area by ID
SELECT
  *
FROM
  \`${table}\` AS s
WHERE s.id = @id
LIMIT 1;`;

    const table = divisionAreaTable();
    let { rows } = await this.runQuery(byIdQuery(table), { id });

    // The mirror is rebuilt monthly, so for up to a few weeks after an Overture
    // release it can lag the public table. An id the public table has (e.g. one
    // returned by /divisions search) must never 404 because of that lag: on a
    // miss, look it up in the public table. Costs the old ~9 GiB only for ids
    // the mirror lacks, which are new or genuinely unknown.
    if (!rows.length && table !== PUBLIC_DIVISION_AREA_TABLE) {
      ({ rows } = await this.runQuery(byIdQuery(PUBLIC_DIVISION_AREA_TABLE), { id }));
    }
    if (!rows.length) return null;

    const division = parseDivisionRow(rows[0]);

    // Upstream data gap (github.com/OvertureMaps/data/issues/540): a handful
    // of country-level land records have NULL geometry in the BigQuery mirror
    // (e.g. Russia, Australia) while their maritime sibling (land + territorial
    // waters, same division_id) is intact. Fall back to the sibling's geometry
    // so clients always get a boundary, flagged via ext_geometry_source.
    if (!division.geometry && rows[0].division_id) {
      const fallbackQuery = `-- Overture Maps API: Get Division Area geometry fallback (sibling area)
SELECT
  *
FROM
  \`bigquery-public-data.overture_maps.division_area\` AS s
WHERE s.division_id = @division_id
  AND s.id != @id
  AND s.geometry IS NOT NULL
ORDER BY s.is_land DESC
LIMIT 1;`;
      const { rows: fallbackRows } = await this.runQuery(fallbackQuery, { division_id: rows[0].division_id, id });
      if (fallbackRows.length) {
        const sibling = parseDivisionRow(fallbackRows[0]);
        division.geometry = sibling.geometry;
        division.bbox = division.bbox ?? sibling.bbox;
        division.ext_geometry_source = sibling.class ?? 'sibling_area';
      }
    }

    return division;
  }
  // Country predicate against the raw Overture schema (first address's country).
  private static readonly COUNTRY_FROM_ADDRESSES_SQL = `addresses.list[OFFSET(0)].element.country = @country`;

  /**
   * Which building table a radius query reads, and the predicate that names
   * its grid cells. With no grid table the plain mirror is read. A search
   * area too wide for a cell list reads the grid table with no cell
   * predicate, which is still correct, so the grid table can stand alone.
   * `params` gains `building_cells` when the predicate is used.
   */
  private buildingSource(latitude: number, longitude: number, radius: number, params: any, column = 'cell'): { table: string; cellSql: string } {
    const grid = buildingGridTable();
    if (!grid) return { table: BUILDING_TABLE, cellSql: '' };
    const cells = buildingCellsForCircle(latitude, longitude, radius);
    if (!cells) return { table: grid, cellSql: '' };
    params.building_cells = cells;
    return { table: grid, cellSql: `${column} IN UNNEST(@building_cells) AND ` };
  }

  private filterIndexCache = new Map<string, { narrow: (string | null)[]; at: number }>();

  /**
   * What the filter index holds for some values in one country: for
   * `taxonomy`, the basic categories each value occurs in; for
   * `brand_wikidata`, the brand names it goes by; for `brand_name_key`, the
   * stored brand names with that brandKey(). A value the index does not
   * have maps to an empty list: no place in that country carries it.
   * Returns null when there is no index or it cannot be read, and the caller
   * then runs the query without narrowing.
   */
  private brandResolveCache = new Map<string, { value: Exclude<BrandResolution, undefined> | null; at: number }>();

  /**
   * Resolves a country-level brand_name through the filter index's
   * brand_name_key rows (see brandKey): the stored names whose key equals the
   * value's, or if there are none, the names of the biggest brands whose key
   * starts with it (BRAND_PREFIX_MIN_LENGTH, BRAND_PREFIX_MAX_BRANDS). 'none'
   * when neither finds a brand. undefined, so the caller matches the value
   * exactly as before, when there is no index, the lookup fails, the value has
   * no letters or digits, or the index holds no brand keys for the country
   * (an index built before brand keys existed must not hide every brand).
   * One small query per country and value, remembered like other lookups.
   */
  async resolveBrandNames(country: string, brand_name: string): Promise<BrandResolution> {
    const key = brandKey(brand_name);
    const table = placeFilterIndexTable();
    if (!key || !table || !country) return undefined;
    const cacheKey = `${country}|${key}`;
    const now = Date.now();
    const hit = this.brandResolveCache.get(cacheKey);
    if (hit && now - hit.at < FILTER_INDEX_TTL_MS) return hit.value ?? undefined;
    const prefix = key.length >= BRAND_PREFIX_MIN_LENGTH;
    let row: any;
    try {
      const { rows } = await this.runQuery(
        `-- Overture Maps API: Get filter index brands\n` +
          `SELECT COUNT(*) AS keys_in_country, ` +
          `ARRAY_AGG(IF(value = @brand_key, narrow, NULL) IGNORE NULLS) AS exact` +
          (prefix ? `, ARRAY_AGG(IF(STARTS_WITH(value, @brand_key), STRUCT(value, narrow, places), NULL) IGNORE NULLS ORDER BY places DESC LIMIT 200) AS matches` : '') +
          ` FROM \`${table}\` WHERE country = @country AND kind = 'brand_name_key';`,
        { country, brand_key: key },
      );
      row = rows[0] ?? {};
    } catch (error) {
      this.logger.warn(`Brand lookup failed, matching brand_name exactly: ${error.message}`);
      return undefined;
    }
    let value: Exclude<BrandResolution, undefined> | null;
    const exact = [...new Set<string>((row.exact ?? []).filter((n: any) => !!n))];
    if (!Number(row.keys_in_country)) {
      value = null;
    } else if (exact.length) {
      value = { names: exact };
    } else if (prefix && row.matches?.length) {
      const wholeWords = row.matches.filter((m: any) => String(m?.value).startsWith(`${key} `));
      const brands = new Map<string, { names: Set<string>; places: number }>();
      for (const m of wholeWords.length ? wholeWords : row.matches) {
        if (!m?.narrow) continue;
        const b = brands.get(m.value) ?? { names: new Set<string>(), places: 0 };
        b.names.add(m.narrow);
        b.places += Number(m.places) || 0;
        brands.set(m.value, b);
      }
      const names = [...brands.values()]
        .sort((a, b) => b.places - a.places)
        .slice(0, BRAND_PREFIX_MAX_BRANDS)
        .flatMap((b) => [...b.names]);
      value = names.length ? { names, matched: names } : 'none';
    } else {
      value = 'none';
    }
    if (this.brandResolveCache.size > FILTER_INDEX_MAX_ENTRIES) this.brandResolveCache.clear();
    this.brandResolveCache.set(cacheKey, { value, at: now });
    return value ?? undefined;
  }

  async lookupFilterIndex(country: string, kind: 'taxonomy' | 'brand_wikidata' | 'brand_name_key', values: string[]): Promise<Map<string, (string | null)[]> | null> {
    const table = placeFilterIndexTable();
    if (!table || !country || values.length === 0) return null;
    const now = Date.now();
    const found = new Map<string, (string | null)[]>();
    const missing: string[] = [];
    for (const value of new Set(values)) {
      const hit = this.filterIndexCache.get(`${country}|${kind}|${value}`);
      if (hit && now - hit.at < FILTER_INDEX_TTL_MS) found.set(value, hit.narrow);
      else missing.push(value);
    }
    if (missing.length === 0) return found;
    try {
      const { rows } = await this.runQuery(
        `-- Overture Maps API: Get filter index\n` +
          `SELECT value, narrow FROM \`${table}\` WHERE country = @country AND kind = @kind AND value IN UNNEST(@values) GROUP BY value, narrow;`,
        { country, kind, values: missing },
      );
      for (const value of missing) found.set(value, []);
      for (const row of rows) found.get(row.value)?.push(row.narrow ?? null);
      if (this.filterIndexCache.size > FILTER_INDEX_MAX_ENTRIES) this.filterIndexCache.clear();
      for (const value of missing) this.filterIndexCache.set(`${country}|${kind}|${value}`, { narrow: found.get(value)!, at: now });
      return found;
    } catch (error) {
      this.logger.warn(`Filter index lookup failed, running without narrowing: ${error.message}`);
      return null;
    }
  }

  private static narrowing(lists: Iterable<(string | null)[]>, extra: string[] = []): Narrowing {
    const values = new Set<string>(extra);
    let includeNull = false;
    for (const list of lists) {
      for (const item of list) {
        if (item === null) includeNull = true;
        else values.add(item);
      }
    }
    return { values: [...values], includeNull };
  }

  /** SQL that keeps rows whose `column` is one of the narrowing's values. */
  private static narrowingSql(column: string, param: string, narrowing: Narrowing): string {
    // An empty array parameter has no type BigQuery can infer, so it is never sent.
    if (narrowing.values.length === 0) return `${column} IS NULL`;
    return narrowing.includeNull ? `(${column} IN UNNEST(@${param}) OR ${column} IS NULL)` : `${column} IN UNNEST(@${param})`;
  }

  /**
   * Which place table a query should read, with the country and name
   * predicates spelt for that table's columns.
   *
   * Radius queries (lat/lng present) read PLACE_TABLE, clustered by geometry.
   * Country-level queries (no lat/lng) read PLACE_COUNTRY_TABLE when it is
   * configured: the same rows plus a top-level `country` cluster column and a
   * pre-folded `name_folded` (lower case, no accents), so the predicates become
   * plain comparisons on top-level columns, pruned by the clustered country,
   * instead of struct digs and folding every name over 45GB. When the
   * mirror is not configured the raw-schema predicates are used unchanged.
   */
  private placeSource(hasLatLng: boolean): { table: string; isCountryMirror: boolean; countrySql: string; nameSql: string; namePrefixSql: string } {
    // @name arrives folded (foldName), so each side compares folded text.
    const commonNameSql = `EXISTS (SELECT 1 FROM UNNEST(names.common.key_value) AS common_name WHERE ${foldNameSql('common_name.value')} = @name)`;
    const countryTable = placeCountryTable();
    if (!hasLatLng && countryTable) {
      return {
        table: countryTable,
        isCountryMirror: true,
        countrySql: `country = @country`,
        nameSql: `(name_folded = @name OR ${commonNameSql})`,
        namePrefixSql: BigQueryService.namePrefixSql('name_folded'),
      };
    }
    return {
      table: placeTable(),
      isCountryMirror: false,
      countrySql: BigQueryService.COUNTRY_FROM_ADDRESSES_SQL,
      // Matches names.primary or any localized value in names.common. names.common
      // is a MAP<string,string> and comes through BigQuery as
      // STRUCT<key_value ARRAY<STRUCT<key,value>>>, so it is unnested via
      // .key_value rather than .list. UNNEST of a NULL array yields zero rows.
      // Around a point the primary name also matches by its words (nameWords).
      nameSql: hasLatLng
        ? `(${foldNameSql('names.primary')} = @name OR ${commonNameSql} OR ${BigQueryService.nameWordsMatchSql()})`
        : `(${foldNameSql('names.primary')} = @name OR ${commonNameSql})`,
      // Around a point the primary name also matches by its words (namePrefixWords).
      namePrefixSql: hasLatLng
        ? `(${BigQueryService.namePrefixSql(foldNameSql('names.primary'))} OR ${BigQueryService.namePrefixWordsMatchSql()})`
        : BigQueryService.namePrefixSql(foldNameSql('names.primary')),
    };
  }

  /**
   * Type-ahead by words: every complete word of the prefix is one of the name's
   * words, and the last (half-typed) word starts one of them. The last word may
   * miss when at least one complete word matched. All values are parameters.
   */
  private static namePrefixWordsMatchSql(): string {
    const words = nameWordsSql('names.primary');
    return `((SELECT LOGICAL_AND(qw = '' OR qw IN UNNEST(${words})) FROM UNNEST(@name_prefix_words) AS qw) AND (@name_prefix_has_words OR ${BigQueryService.namePrefixLastMatchSql()}))`;
  }

  /** The prefix's last word starts one of the name's words. */
  private static namePrefixLastMatchSql(): string {
    return `(@name_prefix_last != '' AND EXISTS (SELECT 1 FROM UNNEST(${nameWordsSql('names.primary')}) AS nw WHERE STARTS_WITH(nw, @name_prefix_last)))`;
  }

  /** Best type-ahead match first: the name or a word starts with the prefix as typed, then every word matches, then the last word was left out. */
  private static namePrefixRankSql(): string {
    return `CASE WHEN ${BigQueryService.namePrefixSql(foldNameSql('names.primary'))} THEN 0 WHEN ${BigQueryService.namePrefixLastMatchSql()} THEN 1 ELSE 2 END`;
  }

  /**
   * The primary name has every word of @name_words, or its words joined
   * together equal @name_compact. Both come from nameWords(), so user input is
   * always a parameter.
   */
  private static nameWordsMatchSql(): string {
    const words = nameWordsSql('names.primary');
    return `(ARRAY_TO_STRING(${words}, '') = @name_compact OR (SELECT LOGICAL_AND(qw IN UNNEST(${words})) FROM UNNEST(@name_words) AS qw))`;
  }

  /** Best name match first: the exact folded name, then the same words joined, then every word present. */
  private static nameRankSql(): string {
    const exact = `${foldNameSql('names.primary')} = @name`;
    return `CASE WHEN ${exact} THEN 0 WHEN ARRAY_TO_STRING(${nameWordsSql('names.primary')}, '') = @name_compact THEN 1 ELSE 2 END`;
  }

  /**
   * Type-ahead match on the primary name: the name starts with the prefix, or
   * one of its words does. @name_prefix is already folded (normaliseNamePrefix)
   * and `foldedNameExpr` is the folded name. Plain string functions rather than
   * a regex, so user input needs no escaping.
   */
  private static namePrefixSql(foldedNameExpr: string): string {
    return `(STARTS_WITH(${foldedNameExpr}, @name_prefix) OR STRPOS(${foldedNameExpr}, CONCAT(' ', @name_prefix)) > 0)`;
  }

  private buildWhereClauses({
    country,
    latitude,
    longitude,
    radius,
    brand_wikidata,
    brand_name,
    categories,
    min_confidence,
    require_wikidata,
    hasCategoriesColumn = true,
    params,
    countrySql = BigQueryService.COUNTRY_FROM_ADDRESSES_SQL,
  }: {
    country?: string;
    latitude?: number;
    longitude?: number;
    radius?: number;
    brand_wikidata?: string;
    brand_name?: string;
    categories?: string[];
    min_confidence?: number;
    require_wikidata?: boolean;
    hasCategoriesColumn?: boolean;
    params: any;
    // Country predicate for the table being read; see placeSource().
    countrySql?: string;
  }): string[] {
    const whereClauses: string[] = [];

    if (hasCoords(latitude, longitude) && radius) {
      whereClauses.push(`ST_DWithin(geometry, ST_GeogPoint(@longitude, @latitude), @radius)`);
      params.latitude = latitude;
      params.longitude = longitude;
      params.radius = radius;
    }
    if (country) {
      whereClauses.push(countrySql);
      params.country = country;
    }
    if (brand_wikidata) {
      whereClauses.push(`brand.wikidata = @brand_wikidata`);
      params.brand_wikidata = brand_wikidata;
    }
    if (brand_name) {
      whereClauses.push(`brand.names.primary = @brand_name`);
      params.brand_name = brand_name;
    }
    if (categories && categories.length > 0) {
      whereClauses.push(this.categoryFilterSql(hasCategoriesColumn));
      params.categories = categories;
    }
    if (min_confidence !== undefined) {
      whereClauses.push(`confidence >= @min_confidence`);
      params.min_confidence = min_confidence;
    }
    if (require_wikidata) {
      whereClauses.push(`brand.wikidata IS NOT NULL`);
    }

    return whereClauses;
  }

}