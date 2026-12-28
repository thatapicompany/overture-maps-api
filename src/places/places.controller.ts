
import { Controller, Get, HttpException, Logger, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { requirePoint } from '../common/require-point';
import { BigQueryService } from '../bigquery/bigquery.service';
import { GcsService } from '../gcs/gcs.service';
import { GetPlacesDto } from './dto/requests/get-places.dto';
import { PlaceResponseDto, toPlaceDto, toPlaceWithBuildingDto } from './dto/responses/place-response.dto';
import { GetBrandsDto } from './dto/requests/get-brands.dto';
import { IsAuthenticatedGuard } from '../guards/is-authenticated.guard';
import { GetCategoriesDto } from './dto/requests/get-categories.dto';
import { ApiTags, ApiOperation, ApiResponse, ApiBody , ApiQuery, ApiSecurity} from '@nestjs/swagger';
import { ApiStandardErrors, BRAND_FILTER_HEADERS, CATEGORY_FILTER_HEADERS, PAGINATION_HEADERS } from '../openapi/openapi.decorators';
import { BrandDto } from './dto/models/brand.dto';
import { CountryResponseDto, toCountryResponseDto } from './dto/responses/country-response.dto';
import { CategoryResponseDto, toCategoryResponseDto } from './dto/responses/category-response.dto';
import { AuthedUser, User } from '../decorators/authed-user.decorator';
import { ValidateLatLngUser } from '../decorators/validate-lat-lng-user.decorator';
import { checkCountryLevelAllowed, checkCountryLevelFiltered, hasLatLng as hasLatLngQuery } from './places-cost-guards';
import { chargeCountryBudget, checkCountryBudget } from './country-budget';
import { PlanLookupService } from '../tiers/plan-lookup.service';
import { PlacesService } from './places.service';
import { findNearestPolygon, isPointInPolygon, isPointInPolygonWithoutTurf, wrapAsGeoJSON } from '../utils/geojson';
import { Format } from '../common/dto/requests/get-by-location.dto';
import { BuildingsService } from '../buildings/buildings.service';
import { Feature, GeoJsonObject, Geometry } from 'geojson';
import { GetPlacesWithBuildingsDto } from './dto/requests/get-places-with-buildings';
import { CountHeader } from '../decorators/count-header.decorator';
import { loadEnrichmentAdapter } from '../data-adapters/loadEnrichmentAdapter';
import { EnrichmentAdapter } from '../data-adapters/EnrichmentAdapter';
import { BrandsEnrichmentService } from './brands-enrichment.service';
import { ACCOUNT_URL, tagged } from '../common/links';
import { FreeRowCapGuard } from '../guards/free-row-cap.guard';
import { CategoryVocabularyService } from './category-vocabulary.service';
import { checkCategoryFilters, CategoryFilterQuery, UNKNOWN_CATEGORIES_HEADER } from './category-filter-check';

@ApiTags('Places')
@ApiSecurity('API_KEY') // Applies the API key security scheme defined in Swagger
@ApiStandardErrors()
@Controller('places')
@UseGuards(IsAuthenticatedGuard)
export class PlacesController {

  logger = new Logger('PlacesController');
  
  constructor(
    private placesService: PlacesService,
    private buildingsService: BuildingsService,
    private brandsEnrichment: BrandsEnrichmentService,
    private planLookup: PlanLookupService,
    private categoryVocabulary: CategoryVocabularyService,
  ) {}

  /** 400 for a category filter that can only match nothing; a header naming unknown names otherwise. */
  private async checkCategories(query: CategoryFilterQuery, res?: Response): Promise<void> {
    if (!query.categories?.length && !query.taxonomy?.length) return;
    const legacyCategories = query.categories?.length ? await this.placesService.hasLegacyCategoriesColumn() : false;
    checkCategoryFilters(query, this.categoryVocabulary.get(), { legacyCategories }, (name, value) => res?.setHeader(name, value));
  }

  private enrichmentAdapter: EnrichmentAdapter = loadEnrichmentAdapter();

  @Get()
  @ApiOperation({
    operationId: "searchPlaces",
    summary: "Search places (POIs)",
    description: "Find points of interest near a point, or across a country on paid plans. Best query: `lat` + `lng` + `radius` (metres) with optional `categories`, `taxonomy`, `brand_name` or `name_prefix`. Country-level searches (`country` with no lat/lng) need a paid plan and a narrowing filter. Get valid category values from `GET /places/categories`. Page with `limit` and `page` and read the total from the `Pagination-Count` header. `enrichment_fields=brand` adds Wikidata brand details. The demo key is limited to small lat/lng searches.",
  })
  @ApiQuery({type:GetPlacesDto})
  @ApiResponse({ status: 200, description: 'Return Places.' , type: PlaceResponseDto, isArray: true, headers: { ...PAGINATION_HEADERS, ...CATEGORY_FILTER_HEADERS, ...BRAND_FILTER_HEADERS } })
  @UseGuards(FreeRowCapGuard)
  @CountHeader() 
  @ValidateLatLngUser()
  async getPlaces(@Query() query: GetPlacesDto, @AuthedUser() user: User, @Res({ passthrough: true }) res?: Response) {

    await this.checkCategories(query, res);

    // Cost guardrails (etl/cost-controls.md).
    // Every /places call reads the place table, so block the shapes that read
    // it needlessly: (1) demo traffic, capped to a small radius/limit;
    // (2) whole-country dumps with no narrowing filter; (3) country-level
    // queries from Free accounts.
    const hasLatLng = hasLatLngQuery(query);
    if (user?.isDemoAccount) {
      // The mirror is clustered by geometry, so only lat/lng radius queries
      // prune. A demo country-level query still scans the whole ~45GB table —
      // this is exactly how the demo key ran up a large bill in country dumps. The
      // demo key is for trying nearby search, so restrict it to lat/lng only.
      if (!hasLatLng) {
        throw new HttpException(
          `The demo key supports lat/lng radius queries only. Get a free API key at ${tagged(ACCOUNT_URL, 'demo_limit')}; country-level queries are available on paid plans.`,
          400,
        );
      }
      query.radius = Math.min(query.radius ?? 1000, 2000);
      query.limit = Math.min(query.limit ?? 25, 25);
    }
    // (3) country-level queries on a Free plan: paid tiers only (403), plan
    // read live from the portal's Firestore. Even on the country-clustered
    // mirror a whole-country slice is the most expensive shape the API serves,
    // and it is how one key walks a country out of the API a page at a time.
    await checkCountryLevelAllowed(query, user, this.planLookup);
    checkCountryLevelFiltered(query);

    // (4) an account that has spent its hour's budget on country-level
    // queries waits; what this request bills is added to that hour.
    checkCountryBudget(query, user);

      // If no cache, query BigQuery with wikidata and country support
    let found: Awaited<ReturnType<PlacesService['getPlaces']>>;
    try {
      found = await this.placesService.getPlaces(query);
    } finally {
      chargeCountryBudget(query, user);
    }
    const { results, totalCount } = found;
    if (found.matchedBrands?.length) {
      res?.setHeader('X-Matched-Brands', found.matchedBrands.map(encodeURIComponent).join(','));
    }
    const dtoResults = results.map((place: any) =>toPlaceDto(place,query));

    let finalResults = dtoResults;

    // `brand` is served from the in-memory Wikidata artifact, not the hosted
    // enrichment adapter, so peel it off before the adapter call.
    const requestedFields = query.enrichment_fields ?? [];
    if (requestedFields.includes('brand') && this.brandsEnrichment.isReady()) {
      finalResults = finalResults.map((p) => {
        const enrichment = this.brandsEnrichment.get((p.properties as any)?.brand?.wikidata);
        if (!enrichment) return p;
        p.properties.ext_brand = {
          label: enrichment.label,
          logo_url: enrichment.logo_url,
          website: enrichment.website,
          industry: enrichment.industry,
          parent: enrichment.parent,
        };
        return p;
      });
    }

    try {
      const fields = requestedFields.filter((f) => f !== 'brand');
      if (fields && fields.length) {
        const ids = dtoResults.map((p) => p.id);
        const enrichment = await this.enrichmentAdapter.fetchEnrichmentByIds(ids, { fields });
        finalResults = dtoResults.map((p) => {
          if (!enrichment || !enrichment[p.id]) {
            return p;
          }
          const data = enrichment[p.id];
          if (!data || Object.keys(data).length === 0) return p;
          return { ...p, enrichment: { source: 'hosted', fields: data } };
        });
      }
    } catch (err: any) {
      console.log(err)
      this.logger.warn(`Enrichment failed: ${err.message}`);
    }

    // The PaginationInterceptor unwraps this envelope: clients receive the
    // same array/GeoJSON body as always, with Pagination-* headers added.
    return { results: finalResults, totalCount, page: query.page ?? 0, limit: query.limit };
  }

  @Get('buildings')
  @ApiOperation({
    operationId: "searchPlacesWithBuildings",
    summary: "Search places with their building footprints",
    description: "Same filters as `GET /places`, and each place also carries the footprint of the building it sits in. Use it when you need the shape or size of the premises, for example for site analysis or rooftop mapping. Slower than `/places`, so keep the radius small.",
  })
  @ApiQuery({type:GetPlacesWithBuildingsDto})
  @ApiResponse({ status: 200, description: 'Return Places with Buildings.' , type: PlaceResponseDto, isArray: true, headers: { ...PAGINATION_HEADERS, ...CATEGORY_FILTER_HEADERS } })
  @UseGuards(FreeRowCapGuard)
  @CountHeader() 
  @ValidateLatLngUser()
  async getPlacesWithBuildings(@Query() query: GetPlacesWithBuildingsDto, @AuthedUser() user: User, @Res({ passthrough: true }) res?: Response) {
    requirePoint(query, '/places/buildings');
    await this.checkCategories(query, res);

    if(query.match_nearest_building!==true) {
      throw new HttpException("match_nearest_building must be true in the Demo API to get building shapes due to cost reasons", 400);
      //ToDo: refactor query to be optimised for this use case as is currently $2.25 per query instead of $0.02
    }


    // test if query.match_nearest_building is true
    this.logger.log(`Query: ${JSON.stringify(query)} ${query.match_nearest_building===true}`);
    
    const { results, totalCount } = await this.placesService.getPlacesWithNearestBuilding(query);

    // Map results to DTOs; the PaginationInterceptor handles GeoJSON wrapping
    const dtoResults = results.map((place) => toPlaceWithBuildingDto(place, query));
    return { results: dtoResults, totalCount, page: query.page ?? 0, limit: query.limit };
  }
  
  
    
    @Get('brands')
    @ApiOperation({
    operationId: "listPlaceBrands",
    summary: "List brands",
    description: "List brands (chains) with how many places each has, for a country or a lat/lng area. Use it to find the exact `brand_name` or `brand_wikidata` value to pass to `GET /places`, for example to map every location of a retail chain.",
  })
    @ApiResponse({ status: 200, description: 'Return all Brands, along with a count of all Places for each.' , type: BrandDto, isArray: true, headers: { ...PAGINATION_HEADERS, ...CATEGORY_FILTER_HEADERS } })
    @ApiQuery({type:GetBrandsDto})
    @CountHeader() 
    @ValidateLatLngUser()
    async getBrands(@Query() query: GetBrandsDto, @AuthedUser() user: User, @Res({ passthrough: true }) res?: Response) {

      await this.checkCategories(query, res);

      return await this.placesService.getBrands(query);

    }

    @Get('countries')
    @ApiOperation({
    operationId: "listPlaceCountries",
    summary: "List countries with places",
    description: "List the countries that have places, with place and brand counts for each. Use it to check coverage before a country-level search.",
  })
    @ApiResponse({ status: 200, description: 'Return all Countries, as well as a count of all the Places and Brands in each.', type:CountryResponseDto, isArray: true, headers: PAGINATION_HEADERS })
    @CountHeader() 
    @ValidateLatLngUser()
    async getCountries() {

        return await this.placesService.getCountries();
        
    }

    @Get('categories')
    @ApiOperation({
    operationId: "listPlaceCategories",
    summary: "List place categories",
    description: "List the place categories present in a country or a lat/lng area, with place and brand counts. Use it to find valid values for the `categories` filter on `GET /places` (for example `cafe`, `pharmacy`, `restaurant`).",
  })
    @ApiResponse({ status: 200, description: 'Return all Categories, along with a count of all Brands and Places for each' , type: CategoryResponseDto, isArray: true, headers: PAGINATION_HEADERS })
    @ApiQuery({type:GetCategoriesDto})
    @CountHeader() 
    @ValidateLatLngUser()
    async getCategories(@Query() query: GetCategoriesDto, @AuthedUser() user: User):Promise<CategoryResponseDto[]> {

        return await this.placesService.getCategories(query);
        
    }

}
