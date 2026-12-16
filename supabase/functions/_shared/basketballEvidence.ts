/**
 * Pure OSM basketball-evidence rules.
 * No Deno, React Native, network, or database imports.
 * ingestLogic.ts re-exports hasBasketballEvidence so existing callers stay unchanged.
 */

/** Leisure values that credibly describe a basketball court / pitch facility. */
const CREDIBLE_COURT_LEISURE = new Set([
  'pitch',
  'sports_centre',
  'stadium',
  'recreation_ground',
  'fitness_centre',
]);

/** Amenities that are compatible with a court mapped on shared community facilities. */
const COMPATIBLE_AMENITIES = new Set([
  'community_centre',
  'social_facility',
  'public_building',
]);

function sportTokensFromTags(tags: Record<string, string>): string[] {
  return (tags.sport ?? '')
    .toLowerCase()
    .split(/[;|,]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Indoor halls count only when every sport token is a court sport. */
const SPORTS_HALL_COURT_SPORTS = new Set(['basketball', 'pickleball']);

function hasDisqualifyingPoi(tags: Record<string, string>): boolean {
  return ['shop', 'tourism', 'office', 'craft'].some((key) => (tags[key] ?? '').trim().length > 0);
}

/**
 * True when OSM tags establish credible basketball court / pitch evidence.
 * Requires sport=basketball plus a pitch-like leisure tag, a credible pitch
 * explicitly marked basketball=yes, amenity=basketball_court, a court-only
 * sports hall, or a bare sport=basketball element that is not an unrelated POI.
 * Playgrounds and pools stay rejected.
 */
export function hasBasketballEvidence(tags: Record<string, string> | undefined | null): boolean {
  if (!tags || typeof tags !== 'object') return false;

  const sportTokens = sportTokensFromTags(tags);
  const hasBasketball = sportTokens.includes('basketball');
  const leisure = (tags.leisure ?? '').toLowerCase().trim();
  const amenity = (tags.amenity ?? '').toLowerCase().trim();
  const basketballYes = (tags.basketball ?? '').toLowerCase().trim() === 'yes';

  // Keep these rejections even when a more specific court tag is also present.
  if (leisure === 'playground' || leisure === 'swimming_pool') return false;

  if (leisure === 'sports_hall') {
    // A court-only hall is still rejected when it is also a shop or cafe.
    if (hasDisqualifyingPoi(tags) || amenity === 'cafe') return false;
    if (!hasBasketball) return false;
    return sportTokens.every((token) => SPORTS_HALL_COURT_SPORTS.has(token));
  }

  // leisure=pitch + basketball=yes is the multi-sport form the client already requests.
  if (leisure && CREDIBLE_COURT_LEISURE.has(leisure) && basketballYes) return true;

  // amenity=basketball_court is more specific than bare sport=basketball.
  // A present sport list must still include basketball. Shops stay rejected.
  if (amenity === 'basketball_court') {
    if (hasDisqualifyingPoi(tags)) return false;
    if (sportTokens.length > 0 && !hasBasketball) return false;
    return true;
  }

  if (!hasBasketball) return false;

  if (leisure) {
    return CREDIBLE_COURT_LEISURE.has(leisure);
  }

  // Bare sport=basketball nodes/ways are common legitimate courts in OSM
  // (and match map discovery). Reject when tagged as a commercial/tourist POI.
  if (hasDisqualifyingPoi(tags)) return false;

  if (amenity && !COMPATIBLE_AMENITIES.has(amenity)) return false;

  return true;
}
