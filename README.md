# Overture Maps API

- Built using [NestJS](https://github.com/nestjs/nest) TypeScript Framework by [ThatAPICompany](https://thatapicompany.com) - specialists in all things APIs

## Demo

[See the API in Action at https://www.OvertureMapsAPI.com/](https://www.overturemapsapi.com/)

## Hosted Version

The hosted version of the Overture Maps API has additional datasets including that are expensive to build & host, and are not included in the self-hosted version:

- OpenStreetMap entity Id for each Place where available
- additional data sources for Places
- additional metadata fields for each Place
- Endpoint: [https://api.overturemapsapi.com](https://api.overturemapsapi.com)
- OpenAPI Doc: [https://api.overturemapsapi.com/api-docs](https://api.overturemapsapi.com/api-docs)

[Sign up at https://overturemapsapi.com](https://overturemapsapi.com/)

## Self Hosting

- [Deploy to Google Cloud Platform using Cloudrun and BigQuery](./docs/google-cloud-platform.md)

### Enrichment

Enrichment is disabled by default. Set `ENABLE_ENRICHMENT=true` in hosted deployments and provide the following environment variables to enable the built-in BigQuery-backed enrichment:

- `ENRICHMENT_BQ_PROJECT`
- `ENRICHMENT_BQ_DATASET`
- `ENRICHMENT_BQ_TABLE`
- `ENRICHMENT_FIELDS_ALLOWLIST` (optional comma-separated field names)

Alternative adapters can be supplied via `ENRICHMENT_ADAPTER_PACKAGE`. This allows future data sources such as Postgres without changing the public API.

### Extra place fields

If your place table carries additional columns whose names start with `ext_`, the API can return them on each place and describe them in the OpenAPI document. List them in a JSON manifest and point `PLACE_FIELDS_MANIFEST` at it (a `gs://` URL or a local path):

```json
{
  "version": "2026-01-01",
  "fields": [
    {
      "name": "ext_example",
      "description": "What the field holds.",
      "attribution": "Who to credit",
      "licence": "CC0-1.0",
      "schema": { "type": "string" }
    }
  ]
}
```

`column` defaults to `name`, and `"encoding": "json"` parses a string column that holds JSON. Columns the manifest does not list are never returned. The manifest is read once at start-up; with none configured the API serves its standard fields. To export a spec that includes the fields, run `PLACE_FIELDS_MANIFEST=./manifest.json npm run openapi:export -- out.json`. The committed `api-docs.json` is exported without a manifest.

## API Endpoints

- [OpenAPI Spec Doc](https://api.overturemapsapi.com/api-docs.json)
- [./Places](https://www.overturemapsapi.com/docs/api-endpoints/places/) - The Overture places theme has one feature type, called place, and contains more than 53 million point representations of real-world entities: schools, businesses, hospitals, religious organizations, landmarks, mountain peaks, and much more.
- [./Places/Brands](https://www.overturemapsapi.com/docs/api-endpoints/places-brands) - Lists all the Brands used in the Places data, along with counts of Places for each.
- [./Places/Categories](https://www.overturemapsapi.com/docs/api-endpoints/places-categories) - Lists all the Categories used in the Places data, along with counts of Places and Brands in each.
- [./Places/Countries](https://www.overturemapsapi.com/docs/api-endpoints/places-countries) - Lists all the Countries used in the Places data, along with counts of Places and Brands in each.
- [./Places/Buildings](https://www.overturemapsapi.com/docs/api-endpoints/places-buildings) - Returns the Building shapes with the Places

### Schemas & Design

- [API Design](./docs/api-design.md)
- [Response Formats GeoJSON & JSON](./docs/response-formats.md)
- [Place Schema](https://docs.overturemaps.org/schema/reference/places/place/)
- [Address Schema](https://docs.overturemaps.org/schema/reference/addresses/address/)
- [Overture Maps Official site](https://overturemaps.org/)

### API Roadmap

- [x] Places endpoint for Overture Maps 'Place' Theme
- [x] Places/Brands endpoint
- [x] Places/Categories endpoint
- [x] Places/Countries endpoint
- [x] Places/Buildings endpoint
- [x] Addresses endpoint for Overture Maps 'Address' Theme
- [x] Base endpoint for Overture Maps 'Base' Theme (Land Use + Land Cover)
- [x] Buildings endpoint for Overture Maps 'Building' Theme
- [x] Transportation endpoint for Overture Maps 'Transportation' Theme
- [x] Divisions endpoint for Overture Maps 'Division' Theme

Extras:

- [ ] Fill `wikidata` holes in the data
- [ ] Add `wikidata` to the appropriate response for things like Brand logos, and more info

### API Key management

You can either use the hardcoded API key in the code `DEMO-API-KEY`, or use the Auth API by going to theAuthAPI.com and creating an account. You can then create an Access Key for the App and add it as an Env var, and then create any number of API Keys for secure access to the API, and rate-limit them for cost control.

### Running Locally

- GCP: setup a key as per the [GCP guide](./docs/google-cloud-platform.md). Ensure the Service Account has both the **BigQuery Data Viewer** (`roles/bigquery.dataViewer`) and **BigQuery Job User** (`roles/bigquery.jobUser`) roles. Download the Service Account `.json` file locally, and set the name in the `.env` variable `GOOGLE_APPLICATION_CREDENTIALS` to the path of the file.

```bash
 npm install
 npm run test
 npm run start
```

Test the API by curl on `http://localhost:8080/places/countries` with the DEMO-API-KEY

```bash
curl -H "x-api-key: DEMO-API-KEY" -X GET -G 'http://localhost:8080/places/brands' \
-d 'country=AU'
```

To get GeoJSON format, add `format=geojson` to the query string

```bash
curl -H "x-api-key: DEMO-API-KEY" -X GET -G 'http://localhost:8080/places' \
-d 'country=AU'  -d 'brand_name=TAB' -d 'limit=2' -d 'format=geojson'
```

To get the Categories or Brands filtered by Category for a Country

```bash
curl -H "x-api-key: DEMO-API-KEY" -X GET -G 'http://localhost:8080/places/categories' \
-d 'country=AU'
curl -H "x-api-key: DEMO-API-KEY" -X GET -G 'http://localhost:8080/places/brands' \
-d 'country=AU' -d 'categories=airlines,airline'
```

### API key checks

Keys are checked with [TheAuthAPI](https://theauthapi.com). Results are cached in memory per instance, keyed by a SHA-256 hash of the key and the request origin, so a burst of requests with one key makes a single call, and simultaneous requests share it.

- `AUTH_CACHE_TTL_MS` &mdash; how long a key that authenticated is trusted before it is checked again (default 60000).
- `AUTH_CACHE_NEGATIVE_TTL_MS` &mdash; how long a key that did not authenticate is remembered as invalid (default 15000).
- `AUTH_CACHE_STALE_MS` &mdash; if TheAuthAPI is rate limiting, erroring or unreachable, a key confirmed within this window is still accepted (default 600000). A disallowed origin is never covered by this.
- `AUTH_CACHE_MAX_ENTRIES` &mdash; entries kept per instance, least recently used dropped first (default 10000).

A revoked key therefore stops working within `AUTH_CACHE_TTL_MS`, or within `AUTH_CACHE_STALE_MS` while TheAuthAPI is unavailable.

### Caching

The application uses a hybrid cache layer to reduce calls to external services.

- `REDIS_URL` &mdash; optional Redis connection string (e.g. `redis://localhost:6379`).
- `CACHE_MAX_OBJECT_BYTES` &mdash; largest result kept in Redis or in memory (defaults to ~1&nbsp;MB). Larger results go to GCS when `GCS_BUCKET` is set, and are not cached otherwise.
- `GCS_BUCKET` &mdash; when set, large objects or instances without Redis are written to this bucket using the same cache interface. Ensure standard GCS authentication variables are configured.
- `CACHE_MEMORY_MAX_BYTES` &mdash; without Redis, results are held in a least-recently-used in-memory store capped at this many serialized bytes (defaults to 64&nbsp;MB). The oldest entries are dropped to stay under it.
- `CACHE_TTL_SECONDS` &mdash; how long a result stays cached (defaults to 86400, one day). GCS objects persist until explicitly deleted or lifecycle rules are applied.
- On Cloud Run or any memory-limited container, set `NODE_OPTIONS=--max-old-space-size=<MiB>` to about three quarters of the container's memory. Node otherwise limits its heap to roughly half of it.


#### Credits

Another fine API from ThatAPICompany - specialists in all things APIs
