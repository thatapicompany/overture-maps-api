import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';

//format string enums
export enum Format {
  JSON = 'json',
  CSV = 'csv',
  GEOJSON = 'geojson',
}


export class GetByLocationDto {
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
  @Max(25000, { message: 'Radius must be 25000 meters or less. For larger areas query by country or request a bulk export.' })
  radius?: number = 1000;

  @ApiPropertyOptional({
    description: 'Limit on the number of results returned, defaulting to 100 if not provided, up to 25,000. Every page counts as one request against your monthly allowance, so to fetch everything in an area ask for large pages and use `page` only for the rest. On the Free plan a request returns at most 100 rows, whatever limit you ask for; the X-Plan-Row-Limit header says when that applies.',
    example: 10,
    minimum: 1,
    default: 100,
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsNumber()
  @Min(1)
  @Max(25000, { message: 'Limit must be 25000 or less. For more results, page through them with the page parameter, or request an export from your account.' })
  limit?: number = 100;

  @ApiPropertyOptional({
    description: 'Page number for pagination (0-indexed), used together with `limit` as the page size. Responses include Pagination-Count (total matching results), Pagination-Page and Pagination-Limit headers. Defaults to 0.',
    example: 0,
    minimum: 0,
    default: 0,
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsNumber()
  @Min(0)
  page?: number = 0;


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

  
  @ApiPropertyOptional({
    description: 'Array of fields to include in the properties field of the response, provided as a comma-separated string. Any fields not in the list will be excluded from the properties object. This is used to make the response lighter so your application is faster.',
    example: ['id', 'geometry', 'properties'],
    type: [String],
  })
  @IsOptional()
  @Transform(({ value }) => String(value).split(','))
  @IsString({ each: true })
  includes?: string[];
  
  @ApiPropertyOptional({
    description: 'ISO 3166 country code consisting of 2 characters. Required if lat/lng are not provided.',
    example: 'US',
  })
  @IsOptional()
  @IsString()
  country?: string;

}
