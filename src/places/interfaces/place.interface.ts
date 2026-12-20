import { MultiPolygon, Point, Polygon } from "geojson";
import { Bbox } from "../../common/interfaces/geometry.interface";

export interface Place {
    id: string;
    geometry: Point|Polygon|MultiPolygon;
    bbox?: Bbox;
    version: string;
    sources: Source[];
    names: Names;
    categories: Categories;
    basic_category?: string;
    taxonomy?: Taxonomy;
    operating_status?: string;
    confidence: number;
    websites?: string[];
    socials?: string[];
    emails?: string[];
    phones?: string[];
    brand?: Brand;
    addresses: Address[];
    ext_distance?: number;
    extra_columns?: Record<string, unknown>;
    theme?: string;
    type?: string;
  }

export interface PlaceWithBuilding extends Place {
   
  building: {
    id:string
    geometry: Point|Polygon|MultiPolygon;
    distance: number;
    ext_footprint_area_m2?: number | null;
    ext_footprint_area_sqft?: number | null;
  }
}
  
  export interface Source {
    property: string;
    dataset: string;
    record_id: string;
    update_time: string;
    confidence?: number;
    license?: string;
  }
  
  export interface Names {
    primary: string;
    common?: Record<string, string>;
    rules?: any; // No clear type provided, so keeping it as `any`
  }
  
  export interface Categories {
    primary: string;
    alternate?: string[];
  }

  // Overture places taxonomy (schema v1.15+). Replaces `categories` upstream
  // from the September 2026 release; both are exposed here for compatibility.
  export interface Taxonomy {
    primary?: string;
    hierarchy?: string[];
    alternates?: string[];
  }
  
  export interface Brand {
    names: BrandNames;
    wikidata?: string;
  }
  
  export interface BrandNames {
    primary: string;
    common?: Record<string, string>;
    rules?: any; // No clear type provided, so keeping it as `any`
  }
  
  export interface Address {
    freeform: string;
    locality: string;
    postcode?: string;
    region?: string;
    country: string;
  }
  

  export interface PlaceWithNearestBuilding extends Place {

    nearest_building: {
      id: string;
      geometry: Point;
      bbox: Bbox;
      version: string;
      sources: Source[];
      names: Names;
      addresses: Address[];
      ext_distance: number;
    }
  }
