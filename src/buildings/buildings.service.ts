/*
https://docs.nestjs.com/providers#services
*/

import { Injectable, Logger } from '@nestjs/common';
import { BigQueryService } from '../bigquery/bigquery.service';
import { GcsService } from '../gcs/gcs.service';
import { IsAuthenticatedGuard } from '../guards/is-authenticated.guard';
import { AuthedUser, User } from '../decorators/authed-user.decorator';
import { ValidateLatLngUser } from '../decorators/validate-lat-lng-user.decorator';
import { ConfigService } from '@nestjs/config';
import { CloudStorageCacheService } from '../cloudstorage-cache/cloudstorage-cache.service';
import { GetBuildingsQuery } from './dto/requests/get-buildings-query.dto';
import { Building } from './interfaces/building.interface';
import { buildCacheKey } from '../cache/cache-key.util';

@Injectable()
export class BuildingsService {

    logger = new Logger('PlacesService');
    
    constructor(
        private readonly configService: ConfigService,
      private readonly bigQueryService: BigQueryService,
      private readonly cloudStorageCache: CloudStorageCacheService,
    ) {}

    async getBuildings(query: GetBuildingsQuery): Promise<{ results: Building[]; totalCount: number }> {
        const {  lat, lng, radius,limit, page = 0 } = query;

        // Check if cached results exist in File Cache. Key on data-affecting params
        // only (not presentation/format) so equivalent requests share one entry.
        // v2: responses carry ext_footprint_area_*; entries cached before it lack them.
        const cacheKey = buildCacheKey('get-buildings-v2', { lat, lng, radius, limit, page: page > 0 ? page : undefined });
        let cached: any = await this.cloudStorageCache.getJSON(cacheKey);
        // Entries cached before pagination shipped are plain arrays; wrap them.
        if (Array.isArray(cached)) {
          cached = { results: cached, totalCount: cached.length };
        }
        if (cached?.results) {
          return cached;
        }

        const paginated = await this.bigQueryService.getBuildingsNearby( lat, lng, radius,limit, page);
        await this.cloudStorageCache.storeJSON (paginated,cacheKey);
        return paginated;
      }
}
