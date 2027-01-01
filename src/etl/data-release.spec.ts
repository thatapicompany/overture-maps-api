import {
  decide,
  derivedStale,
  mismatches,
  ReleaseCounts,
  ServedState,
  SourceState,
} from '../../etl/data-release';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 1, 20);
const OLD: ReleaseCounts = {
  release: '2027-01-20.0',
  places: 100,
  buildings: 900,
};
const NEW: ReleaseCounts = {
  release: '2027-02-24.0',
  places: 110,
  buildings: 901,
};

const source = (
  r: ReleaseCounts,
  modified: number,
  divisions = 10,
): SourceState => ({
  places: { rows: r.places, modified },
  buildings: { rows: r.buildings, modified },
  divisions: { rows: divisions, modified },
});
const served = (
  r: ReleaseCounts,
  created: number,
  divisions = 10,
): ServedState => ({
  places: { rows: r.places, created },
  buildings: { rows: r.buildings, created },
  divisions: { rows: divisions, created },
});
const ALL = { places: true, buildings: true, divisions: true };
const NONE = { places: false, buildings: false, divisions: false };

describe('deciding whether to rebuild from a new Overture release', () => {
  it('does nothing when we already serve what Google has', () => {
    const d = decide(
      source(NEW, NOW - 5 * DAY),
      served(NEW, NOW - DAY),
      [OLD, NEW],
      NOW,
    );
    expect(d).toMatchObject({
      rebuild: NONE,
      release: NEW.release,
      problem: false,
    });
  });

  it('rebuilds everything when Google has a release we do not', () => {
    const d = decide(
      source(NEW, NOW - DAY),
      served(OLD, NOW - 30 * DAY),
      [OLD, NEW],
      NOW,
    );
    expect(d).toMatchObject({
      rebuild: ALL,
      release: NEW.release,
      problem: false,
    });
  });

  it('rebuilds only what an earlier run did not finish', () => {
    const ours = {
      ...served(NEW, NOW - HOUR),
      buildings: { rows: OLD.buildings, created: NOW - 30 * DAY },
    };
    expect(
      decide(source(NEW, NOW - DAY), ours, [OLD, NEW], NOW).rebuild,
    ).toEqual({ ...NONE, buildings: true });
    expect(
      decide(
        source(NEW, NOW - DAY),
        { ...ours, buildings: null },
        [OLD, NEW],
        NOW,
      ).rebuild.buildings,
    ).toBe(true);
  });

  it('waits while Google is part way through, and asks for help only if it stays that way', () => {
    const half = {
      ...source(NEW, NOW - 2 * HOUR),
      buildings: { rows: OLD.buildings, modified: NOW - 40 * DAY },
    };
    expect(
      decide(half, served(OLD, NOW - 30 * DAY), [OLD, NEW], NOW),
    ).toMatchObject({ rebuild: NONE, problem: false });
    const stuck = {
      ...half,
      places: { ...half.places, modified: NOW - 4 * DAY },
      divisions: { ...half.divisions, modified: NOW - 4 * DAY },
    };
    expect(
      decide(stuck, served(OLD, NOW - 30 * DAY), [OLD, NEW], NOW),
    ).toMatchObject({ rebuild: NONE, problem: true });
  });

  it('waits an hour after the last change', () => {
    expect(
      decide(
        source(NEW, NOW - HOUR / 2),
        served(OLD, NOW - 30 * DAY),
        [OLD, NEW],
        NOW,
      ).rebuild,
    ).toEqual(NONE);
  });

  it('cannot rebuild day after day because Google touches a table without changing it', () => {
    const touched = source(NEW, NOW - 2 * HOUR);
    expect(
      decide(touched, served(NEW, NOW - DAY), [OLD, NEW], NOW).rebuild,
    ).toEqual(NONE);
    expect(
      decide(touched, served(NEW, NOW - 8 * DAY), [OLD, NEW], NOW).rebuild,
    ).toEqual(ALL);
  });

  it('can be forced, but never from a copy that matches no release', () => {
    expect(
      decide(
        source(NEW, NOW - 5 * DAY),
        served(NEW, NOW - DAY),
        [OLD, NEW],
        NOW,
        true,
      ).rebuild,
    ).toEqual(ALL);
    expect(
      decide(
        source({ ...NEW, places: 5 }, NOW - DAY),
        served(NEW, NOW),
        [OLD, NEW],
        NOW,
        true,
      ),
    ).toMatchObject({ rebuild: NONE, problem: true });
  });

  it('finishes the tables built from places when an earlier run did not', () => {
    expect(derivedStale(false, 100, 200)).toBe(false);
    expect(derivedStale(false, 200, 100)).toBe(true);
    expect(derivedStale(false, 200, null)).toBe(true);
    expect(derivedStale(true, 100, 200)).toBe(true);
  });

  it('names the tables still behind after a rebuild', () => {
    expect(mismatches(source(NEW, NOW), served(NEW, NOW))).toEqual([]);
    expect(
      mismatches(source(NEW, NOW, 11), { ...served(NEW, NOW), places: null }),
    ).toEqual(['places', 'divisions']);
  });
});
