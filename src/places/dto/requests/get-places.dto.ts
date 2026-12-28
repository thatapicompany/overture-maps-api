import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { GetByLocationDto } from '../../../common/dto/requests/get-by-location.dto';

export class GetPlacesDto extends GetByLocationDto {


  @ApiPropertyOptional({
    description: 'Filter places to only those with a source dataset matching this value.',
    example: 'meta',
  })
  @IsOptional()
  @IsString()
  source?: string;
  @ApiProperty({
    description: 'Latitude coordinate. Required if country code is not provided.',
    example: 40.7128,
  })
  @ValidateIf(o => !o.country)
  @Transform(({ value }) => parseFloat(value))
  @IsNumber()
  lat: number;

  @ApiProperty({
    description: 'Longitude coordinate. Required if country code is not provided.',
    example: -74.0060,
  })
  @ValidateIf(o => !o.country)
  @Transform(({ value }) => parseFloat(value))
  @IsNumber()
  lng: number;

  @ApiPropertyOptional({
    description: 'Search radius in meters, defaulting to 1000 meters if not provided.',
    example: 1000,
    minimum: 1,
    default: 1000,
  })
  @ValidateIf(o => !o.country)
  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber()
  @Min(1)
  @Max(25000, { message: '25000 is the maximum on your plan. Increase plan or request data at a country level' })
  radius?: number = 1000;

  @ApiPropertyOptional({
    description: 'ISO 3166 country code consisting of 2 characters. Required if lat/lng are not provided. A country-level query (country without lat/lng) needs a paid plan and at least one narrowing filter: categories, taxonomy, brand_name, brand_wikidata, name or name_prefix.',
    example: 'US',
  })
  @IsOptional()
  @IsString()
  country?: string;




  @ApiPropertyOptional({
    description: 'Wikidata brand ID associated with the place.',
    example: 'Q12345',
  })
  @IsOptional()
  @IsString()
  brand_wikidata?: string;

  @ApiPropertyOptional({
    description:
      'Brand name associated with the place. Ignores case, accents and punctuation ("mcdonalds" matches "McDonald\'s", "7 eleven" matches "7-Eleven"). ' +
      'A brand whose whole name matches is used on its own. If none does, the value is taken as the start of brand names ("costa coff" finds Costa Coffee, "pret" finds Pret A Manger), ' +
      'from 3 characters, up to the 10 biggest brands, and the X-Matched-Brands response header lists them. ' +
      'Not a keyword search: use categories for kinds of business and name or name_prefix for words in a name. Look up brand names with GET /places/brands, or filter by brand_wikidata.',
    example: 'Starbucks',
  })
  @IsOptional()
  @IsString()
  brand_name?: string;

  @ApiPropertyOptional({
    description:
      'Filter by the place\'s own name: an additional filter on top of lat/lng/radius (or country) search, not a standalone text search. Ignores case and accents ("cafe" matches "Café"). ' +
      'Around a point (lat/lng), a place matches when its name contains every word you give, or its words joined together equal yours, ignoring punctuation and legal suffixes such as Inc, LLC and Ltd ' +
      '("Example Autoparts Ltd" matches "Example Auto Parts"; "Example" matches "Example Garage"). Results come best name match first, then nearest, and the search covers at least 1,000 m whatever radius you give, ' +
      'because a business\'s map point is often a few hundred metres from its street address. ' +
      'With country and no lat/lng, the whole name must match names.primary or a localized value in names.common.',
    example: 'Central Park',
  })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({
    description:
      'Partial-name search for type-ahead: matches places whose primary name starts with this text, or has a word that does ' +
      '(so "blue bo" and "bottle" both match "Blue Bottle Coffee"). Ignores case and accents ("sao" matches "São Paulo"), at least 2 characters. ' +
      'Around a point (lat/lng) it also matches by words, ignoring punctuation: every word you have finished typing must be in the name, in any order, ' +
      'and the last word only has to start one ("marios" matches "Mario\'s", "park ho" matches "Hotel Park"). ' +
      'A last word that matches nothing, such as a town typed after the name, does not rule a place out once an earlier word matches. ' +
      'Combine with lat/lng/radius and a small limit: results come best match first (the name or one of its words starting with the text as typed, then every word, then all but the last), then nearest. ' +
      'With country and no lat/lng, only the name or one of its words starting with the text matches.',
    example: 'blue bo',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : value))
  @MinLength(2, { message: 'name_prefix must be at least 2 characters.' })
  @MaxLength(100, { message: 'name_prefix must be 100 characters or fewer.' })
  name_prefix?: string;

  @ApiPropertyOptional({
    description: 'Minimum confidence score for the places to be returned, defaulting to 0.5 if not provided.',
    example: 0.5,
    default: 0.5,
  })
  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  min_confidence?: number = 0.5;

  @ApiPropertyOptional({
    description: 'Category names, comma-separated. Matches a place\'s primary taxonomy category or its basic_category, e.g. "veterinarian" or "restaurant". Use `taxonomy` to match a parent category and everything under it. A request whose names are all unknown gets a 400 that suggests the right names; unknown names alongside valid ones are ignored and listed in the X-Unknown-Categories header. GET /places/categories lists the names used in an area.',
    example: 'restaurant,cafe',
    type: String
  })
  @IsOptional()
  @Transform((params) => String(params.value).split(',').map((s) => s.trim()).filter(Boolean))
  categories?: string[];

  @ApiPropertyOptional({
    description: 'Array of Overture taxonomy categories, provided as a comma-separated string. Matches the primary category or any ancestor in the taxonomy hierarchy, so e.g. "food_and_drink" matches every descendant category. Unknown names are handled as for `categories`.',
    example: 'food_and_drink',
    type: String
  })
  @IsOptional()
  @Transform((params) => String(params.value).split(',').map((s) => s.trim()).filter(Boolean))
  taxonomy?: string[];

  @ApiPropertyOptional({
    description: 'Filter by operating status, e.g. "open" or "permanently_closed". Places without signals have a null operating status and are excluded when this filter is used.',
    example: 'open',
  })
  @IsOptional()
  @IsString()
  operating_status?: string;

  @ApiPropertyOptional({
    description: 'Comma-separated list of enrichment fields to include. Use "brand" for Wikidata-sourced brand details (logo, website, industry, parent) on branded places.',
    example: 'brand',
    type: String,
  })
  @IsOptional()
  @Transform((params) => String(params.value).split(',').map((s) => s.trim()))
  enrichment_fields?: string[];

  @ApiPropertyOptional({
    description:
      'Return only places that already have at least one of the listed contact fields. Comma-separated, matched with OR: e.g. "website" returns places with a website; "website,social" returns places with a website OR a social link. Useful for filtering to businesses you can verify. Allowed values: website, phone, email, social.',
    example: 'website,social',
    type: String,
  })
  @IsOptional()
  @Transform((params) => String(params.value).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  @IsArray()
  @IsIn(['website', 'phone', 'email', 'social'], { each: true })
  has_contact?: string[];

  @ApiPropertyOptional({
    description: 'Response format, defaulting to JSON. Options are "json", "geojson" (a FeatureCollection) or "csv" (text/csv, one row per result: id, name, category, latitude, longitude, address fields, website, phone and brand where present, then every other property; shapes other than points in a final geometry column as GeoJSON).',
    example: 'json',
    default: 'json',
    enum: ['json', 'csv', 'geojson'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['json', 'csv', 'geojson'])
  format?: string = 'json';
}
