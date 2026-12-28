-- One-off top-up for the brand_name_key rows of place_filter_index, so
-- brand_name can ignore case and punctuation before the next monthly rebuild
-- (which builds them itself: etl/build-places-filter-tables.sql). Reads the
-- country and brand_name columns of place_by_brand, about 0.12 GB in
-- December 2026. Safe to run again: it replaces the rows it adds.

DELETE FROM `overture-maps-api.overture.place_filter_index`
WHERE kind = 'brand_name_key';

INSERT INTO `overture-maps-api.overture.place_filter_index` (country, kind, value, narrow, places)
SELECT country, 'brand_name_key',
  TRIM(REGEXP_REPLACE(REGEXP_REPLACE(NORMALIZE(REGEXP_REPLACE(NORMALIZE(TRANSLATE(LOWER(brand_name), 'øłđı', 'oldi'), NFD), r'[\x{0300}-\x{036f}]', ''), NFC), r"['\x{2019}]", ''), r'[^\p{L}\p{N}]+', ' ')),
  brand_name, COUNT(*)
FROM `overture-maps-api.overture.place_by_brand`
WHERE country IS NOT NULL AND brand_name IS NOT NULL
GROUP BY 1, 3, 4;
