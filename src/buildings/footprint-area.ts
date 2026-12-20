/**
 * Footprint area of a building, from BigQuery's ST_Area (square metres, on the
 * WGS84 spheroid) of its outline. The ground the outline covers, not floor
 * area: a three-storey house reports one storey's worth. Null when the
 * geometry has no area (a point) or the value is missing.
 */
export const SQ_FT_PER_SQ_M = 10.7639104;

export interface FootprintArea {
  ext_footprint_area_m2: number | null;
  ext_footprint_area_sqft: number | null;
}

export function footprintArea(raw: unknown): FootprintArea {
  const m2 = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
  if (!Number.isFinite(m2) || m2 <= 0) return { ext_footprint_area_m2: null, ext_footprint_area_sqft: null };
  return {
    ext_footprint_area_m2: Math.round(m2 * 10) / 10,
    ext_footprint_area_sqft: Math.round(m2 * SQ_FT_PER_SQ_M),
  };
}
