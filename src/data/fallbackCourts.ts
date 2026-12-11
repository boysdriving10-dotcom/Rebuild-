import type { BBox } from '@/data/overpassCourts';
import type { Court } from '@/types';

/** Drop a fallback pin when a verified database court is this close. */
export const FALLBACK_VERIFIED_MATCH_METERS = 75;

const EARTH_RADIUS_METERS = 6_371_000;

/**
 * Verified South Jersey courts used when Overpass fails or returns nothing
 * useful for the visible bbox. Keep names/coords aligned with park records.
 */
export const FALLBACK_COURTS: Court[] = [
  {
    // Monroe Twp: Owens Park.
    // Coords: OSM leisure=pitch/sport=basketball way/667347315.
    id: 'fallback-owens-park',
    name: 'Owens Park Basketball Court',
    latitude: 39.678688,
    longitude: -75.01237,
    address: '690 N Tuckahoe Rd, Williamstown, NJ 08094',
    activeGameIds: [],
  },
  {
    // Monroe Twp: Church Street Complex (4 basketball courts).
    // Coords: OSM leisure=pitch/sport=basketball way/741672531 near 408 Church St.
    id: 'fallback-church-street-complex',
    name: 'Church Street Complex Basketball Courts',
    latitude: 39.68155,
    longitude: -74.996494,
    address: '408 Church St, Williamstown, NJ 08094',
    activeGameIds: [],
  },
  {
    // Winslow Twp: Peter Volpa Memorial Park (3 basketball courts).
    // Coords: Nominatim geocode of 569 Sickler Ave (no OSM basketball pitch on-site).
    id: 'fallback-peter-volpa',
    name: 'Peter Volpa Memorial Park Basketball Courts',
    latitude: 39.725961,
    longitude: -74.977744,
    address: '569 Sickler Ave, Sicklerville, NJ 08081',
    activeGameIds: [],
  },
  {
    // Winslow Twp: Carmelo Felix Memorial Park.
    // Coords: OSM leisure=pitch/sport=basketball way/598145016 on Pinewood Lane.
    id: 'fallback-carmelo-felix',
    name: 'Carmelo Felix Memorial Park Basketball Court',
    latitude: 39.709194,
    longitude: -74.961387,
    address: 'Pinewood Lane, Sicklerville, NJ 08081',
    activeGameIds: [],
  },
  {
    // Chesilhurst: Leanna Harris Park.
    // Verified basketball-court pin. Not a stand-in for other Chesilhurst parks.
    id: 'fallback-leanna-harris',
    name: 'Leanna Harris Park Basketball Court',
    latitude: 39.731630,
    longitude: -74.880896,
    address: 'Leanna Harris Park, Chesilhurst, NJ',
    activeGameIds: [],
  },
];

function isCourtInBBox(court: Court, bbox: BBox): boolean {
  return (
    court.latitude >= bbox.south &&
    court.latitude <= bbox.north &&
    court.longitude >= bbox.west &&
    court.longitude <= bbox.east
  );
}

/** Fallback courts that fall inside the visible map bounds. */
export function getFallbackCourtsInBBox(bbox: BBox): Court[] {
  return FALLBACK_COURTS.filter((court) => isCourtInBBox(court, bbox));
}

function isFallbackCourt(court: Court): boolean {
  return court.id.startsWith('fallback-');
}

/** Same id / exact-coordinate rules as dedupeCourts in overpassCourts.ts. */
function dedupeByIdAndExactCoord(courts: Court[]): Court[] {
  const seen = new Set<string>();
  const out: Court[] = [];
  for (const court of courts) {
    if (seen.has(court.id)) continue;
    const coordKey = `${court.latitude.toFixed(5)},${court.longitude.toFixed(5)}`;
    if (seen.has(coordKey)) continue;
    seen.add(court.id);
    seen.add(coordKey);
    out.push(court);
  }
  return out;
}

function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const dLat = lat2 - lat1;
  const dLon = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

/**
 * Merge verified/live courts with verified fallbacks for the visible bbox.
 * `live` must be verified DB courts (or empty) — never raw Overpass results.
 * Only a court in the latest `live` response within 75 meters hides a fallback.
 * That includes the same rounded coordinate, since the distance is then zero.
 * A retained court that is absent from `live` stays visible and does not remove a fallback.
 * In-bounds verified courts already on the map stay visible so markers do not flicker.
 * Verified courts are not removed because they are near each other.
 * Same id or same rounded coordinate still collapses to the first court inside each group.
 */
export function mergeCourtsWithFallback(
  existing: Court[],
  live: Court[],
  bbox: BBox
): Court[] {
  const inBoundsExisting = existing.filter((court) => isCourtInBBox(court, bbox));
  const inBoundsLive = live.filter((court) => isCourtInBBox(court, bbox));
  const liveVerified = dedupeByIdAndExactCoord(
    inBoundsLive.filter((court) => !isFallbackCourt(court))
  );
  const verified = dedupeByIdAndExactCoord([
    ...liveVerified,
    ...inBoundsExisting.filter((court) => !isFallbackCourt(court)),
  ]);
  const fallback = dedupeByIdAndExactCoord([
    ...inBoundsExisting.filter((court) => isFallbackCourt(court)),
    ...getFallbackCourtsInBBox(bbox),
  ]).filter(
    (pin) =>
      !liveVerified.some((court) => distanceMeters(court, pin) <= FALLBACK_VERIFIED_MATCH_METERS)
  );
  // Do not dedupe across groups. A stale existing court shares no id with a
  // fallback, but it can share rounded coordinates and would otherwise hide it.
  return [...verified, ...fallback];
}
