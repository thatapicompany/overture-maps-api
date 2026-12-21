/**
 * Names other place providers use, mapped to the Overture category names that
 * mean the same thing. Callers moving from OpenStreetMap tags (amenity=,
 * shop=, leisure=) or Google place types often send those names unchanged.
 * Used only to suggest a name when a request's category matches nothing; a
 * request is never rewritten.
 *
 * Every target must be a current category name (category-aliases.spec.ts).
 * More aliases can be added without a deploy in the GCS object named by
 * CATEGORY_ALIASES_OBJECT.
 */
export const PROVIDER_CATEGORY_ALIASES: Record<string, string[]> = {
  // OpenStreetMap
  amusement_arcade: ['arcade'],
  animal_boarding: ['pet_boarding'],
  arts_centre: ['performing_arts_venue'],
  bicycle_rental: ['bike_rental'],
  books: ['bookstore'],
  car: ['auto_dealer'],
  car_repair: ['automotive_repair'],
  car_rental: ['car_rental_service'],
  charging_station: ['ev_charging_station'],
  charity: ['charity_organization'],
  chemist: ['pharmacy', 'drugstore'],
  cinema: ['movie_theater'],
  clothes: ['clothing_store'],
  doctors: ['doctors_office', 'primary_care_or_general_clinic'],
  dentist: ['dental_clinic', 'general_dentistry'],
  doityourself: ['hardware_store'],
  fast_food: ['fast_food_restaurant'],
  fitness_centre: ['gym', 'fitness_studio'],
  fuel: ['gas_station'],
  hairdresser: ['hair_salon', 'barber'],
  ice_cream: ['ice_cream_shop'],
  mall: ['shopping_mall'],
  miniature_golf: ['miniature_golf_course'],
  nightclub: ['dance_club', 'nightlife_venue'],
  pet: ['pet_store'],
  supermarket: ['grocery_store'],
  theatre: ['theatre_venue'],
  toilets: ['public_restroom'],
  townhall: ['town_hall'],
  university: ['college_university'],
  veterinary: ['veterinarian', 'animal_hospital'],
  // Google place types
  car_dealer: ['auto_dealer'],
  church: ['christian_place_of_worship'],
  doctor: ['doctors_office', 'primary_care_or_general_clinic'],
  hair_care: ['hair_salon', 'barber'],
  hindu_temple: ['hindu_place_of_worship'],
  meal_takeaway: ['fast_food_restaurant'],
  mosque: ['muslim_place_of_worship'],
  night_club: ['dance_club', 'nightlife_venue'],
  physiotherapist: ['physical_therapy'],
  primary_school: ['elementary_school'],
  real_estate_agency: ['real_estate_agent'],
  secondary_school: ['high_school'],
  stadium: ['stadium_arena'],
  synagogue: ['jewish_place_of_worship'],
  travel_agency: ['travel_agent'],
};
