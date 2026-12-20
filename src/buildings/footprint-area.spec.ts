import { footprintArea, SQ_FT_PER_SQ_M } from './footprint-area';

describe('footprintArea', () => {
  it('rounds square metres to one decimal and square feet to a whole number', () => {
    expect(footprintArea(142.5555)).toEqual({ ext_footprint_area_m2: 142.6, ext_footprint_area_sqft: 1534 });
    expect(footprintArea('92.9')).toEqual({ ext_footprint_area_m2: 92.9, ext_footprint_area_sqft: 1000 });
    expect(SQ_FT_PER_SQ_M).toBeCloseTo(10.7639, 4);
  });

  it('is null when there is no area: a point, a missing value or garbage', () => {
    const none = { ext_footprint_area_m2: null, ext_footprint_area_sqft: null };
    expect(footprintArea(0)).toEqual(none);
    expect(footprintArea(null)).toEqual(none);
    expect(footprintArea(undefined)).toEqual(none);
    expect(footprintArea('n/a')).toEqual(none);
    expect(footprintArea(-4)).toEqual(none);
  });
});
