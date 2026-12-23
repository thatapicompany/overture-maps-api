import { Controller, Logger, Query, Get, UseGuards } from '@nestjs/common';
import { requirePoint } from '../common/require-point';
import { AddressesService } from './addresses.service';
import { GetAddressesQuery } from './dto/requests/get-addresses-query.dto';
import { AddressDto, toAddressDto } from './dto/responses/address-response.dto';
import { wrapAsGeoJSON } from '../utils/geojson';
import { Format } from '../common/dto/requests/get-by-location.dto';
import { ApiSecurity, ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { ApiStandardErrors, PAGINATION_HEADERS } from '../openapi/openapi.decorators';
import { CountHeader } from '../decorators/count-header.decorator';
import { IsAuthenticatedGuard } from '../guards/is-authenticated.guard';
import { DemoLocationGuard } from '../guards/demo-location.guard';
import { FreeRowCapGuard } from '../guards/free-row-cap.guard';

@ApiTags('Addresses')
@ApiSecurity('API_KEY')
@ApiStandardErrors()
@Controller('addresses')
@UseGuards(IsAuthenticatedGuard, DemoLocationGuard, FreeRowCapGuard)
export class AddressesController {

    logger = new Logger('AddressesController');

    constructor(
        private readonly addressesService: AddressesService,
    ) { }

    @Get()
    @ApiOperation({
    operationId: "searchAddresses",
    summary: "Search addresses",
    description: "Find address points within `radius` metres of a `lat`/`lng`. A location is required. Results come nearest first, with the distance in metres in `ext_distance`, so `limit=1` gives the nearest address to a point (reverse geocoding). It does not turn an address into coordinates.",
  })
    @ApiResponse({ status: 200, description: 'Return Addresses.', type: AddressDto, isArray: true, headers: PAGINATION_HEADERS })
    @CountHeader()
    async getAddresses(@Query() query: GetAddressesQuery): Promise<AddressDto[] | any> {
    requirePoint(query, '/addresses');

        const { results, totalCount } = await this.addressesService.getAddresses(query);

        const dtoResults = results.map((address: any) => toAddressDto(address, query));

        // The PaginationInterceptor unwraps this envelope: clients receive the
        // same array/GeoJSON body as always, with Pagination-* headers added.
        return { results: dtoResults, totalCount, page: query.page ?? 0, limit: query.limit };
    }

}
