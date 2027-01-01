/**
 * Decides whether the API's own tables need rebuilding from Google's public
 * copy of Overture, and checks afterwards that they caught up.
 *
 * Overture's release day moves (the third or fourth Wednesday) and Google's
 * copy follows some days later, so a rebuild on a fixed date can run just
 * before the new data lands and serve the old release for another month.
 * .github/workflows/data-refresh.yml runs this every day instead. It reads
 * metadata only, so a day with nothing new costs nothing.
 *
 *   npm run etl:data-release              decide, and write the job outputs
 *   npm run etl:data-release -- --force   rebuild everything regardless
 *   npm run etl:data-release -- --verify  fail unless our tables match Google's
 */
import { BigQuery } from '@google-cloud/bigquery';
import { appendFileSync } from 'fs';

const CATALOG = 'https://stac.overturemaps.org';
const DAY = 24 * 60 * 60 * 1000;
/** Google replaces its tables one after another; leave it time to finish. */
const SETTLE = DAY / 24;
/** After this long, a copy that matches no published release needs a person. */
const UNMATCHED_LIMIT = 3 * DAY;
/** A touched table with unchanged counts is rebuilt at most this often: the building rebuild reads about 1.6 TiB. */
const SAME_COUNT_INTERVAL = 7 * DAY;

export const TABLES = {
  places: { source: 'place', served: 'place' },
  buildings: { source: 'building', served: 'building_by_cell' },
  divisions: { source: 'division_area', served: 'division_area' },
} as const;
export type Part = keyof typeof TABLES;
const PARTS = Object.keys(TABLES) as Part[];

export type SourceState = Record<Part, { rows: number; modified: number }>;
export type ServedState = Record<
  Part,
  { rows: number; created: number } | null
>;
export type ReleaseCounts = {
  release: string;
  places: number;
  buildings: number;
};

export type Decision = {
  release: string | null;
  rebuild: Record<Part, boolean>;
  reason: string;
  /** Something a person has to look at; the job fails. */
  problem: boolean;
};

const NONE: Record<Part, boolean> = {
  places: false,
  buildings: false,
  divisions: false,
};

export function decide(
  source: SourceState,
  served: ServedState,
  releases: ReleaseCounts[],
  now: number,
  force = false,
): Decision {
  const newest = Math.max(...PARTS.map((p) => source[p].modified));
  const matches = releases.filter(
    (r) =>
      r.places === source.places.rows && r.buildings === source.buildings.rows,
  );
  if (now - newest < SETTLE) {
    return {
      release: null,
      rebuild: NONE,
      reason:
        "Google's copy changed within the last hour. Waiting for it to settle.",
      problem: false,
    };
  }
  if (matches.length !== 1) {
    const overdue = now - newest > UNMATCHED_LIMIT;
    return {
      release: null,
      rebuild: NONE,
      reason: `Google's copy matches ${matches.length} published Overture releases, so it may be part way through an update. Not rebuilding.`,
      problem: overdue || force,
    };
  }
  const { release } = matches[0];
  const rebuild = { ...NONE };
  for (const part of PARTS) {
    const ours = served[part];
    rebuild[part] =
      force ||
      !ours ||
      ours.rows !== source[part].rows ||
      (ours.created < source[part].modified &&
        now - ours.created > SAME_COUNT_INTERVAL);
  }
  const behind = PARTS.filter((p) => rebuild[p]);
  return {
    release,
    rebuild,
    reason: behind.length
      ? `Rebuilding ${behind.join(', ')} from ${release}.`
      : `Already serving ${release}. Nothing to do.`,
    problem: false,
  };
}

/**
 * Whether the country, brand and name tables need rebuilding: always after the
 * place mirror, and also when an earlier run stopped before finishing them.
 * place_name_tokens is the last one built, so its age stands for all of them.
 */
export function derivedStale(
  rebuildPlaces: boolean,
  placeCreated: number | null,
  lastDerivedCreated: number | null,
): boolean {
  return (
    rebuildPlaces ||
    placeCreated === null ||
    lastDerivedCreated === null ||
    lastDerivedCreated < placeCreated
  );
}

/** Parts whose row counts differ from Google's. */
export function mismatches(source: SourceState, served: ServedState): Part[] {
  return PARTS.filter((p) => served[p]?.rows !== source[p].rows);
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
}

async function publishedReleases(): Promise<ReleaseCounts[]> {
  const catalog = await getJson(`${CATALOG}/catalog.json`);
  const names: string[] = (catalog.links ?? [])
    .filter((l: any) => l.rel === 'child')
    .map((l: any) => String(l.href).split('/').slice(-2)[0])
    .filter((n: string) => /^\d{4}-\d{2}-\d{2}\.\d+$/.test(n));
  if (!names.length) throw new Error("Overture's catalogue lists no releases");
  const rows = async (release: string, path: string) => {
    const n = Number(
      (await getJson(`${CATALOG}/${release}/${path}/collection.json`))[
        'table:row_count'
      ],
    );
    if (!Number.isSafeInteger(n) || n <= 0)
      throw new Error(`${release} ${path} gave no row count`);
    return n;
  };
  return Promise.all(
    names.map(async (release) => ({
      release,
      places: await rows(release, 'places/place'),
      buildings: await rows(release, 'buildings/building'),
    })),
  );
}

async function tableState(
  bigquery: BigQuery,
  projectId: string,
  dataset: string,
  table: string,
) {
  const [m] = await bigquery
    .dataset(dataset, { projectId })
    .table(table)
    .getMetadata();
  return {
    rows: Number(m.numRows),
    created: Number(m.creationTime),
    modified: Number(m.lastModifiedTime),
  };
}

const orMissing = (error: any): null => {
  if (error?.code === 404) return null;
  throw error;
};

async function main() {
  const project = process.env.BIGQUERY_PROJECT_ID;
  if (!project) throw new Error('BIGQUERY_PROJECT_ID is not set');
  const bigquery = new BigQuery({ projectId: project });
  const source = {} as SourceState;
  const served = {} as ServedState;
  for (const part of PARTS) {
    source[part] = await tableState(
      bigquery,
      'bigquery-public-data',
      'overture_maps',
      TABLES[part].source,
    );
    served[part] = await tableState(
      bigquery,
      project,
      'overture',
      TABLES[part].served,
    ).catch(orMissing);
    console.log(
      `${part}: Google ${source[part].rows}, ours ${served[part]?.rows ?? 'missing'}`,
    );
  }

  const tokens = await tableState(
    bigquery,
    project,
    'overture',
    'place_name_tokens',
  ).catch(orMissing);
  const placeCreated = served.places?.created ?? null;

  if (process.argv.includes('--verify')) {
    const wrong: string[] = mismatches(source, served);
    if (derivedStale(false, placeCreated, tokens?.created ?? null))
      wrong.push('the tables built from places');
    if (wrong.length)
      throw new Error(`Still behind after the rebuild: ${wrong.join(', ')}`);
    console.log("Every table matches Google's copy.");
    return;
  }

  const decision = decide(
    source,
    served,
    await publishedReleases(),
    Date.now(),
    process.argv.includes('--force'),
  );
  const derived =
    !!decision.release &&
    derivedStale(
      decision.rebuild.places,
      placeCreated,
      tokens?.created ?? null,
    );
  console.log(decision.reason);
  if (derived && !decision.rebuild.places)
    console.log(
      'The tables built from places are older than it. Rebuilding them.',
    );
  if (process.env.GITHUB_OUTPUT) {
    const any = derived || PARTS.some((p) => decision.rebuild[p]);
    const lines = [
      ...PARTS.map((p) => `${p}=${decision.rebuild[p]}`),
      `derived=${derived}`,
      `any=${any}`,
      `release=${decision.release ?? ''}`,
    ];
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${decision.reason}\n`);
  if (decision.problem) process.exit(1);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
