import type { Region } from 'react-native-maps';

import { hasBasketballEvidence } from '../../supabase/functions/_shared/basketballEvidence.ts';
import type { Court } from '@/types';

function isDevLog(): boolean {
  return typeof __DEV__ !== 'undefined' && __DEV__;
}

/**
 * Independent Overpass mirrors, fastest measured first.
 * overpass-api.de and lz4.overpass-api.de are the same cluster; bbox queries
 * there often take 25–40s, which the old 15s client abort discarded.
 * openstreetmap.fr answered the same city queries in about 1–3s.
 */
const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
] as const;

/** Client abort. Matches the Overpass `[timeout:20]` so a slow mirror can finish. */
const REQUEST_TIMEOUT_MS = 20_000;
/** Pause before switching mirrors. Flat — these are different servers, not a busy retry. */
const RETRY_BASE_DELAY_MS = 300;
/**
 * If the current Overpass request is still running after this delay, start one
 * hedge request to the next independent service. Fast responses stay sequential.
 */
export const OVERPASS_HEDGE_DELAY_MS = 2_000;
/** At most two Overpass requests in flight for one search. */
export const OVERPASS_MAX_CONCURRENT = 2;
/** How long a non-empty success keeps a service in the preferred tier. */
export const OVERPASS_SERVICE_SUCCESS_FRESH_MS = 5 * 60 * 1000;
export const OVERPASS_DEPRIORITIZE_TIMEOUT_MS = 90_000;
export const OVERPASS_DEPRIORITIZE_NETWORK_MS = 30_000;
export const OVERPASS_DEPRIORITIZE_HTTP_MS = 60_000;
export const OVERPASS_DEPRIORITIZE_INVALID_JSON_MS = 60_000;
export const OVERPASS_DEPRIORITIZE_REPEAT_FAILURE_MS = 120_000;
/** After a failed Overpass sequence, skip network calls for this bounds key. */
export const OVERPASS_COOLDOWN_MS = 45_000;
/**
 * How long a successful Overpass list may suppress another search of the same
 * bounds. This is a throttle, not proof that the area has every court.
 * After it elapses, the next search hits the network even if every id from
 * the previous response was already ingested.
 */
export const OVERPASS_DISCOVERY_REFRESH_MS = 2 * 60 * 1000;
export const OVERPASS_BUSY_ERROR =
  'Court service is busy. Tap retry or pan the map to try again.';

/**
 * Epoch ms until which automatic Overpass fetches are skipped, keyed by the
 * rounded bounds cache key. A failure in one area does not block another.
 */
const overpassCooldownUntilByKey = new Map<string, number>();

/** Skip Overpass when the viewport is wider than this (degrees of latitude). */
export const MAX_SEARCH_LATITUDE_DELTA = 0.8;

type OverpassElement = {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

/**
 * A credible Overpass node or way kept separate from verified map pins.
 * Tags are a copy. Verified court state does not include this type.
 */
export type CredibleDiscovery = {
  id: string;
  latitude: number;
  longitude: number;
  name: string;
  tags: Record<string, string>;
};

type OverpassResponse = {
  elements?: OverpassElement[];
};

type CacheEntry = {
  courts: Court[];
  discoveries: CredibleDiscovery[];
  savedAt: number;
  /** Exact bounds that were queried. The cache key is rounded and can collide. */
  bbox: BBox;
};

const courtsCache = new Map<string, CacheEntry>();

/** True while a cached Overpass list may stand in for a new network search. */
export function isOverpassDiscoveryFresh(savedAtMs: number, nowMs: number): boolean {
  return nowMs - savedAtMs < OVERPASS_DISCOVERY_REFRESH_MS;
}

export type BBox = {
  south: number;
  west: number;
  north: number;
  east: number;
};

export function regionToBBox(region: Region): BBox {
  const halfLat = region.latitudeDelta / 2;
  const halfLng = region.longitudeDelta / 2;
  return {
    south: region.latitude - halfLat,
    west: region.longitude - halfLng,
    north: region.latitude + halfLat,
    east: region.longitude + halfLng,
  };
}

export function isRegionTooZoomedOut(region: Region): boolean {
  return region.latitudeDelta > MAX_SEARCH_LATITUDE_DELTA;
}

/** Prototype-style cache key: visible bounds rounded to 2 decimal places. */
export function getBoundsCacheKey(bbox: BBox): string {
  return `${bbox.south.toFixed(2)},${bbox.west.toFixed(2)},${bbox.north.toFixed(2)},${bbox.east.toFixed(2)}`;
}

/** True when every point of `inner` lies inside `outer` (edges included). */
export function bboxCovers(outer: BBox, inner: BBox): boolean {
  return (
    outer.south <= inner.south &&
    outer.north >= inner.north &&
    outer.west <= inner.west &&
    outer.east >= inner.east
  );
}

function readFreshCache(region: Region, nowMs: number): CacheEntry | null {
  const bbox = regionToBBox(region);
  const key = getBoundsCacheKey(bbox);
  const entry = courtsCache.get(key);
  if (!entry) return null;
  if (!isOverpassDiscoveryFresh(entry.savedAt, nowMs)) {
    courtsCache.delete(key);
    return null;
  }
  // Same rounded key can be a smaller viewport. Don't reuse a result that
  // never searched the area the user is looking at now.
  if (!bboxCovers(entry.bbox, bbox)) return null;
  return entry;
}

export function getCachedCourts(region: Region, nowMs: number = Date.now()): Court[] | null {
  const entry = readFreshCache(region, nowMs);
  return entry ? entry.courts : null;
}

/** Credible discoveries stored with the same two-minute Overpass cache entry. */
export function getCachedDiscoveries(
  region: Region,
  nowMs: number = Date.now()
): CredibleDiscovery[] | null {
  const entry = readFreshCache(region, nowMs);
  return entry ? entry.discoveries : null;
}

function setCachedCourts(region: Region, courts: Court[], discoveries: CredibleDiscovery[]) {
  const bbox = regionToBBox(region);
  const key = getBoundsCacheKey(bbox);
  courtsCache.set(key, { courts, discoveries, savedAt: Date.now(), bbox });
}

/** Names that are too generic to prefer over place/street context. */
const GENERIC_COURT_NAMES = new Set([
  'basketball court',
  'basketball',
  'court',
  'basketball pitch',
  'pitch',
  'basketball courts',
]);

/** Municipal operators that are not a useful place pin for a specific court. */
const GENERIC_OPERATORS = new Set([
  'nyc parks',
  'new york city department of parks and recreation',
  'department of parks and recreation',
  'parks and recreation',
  'city of new york',
]);

function isGenericCourtName(name: string): boolean {
  return GENERIC_COURT_NAMES.has(name.trim().toLowerCase());
}

function isGenericOperator(value: string): boolean {
  const n = value.trim().toLowerCase();
  if (GENERIC_OPERATORS.has(n)) return true;
  return /\bdepartment of parks\b/i.test(n) || /\bparks and recreation\b/i.test(n);
}

function firstTag(tags: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = tags[key]?.trim();
    if (value) return value;
  }
  return '';
}

function streetFromTags(tags: Record<string, string>): string {
  const street =
    tags['addr:street'] ||
    tags['addr:road'] ||
    tags['contact:street'] ||
    '';
  const number =
    tags['addr:housenumber'] ||
    tags['contact:housenumber'] ||
    '';
  return [number, street].filter(Boolean).join(' ');
}

function cityFromTags(tags: Record<string, string>): string {
  return firstTag(tags, [
    'addr:city',
    'addr:town',
    'addr:village',
    'addr:hamlet',
    'addr:suburb',
    'addr:neighbourhood',
    'addr:neighborhood',
    'addr:district',
    'addr:quarter',
    'is_in:city',
    'is_in:town',
    'is_in:village',
    'is_in:suburb',
    'is_in:municipality',
    'is_in:neighbourhood',
    'is_in:neighborhood',
  ]);
}

function stateFromTags(tags: Record<string, string>): string {
  return firstTag(tags, ['addr:state', 'addr:province', 'is_in:state', 'is_in:province']);
}

/** Park / place context already present on the OSM element (no extra fetch). */
function placeFromTags(tags: Record<string, string>): string {
  const candidates = [
    tags['is_in:park'],
    tags['addr:place'],
    tags['addr:housename'],
    tags.place,
    tags['is_in'],
  ];
  for (const value of candidates) {
    if (value && !isGenericCourtName(value)) return value.trim();
  }
  return '';
}

/** Strip trailing court wording so a real OSM name can double as a location line. */
function locationHintFromName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || isGenericCourtName(trimmed)) return '';
  const stripped = trimmed
    .replace(/\s+basketball\s+courts?\s*$/i, '')
    .replace(/\s+basketball\s+pitch(es)?\s*$/i, '')
    .replace(/\s+courts?\s*$/i, '')
    .trim();
  return stripped || trimmed;
}

/**
 * Build a display/search location string only from tags on this element.
 * OSM basketball pitches rarely have addr:* — fall back to place / non-generic name / specific operator.
 */
function buildAddress(tags: Record<string, string> | undefined): string {
  if (!tags) return 'Address unavailable';
  if (tags['addr:full']?.trim()) return tags['addr:full'].trim();

  const street = streetFromTags(tags);
  const place = placeFromTags(tags);
  const city = cityFromTags(tags);
  const state = stateFromTags(tags);

  const locality = [city, state].filter(Boolean).join(', ');
  const primary = street || place;
  const parts = [primary, locality].filter(Boolean);
  if (parts.length > 0) return parts.join(', ');

  const namedCandidates = [
    tags.full_name,
    tags.name,
    tags['name:en'],
    tags.official_name,
    tags.alt_name,
    tags.loc_name,
  ];
  for (const candidate of namedCandidates) {
    const hint = candidate ? locationHintFromName(candidate) : '';
    if (hint) return hint;
  }

  const operator = tags.operator?.trim() || tags['operator:short']?.trim() || '';
  if (operator && !isGenericOperator(operator) && !isGenericCourtName(operator)) {
    return operator;
  }

  return 'Address unavailable';
}

/**
 * Prefer a real OSM name; if only generic, build from street/park/place/city tags.
 * Never invent names when no reliable tag context exists.
 */
function buildDisplayName(tags: Record<string, string>): string {
  const namedCandidates = [
    tags.name,
    tags['name:en'],
    tags.official_name,
    tags.alt_name,
    tags.loc_name,
    tags.full_name,
  ].filter(Boolean) as string[];

  for (const candidate of namedCandidates) {
    if (!isGenericCourtName(candidate)) return candidate;
  }

  const street = streetFromTags(tags) || tags['addr:street'] || '';
  const place = placeFromTags(tags);
  const city = cityFromTags(tags);

  if (street) return `Basketball Court on ${street}`;
  if (place) return `Basketball Court · ${place}`;
  if (city) return `Basketball Court · ${city}`;
  return 'Basketball Court';
}

function elementToCourt(el: OverpassElement): Court | null {
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) return null;

  const tags = el.tags ?? {};

  return {
    id: `osm-${el.type}-${el.id}`,
    name: buildDisplayName(tags),
    latitude: lat,
    longitude: lon,
    address: buildAddress(tags),
    activeGameIds: [],
  };
}

/**
 * Filter a discovery payload with the shared basketball evidence rules.
 * Node and way ids stay in the existing osm-node / osm-way form.
 * Relations are omitted, matching the current discovery query.
 * The input elements and their tag objects are not modified.
 */
export function filterCredibleDiscoveries(elements: readonly OverpassElement[]): CredibleDiscovery[] {
  const discoveries: CredibleDiscovery[] = [];

  for (const el of elements) {
    if (el.type !== 'node' && el.type !== 'way') continue;
    if (!Number.isInteger(el.id) || el.id <= 0) continue;

    const tags = el.tags ?? {};
    if (!hasBasketballEvidence(tags)) continue;

    const latitude = el.lat ?? el.center?.lat;
    const longitude = el.lon ?? el.center?.lon;
    if (typeof latitude !== 'number' || typeof longitude !== 'number') continue;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;

    discoveries.push({
      id: `osm-${el.type}-${el.id}`,
      latitude,
      longitude,
      name: buildDisplayName(tags),
      tags: { ...tags },
    });
  }

  return discoveries;
}

/** Court shape for a discovery pin. Not written into the verified court list. */
export function courtFromCredibleDiscovery(discovery: CredibleDiscovery): Court {
  return {
    id: discovery.id,
    name: discovery.name,
    latitude: discovery.latitude,
    longitude: discovery.longitude,
    address: buildAddress(discovery.tags),
    activeGameIds: [],
  };
}

export function dedupeCourts(courts: Court[]): Court[] {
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

/**
 * One Overpass request for node/way courts.
 * Exact `sport=basketball` misses `basketball;tennis` and `basketball=yes`
 * on multi-sport pitches. Relations are omitted — ingest only accepts node/way.
 */
function buildOverpassQuery(bbox: BBox): string {
  const { south, west, north, east } = bbox;
  const box = `${south},${west},${north},${east}`;
  return `
[out:json][timeout:20];
(
  node["leisure"="pitch"]["sport"~"basketball",i](${box});
  way["leisure"="pitch"]["sport"~"basketball",i](${box});
  node["leisure"="pitch"]["basketball"="yes"](${box});
  way["leisure"="pitch"]["basketball"="yes"](${box});
  node["sport"~"basketball",i](${box});
  way["sport"~"basketball",i](${box});
  node["amenity"="basketball_court"](${box});
  way["amenity"="basketball_court"](${box});
);
out center;
`.trim();
}

export type FetchCourtsResult =
  | {
      ok: true;
      courts: Court[];
      /** Credible discoveries from the same response. Ingest still uses `courts`. */
      discoveries: CredibleDiscovery[];
      fromCache: boolean;
      /** Present when HTTP 200 yielded no usable courts. */
      emptyDiag?: string;
    }
  | {
      ok: false;
      error: string;
      /** Safe tag e.g. `HTTP 406@lz4` — no coords/URLs/bodies. */
      diag?: string;
      /** True when this bounds key is still inside its failure cooldown. */
      skippedCooldown?: boolean;
    };

/** Append a cooldown reason without removing src, abort, rows, or next. */
export function appendCourtDiagCoolToken(line: string, kind: 'overpass' | 'ingest'): string {
  const token = `cool=${kind}`;
  if (!line) return token;
  if (line.includes(token)) return line;
  return `${line} ${token}`;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError')
  );
}

/** Short host label for diagnostics — never the full URL. */
export type OverpassHostLabel = 'fr' | 'mailru' | 'private' | 'kumi' | 'overpass' | 'lz4';

export function overpassHostLabel(endpoint: string): OverpassHostLabel {
  if (endpoint.includes('openstreetmap.fr')) return 'fr';
  if (endpoint.includes('mail.ru')) return 'mailru';
  if (endpoint.includes('private.coffee')) return 'private';
  if (endpoint.includes('kumi.systems')) return 'kumi';
  if (endpoint.includes('lz4.')) return 'lz4';
  return 'overpass';
}

/**
 * Shared Overpass services. private.coffee and kumi.systems currently resolve
 * to the same addresses; overpass-api.de and lz4 are the same cluster.
 */
export type OverpassServiceId = 'fr' | 'mailru' | 'private-coffee' | 'overpass-api-de';

export function overpassServiceId(endpoint: string): OverpassServiceId {
  const host = overpassHostLabel(endpoint);
  if (host === 'private' || host === 'kumi') return 'private-coffee';
  if (host === 'overpass' || host === 'lz4') return 'overpass-api-de';
  if (host === 'mailru') return 'mailru';
  return 'fr';
}

export function isSameOverpassService(a: string, b: string): boolean {
  return overpassServiceId(a) === overpassServiceId(b);
}

/** True when a hedge or replacement request may start without sharing a service. */
export function canStartOverlappingOverpassHost(options: {
  candidate: string;
  inFlightEndpoints: readonly string[];
  attemptedEndpoints: readonly string[];
}): boolean {
  if (options.attemptedEndpoints.includes(options.candidate)) return false;
  if (options.inFlightEndpoints.length >= OVERPASS_MAX_CONCURRENT) return false;
  return !options.inFlightEndpoints.some((endpoint) =>
    isSameOverpassService(endpoint, options.candidate)
  );
}

export function shouldStartOverpassHedge(options: {
  elapsedMs: number;
  inFlightCount: number;
  hasWinner: boolean;
}): boolean {
  if (options.hasWinner) return false;
  if (options.inFlightCount <= 0) return false;
  if (options.inFlightCount >= OVERPASS_MAX_CONCURRENT) return false;
  return options.elapsedMs >= OVERPASS_HEDGE_DELAY_MS;
}

export type OverpassFailureKind = 'timeout' | 'network' | 'http' | 'invalid_json';

type OverpassServiceHealth = {
  lastSuccessAt: number | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  deprioritizedUntil: number;
};

const overpassServiceHealth = new Map<OverpassServiceId, OverpassServiceHealth>();

function readServiceHealth(service: OverpassServiceId): OverpassServiceHealth {
  return (
    overpassServiceHealth.get(service) ?? {
      lastSuccessAt: null,
      lastLatencyMs: null,
      consecutiveFailures: 0,
      deprioritizedUntil: 0,
    }
  );
}

function deprioritizeWindowMs(kind: OverpassFailureKind, consecutiveFailures: number): number {
  if (consecutiveFailures >= 2) return OVERPASS_DEPRIORITIZE_REPEAT_FAILURE_MS;
  if (kind === 'timeout') return OVERPASS_DEPRIORITIZE_TIMEOUT_MS;
  if (kind === 'network') return OVERPASS_DEPRIORITIZE_NETWORK_MS;
  if (kind === 'invalid_json') return OVERPASS_DEPRIORITIZE_INVALID_JSON_MS;
  return OVERPASS_DEPRIORITIZE_HTTP_MS;
}

export function recordOverpassServiceSuccess(
  endpoint: string,
  latencyMs: number,
  nowMs: number = Date.now()
): void {
  overpassServiceHealth.set(overpassServiceId(endpoint), {
    lastSuccessAt: nowMs,
    lastLatencyMs: Math.max(0, latencyMs),
    consecutiveFailures: 0,
    deprioritizedUntil: 0,
  });
}

export function recordOverpassServiceFailure(
  endpoint: string,
  kind: OverpassFailureKind,
  nowMs: number = Date.now()
): void {
  const service = overpassServiceId(endpoint);
  const previous = readServiceHealth(service);
  const consecutiveFailures = previous.consecutiveFailures + 1;
  overpassServiceHealth.set(service, {
    lastSuccessAt: previous.lastSuccessAt,
    lastLatencyMs: previous.lastLatencyMs,
    consecutiveFailures,
    deprioritizedUntil: nowMs + deprioritizeWindowMs(kind, consecutiveFailures),
  });
}

export function overpassFailureKindFromDiag(diag?: string): OverpassFailureKind {
  if (!diag) return 'network';
  if (diag.startsWith('timeout@')) return 'timeout';
  if (diag.startsWith('invalid_json@')) return 'invalid_json';
  if (diag.startsWith('HTTP ')) return 'http';
  return 'network';
}

function servicePreference(
  service: OverpassServiceId,
  nowMs: number
): { tier: number; latencyMs: number; failures: number } {
  const health = readServiceHealth(service);
  if (health.deprioritizedUntil > nowMs) {
    return {
      tier: 2,
      latencyMs: health.lastLatencyMs ?? Number.POSITIVE_INFINITY,
      failures: health.consecutiveFailures,
    };
  }
  if (
    health.lastSuccessAt != null &&
    nowMs - health.lastSuccessAt < OVERPASS_SERVICE_SUCCESS_FRESH_MS &&
    service !== 'overpass-api-de'
  ) {
    return {
      tier: 0,
      latencyMs: health.lastLatencyMs ?? Number.POSITIVE_INFINITY,
      failures: 0,
    };
  }
  return {
    tier: 1,
    latencyMs: Number.POSITIVE_INFINITY,
    failures: 0,
  };
}

/** Default first-launch order. Health ranking never changes this cold-start list. */
export function getDefaultOverpassEndpointOrder(): readonly string[] {
  return OVERPASS_ENDPOINTS;
}

export function getRankedOverpassEndpoints(nowMs: number = Date.now()): string[] {
  return OVERPASS_ENDPOINTS.map((endpoint, index) => ({ endpoint, index }))
    .sort((left, right) => {
      const leftPref = servicePreference(overpassServiceId(left.endpoint), nowMs);
      const rightPref = servicePreference(overpassServiceId(right.endpoint), nowMs);
      if (leftPref.tier !== rightPref.tier) return leftPref.tier - rightPref.tier;
      if (leftPref.latencyMs !== rightPref.latencyMs) return leftPref.latencyMs - rightPref.latencyMs;
      if (leftPref.failures !== rightPref.failures) return leftPref.failures - rightPref.failures;
      return left.index - right.index;
    })
    .map((item) => item.endpoint);
}

function nextOverpassEndpointIndex(
  attempted: ReadonlySet<number>,
  inFlightEndpoints: readonly string[],
  nowMs: number = Date.now()
): number | null {
  const attemptedEndpoints = [...attempted].map((index) => OVERPASS_ENDPOINTS[index]);
  const ranked = getRankedOverpassEndpoints(nowMs);
  for (const candidate of ranked) {
    const index = OVERPASS_ENDPOINTS.indexOf(candidate as (typeof OVERPASS_ENDPOINTS)[number]);
    if (index < 0 || attempted.has(index)) continue;
    if (
      canStartOverlappingOverpassHost({
        candidate,
        inFlightEndpoints,
        attemptedEndpoints,
      })
    ) {
      return index;
    }
  }
  return null;
}

/**
 * Safe production diagnostic token (no coords, URLs, bodies, or secrets).
 * Examples: `HTTP 406@lz4`, `timeout@overpass`, `empty@fr`.
 */
export function formatCourtLoadDiag(parts: {
  host: OverpassHostLabel;
  category: 'http' | 'timeout' | 'network' | 'invalid_json' | 'empty';
  status?: number;
}): string {
  const { host, category, status } = parts;
  if (category === 'http' && status != null) return `HTTP ${status}@${host}`;
  if (category === 'timeout') return `timeout@${host}`;
  if (category === 'network') return `network@${host}`;
  if (category === 'invalid_json') return `invalid_json@${host}`;
  return `empty@${host}`;
}

/** Append `[diag]` for TestFlight/error UI; leave message unchanged when diag is empty. */
export function withCourtLoadDiag(message: string, diag?: string | null): string {
  if (!diag) return message;
  return `${message} [${diag}]`;
}

function errorMessageForStatus(status: number): string {
  if (status === 429) {
    return 'Court data is rate-limited right now. Try again in a moment.';
  }
  if (status === 503 || status === 502 || status === 504) {
    return 'Court service is busy. Tap retry or pan the map to try again.';
  }
  return 'Could not load courts. Check your connection and try again.';
}

type AttemptResult =
  | { ok: true; courts: Court[]; discoveries: CredibleDiscovery[]; emptyDiag?: string }
  | { ok: false; retryable: boolean; error: string; diag?: string };

async function fetchOnce(
  endpoint: string,
  query: string,
  externalSignal?: AbortSignal
): Promise<AttemptResult> {
  const host = overpassHostLabel(endpoint);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort);

  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
        'User-Agent': 'BallOutBasketball/1.0 (com.runit.basketball)',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      const diag = formatCourtLoadDiag({
        host,
        category: 'http',
        status: response.status,
      });
      if (isDevLog()) {
        console.log('[courts] Overpass HTTP error', {
          host,
          status: response.status,
          retryable,
        });
      }
      return {
        ok: false,
        retryable,
        error: errorMessageForStatus(response.status),
        diag,
      };
    }

    let payload: OverpassResponse;
    try {
      payload = (await response.json()) as OverpassResponse;
    } catch {
      return {
        ok: false,
        retryable: true,
        error: 'Could not load courts. Check your connection and try again.',
        diag: formatCourtLoadDiag({ host, category: 'invalid_json' }),
      };
    }

    const elements = payload.elements ?? [];
    const discoveries = filterCredibleDiscoveries(elements);
    const mapped = elements
      .map(elementToCourt)
      .filter((c): c is Court => c !== null);
    const courts = dedupeCourts(mapped);
    if (courts.length === 0) {
      return {
        ok: true,
        courts,
        discoveries,
        emptyDiag: formatCourtLoadDiag({ host, category: 'empty' }),
      };
    }
    return { ok: true, courts, discoveries };
  } catch (err) {
    if (externalSignal?.aborted) {
      return { ok: false, retryable: false, error: 'Request cancelled.' };
    }
    if (isAbortError(err)) {
      return {
        ok: false,
        retryable: true,
        error: 'Court search timed out. Tap retry or pan the map.',
        diag: formatCourtLoadDiag({ host, category: 'timeout' }),
      };
    }
    return {
      ok: false,
      retryable: true,
      error: 'Could not load courts. Check your connection and try again.',
      diag: formatCourtLoadDiag({ host, category: 'network' }),
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Whether the retry loop should continue after a failed attempt.
 * Exported for unit tests — keep in sync with fetchCourtsInRegion.
 */
export function shouldContinueAfterFailure(options: {
  retryable: boolean;
  cancelled: boolean;
  attemptIndex: number;
  endpointCount: number;
}): boolean {
  if (options.cancelled) return false;
  if (options.retryable) return true;
  // Non-retryable (e.g. 406): still try each configured endpoint once.
  return options.attemptIndex + 1 < options.endpointCount;
}

/**
 * Fetch courts for the visible region.
 * Uses an in-memory bbox cache that only hits when the cached query covers
 * the requested bounds. Each configured mirror is tried once (independent
 * hosts, not only the overpass-api.de cluster). Non-retryable HTTP errors
 * (e.g. 406) still advance to the next mirror. Cancel stops immediately.
 * After a failed sequence, that bounds key cools down so repeats do not hammer
 * Overpass. A different area still gets its own attempt. Cancel does not cool
 * down. Pass `force: true` to bypass this key once (Retry).
 * A non-empty success is cached only for OVERPASS_DISCOVERY_REFRESH_MS. That
 * does not mean the area is fully mapped; the next search after the window
 * hits the network again even if those ids were already ingested.
 * Empty Overpass successes continue to the next mirror. A valid empty result is
 * returned only after every endpoint has been tried, and empty lists are not cached.
 * If a request is still running after OVERPASS_HEDGE_DELAY_MS, one hedge request
 * may start against a different service. Aliases of the same service never run
 * together. The first non-empty list wins, and the other in-flight request is aborted.
 * After the first search in a session, recently successful independent services
 * are preferred and recently failed services are tried later. Cold start keeps
 * the default order. The overpass-api.de cluster stays in its later default
 * position unless every independent service is currently deprioritized.
 */
export async function fetchCourtsInRegion(
  region: Region,
  options?: { signal?: AbortSignal; force?: boolean; nowMs?: number }
): Promise<FetchCourtsResult> {
  if (isRegionTooZoomedOut(region)) {
    return { ok: true, courts: [], discoveries: [], fromCache: false };
  }

  const now = options?.nowMs ?? Date.now();

  // Retry (`force`) bypasses memory cache so a fresh Overpass request is made.
  // A hit is only valid inside the discovery refresh window.
  if (!options?.force) {
    const cached = getCachedCourts(region, now);
    if (cached) {
      if (isDevLog()) {
        console.log('[courts] cache hit', {
          key: getBoundsCacheKey(regionToBBox(region)),
          count: cached.length,
        });
      }
      return {
        ok: true,
        courts: cached,
        discoveries: getCachedDiscoveries(region, now) ?? [],
        fromCache: true,
      };
    }
  }

  const bbox = regionToBBox(region);
  const boundsKey = getBoundsCacheKey(bbox);
  const keyCooldownUntil = overpassCooldownUntilByKey.get(boundsKey) ?? 0;
  if (!options?.force && now < keyCooldownUntil) {
    if (isDevLog()) {
      console.log('[courts] Overpass cooldown active — skipping network', {
        remainingMs: keyCooldownUntil - now,
      });
    }
    // Failure (not cancel) so useMapCourts can still apply in-bounds fallback.
    return { ok: false, error: OVERPASS_BUSY_ERROR, skippedCooldown: true };
  }

  const query = buildOverpassQuery(bbox);
  const startedAt = Date.now();
  let lastError = 'Could not load courts. Check your connection and try again.';
  let lastDiag: string | undefined;
  let lastEmpty:
    | { courts: Court[]; discoveries: CredibleDiscovery[]; emptyDiag?: string }
    | null = null;

  if (isDevLog()) {
    console.log('[courts] search started', { force: !!options?.force });
  }

  type InFlightAttempt = {
    index: number;
    endpoint: string;
    controller: AbortController;
    startedAt: number;
    promise: Promise<{ index: number; result: AttemptResult }>;
  };

  const attempted = new Set<number>();
  const inFlight = new Map<number, InFlightAttempt>();
  const emptyByIndex = new Map<
    number,
    { courts: Court[]; discoveries: CredibleDiscovery[]; emptyDiag?: string }
  >();
  let winner: {
    index: number;
    courts: Court[];
    discoveries: CredibleDiscovery[];
  } | null = null;
  let startedAny = false;
  let fillReadyAt = Number.POSITIVE_INFINITY;

  const inFlightEndpoints = () => [...inFlight.values()].map((item) => item.endpoint);

  const abortInFlight = () => {
    for (const item of inFlight.values()) item.controller.abort();
  };

  const settleInFlight = async () => {
    await Promise.allSettled([...inFlight.values()].map((item) => item.promise));
    inFlight.clear();
  };

  const cancelledResult = async (): Promise<FetchCourtsResult> => {
    abortInFlight();
    await settleInFlight();
    return { ok: false, error: 'Request cancelled.' };
  };

  const startAttempt = (index: number) => {
    const endpoint = OVERPASS_ENDPOINTS[index];
    attempted.add(index);
    startedAny = true;
    const controller = new AbortController();
    const onSearchAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onSearchAbort, { once: true });
    if (options?.signal?.aborted) controller.abort();
    const promise = fetchOnce(endpoint, query, controller.signal).then((result) => ({
      index,
      result,
    }));
    inFlight.set(index, {
      index,
      endpoint,
      controller,
      startedAt: Date.now(),
      promise,
    });
    if (isDevLog()) {
      console.log('[courts] Overpass attempt started', {
        host: overpassHostLabel(endpoint),
        inFlight: inFlight.size,
      });
    }
  };

  const startNextIfReady = (requireFillDelay: boolean) => {
    if (winner || options?.signal?.aborted) return false;
    if (inFlight.size >= OVERPASS_MAX_CONCURRENT) return false;
    if (requireFillDelay && Date.now() < fillReadyAt) return false;
    const nextIndex = nextOverpassEndpointIndex(attempted, inFlightEndpoints());
    if (nextIndex == null) return false;
    startAttempt(nextIndex);
    return true;
  };

  const abortRace = options?.signal
    ? new Promise<'abort'>((resolve) => {
        if (options.signal?.aborted) {
          resolve('abort');
          return;
        }
        options.signal?.addEventListener('abort', () => resolve('abort'), { once: true });
      })
    : null;

  while (!winner) {
    if (options?.signal?.aborted) {
      return await cancelledResult();
    }

    if (inFlight.size === 0) {
      const nextIndex = nextOverpassEndpointIndex(attempted, []);
      if (nextIndex == null) break;
      if (startedAny) {
        const remainingFillMs = Number.isFinite(fillReadyAt)
          ? fillReadyAt - Date.now()
          : RETRY_BASE_DELAY_MS;
        const waitMs = Math.max(RETRY_BASE_DELAY_MS, remainingFillMs);
        if (waitMs > 0) await sleep(waitMs);
        if (options?.signal?.aborted) return await cancelledResult();
      }
      startAttempt(nextIndex);
      fillReadyAt = Number.POSITIVE_INFINITY;
      continue;
    }

    const oldestElapsed = Math.max(
      ...[...inFlight.values()].map((item) => Date.now() - item.startedAt)
    );
    if (
      shouldStartOverpassHedge({
        elapsedMs: oldestElapsed,
        inFlightCount: inFlight.size,
        hasWinner: false,
      })
    ) {
      startNextIfReady(false);
    } else if (inFlight.size < OVERPASS_MAX_CONCURRENT) {
      startNextIfReady(true);
    }

    type RaceResult =
      | { type: 'done'; index: number; result: AttemptResult }
      | { type: 'hedge' }
      | { type: 'fill' }
      | { type: 'abort' };

    const racers: Promise<RaceResult>[] = [...inFlight.values()].map((item) =>
      item.promise.then((value) => ({ type: 'done' as const, ...value }))
    );

    if (
      inFlight.size < OVERPASS_MAX_CONCURRENT &&
      nextOverpassEndpointIndex(attempted, inFlightEndpoints()) != null
    ) {
      const hedgeWaitMs = Math.max(0, OVERPASS_HEDGE_DELAY_MS - oldestElapsed);
      if (hedgeWaitMs > 0) {
        racers.push(sleep(hedgeWaitMs).then(() => ({ type: 'hedge' as const })));
      }
      const fillWaitMs = Math.max(0, fillReadyAt - Date.now());
      if (Number.isFinite(fillWaitMs) && fillWaitMs > 0) {
        racers.push(sleep(fillWaitMs).then(() => ({ type: 'fill' as const })));
      }
    }

    if (abortRace) {
      racers.push(abortRace.then(() => ({ type: 'abort' as const })));
    }

    const raced = await Promise.race(racers);

    if (raced.type === 'abort' || options?.signal?.aborted) {
      return await cancelledResult();
    }

    if (raced.type === 'hedge' || raced.type === 'fill') {
      continue;
    }

    const finishedAttempt = inFlight.get(raced.index);
    const attemptLatencyMs = finishedAttempt
      ? Date.now() - finishedAttempt.startedAt
      : 0;
    inFlight.delete(raced.index);
    const endpoint = OVERPASS_ENDPOINTS[raced.index];
    const result = raced.result;

    if (!result.ok && result.error === 'Request cancelled.') {
      if (options?.signal?.aborted) return await cancelledResult();
      continue;
    }

    if (result.ok) {
      // A valid empty list is not proof the area has no courts. Try the next mirror.
      if (result.courts.length === 0) {
        emptyByIndex.set(raced.index, {
          courts: result.courts,
          discoveries: result.discoveries,
          emptyDiag: result.emptyDiag,
        });
        if (isDevLog()) {
          console.log('[courts] empty Overpass list — trying next mirror', {
            durationMs: Date.now() - startedAt,
            attempt: raced.index + 1,
            host: overpassHostLabel(endpoint),
          });
        }
        fillReadyAt = Date.now() + RETRY_BASE_DELAY_MS;
        continue;
      }

      winner = {
        index: raced.index,
        courts: result.courts,
        discoveries: result.discoveries,
      };
      recordOverpassServiceSuccess(endpoint, attemptLatencyMs);
      abortInFlight();
      await settleInFlight();
      break;
    }

    lastError = result.error;
    lastDiag = result.diag;
    recordOverpassServiceFailure(endpoint, overpassFailureKindFromDiag(result.diag));
    if (isDevLog()) {
      console.log('[courts] attempt failed', {
        attempt: raced.index + 1,
        host: overpassHostLabel(endpoint),
        error: result.error,
        diag: result.diag,
        retryable: result.retryable,
        durationMs: Date.now() - startedAt,
      });
    }

    if (
      !shouldContinueAfterFailure({
        retryable: result.retryable,
        cancelled: false,
        attemptIndex: raced.index,
        endpointCount: OVERPASS_ENDPOINTS.length,
      })
    ) {
      abortInFlight();
      await settleInFlight();
      break;
    }

    fillReadyAt = Date.now() + RETRY_BASE_DELAY_MS;
  }

  if (winner) {
    if (options?.signal?.aborted) {
      return { ok: false, error: 'Request cancelled.' };
    }
    overpassCooldownUntilByKey.delete(boundsKey);
    setCachedCourts(region, winner.courts, winner.discoveries);
    if (isDevLog()) {
      console.log('[courts] request success', {
        durationMs: Date.now() - startedAt,
        resultCount: winner.courts.length,
        attempt: winner.index + 1,
        host: overpassHostLabel(OVERPASS_ENDPOINTS[winner.index]),
        empty: false,
      });
    }
    return {
      ok: true,
      courts: winner.courts,
      discoveries: winner.discoveries,
      fromCache: false,
    };
  }

  if (emptyByIndex.size > 0) {
    const lastEmptyIndex = Math.max(...emptyByIndex.keys());
    lastEmpty = emptyByIndex.get(lastEmptyIndex) ?? null;
  }

  // Every mirror answered, and none had usable courts. Keep the empty success
  // uncached so fallback can still apply, and do not start a failure cooldown.
  if (lastEmpty) {
    overpassCooldownUntilByKey.delete(boundsKey);
    return {
      ok: true,
      courts: lastEmpty.courts,
      discoveries: lastEmpty.discoveries,
      fromCache: false,
      emptyDiag: lastEmpty.emptyDiag,
    };
  }

  // Do not cool down on cancel — only this bounds key, after a real failure.
  if (lastError !== 'Request cancelled.') {
    overpassCooldownUntilByKey.set(boundsKey, now + OVERPASS_COOLDOWN_MS);
    if (isDevLog()) {
      console.log('[courts] Overpass cooldown started', {
        cooldownMs: OVERPASS_COOLDOWN_MS,
        error: lastError,
        diag: lastDiag,
      });
    }
  }

  return { ok: false, error: lastError, diag: lastDiag };
}

/** Test-only: clear in-memory cache, cooldown, and service health between cases. */
export function __resetOverpassCourtsTestState(): void {
  courtsCache.clear();
  overpassCooldownUntilByKey.clear();
  overpassServiceHealth.clear();
}

/** Test-only: drop cached court lists while keeping service health. */
export function __clearOverpassCourtsCacheForTests(): void {
  courtsCache.clear();
}

/** Street-suffix tokens ignored so "66 Aberdeen Dr" can match "Aberdeen". */
const QUERY_SKIP_TOKENS = new Set([
  'st',
  'st.',
  'rd',
  'rd.',
  'dr',
  'dr.',
  'ave',
  'ave.',
  'blvd',
  'blvd.',
  'ln',
  'ln.',
  'ct',
  'ct.',
  'way',
  'pl',
  'pl.',
  'pkwy',
  'hwy',
]);

function courtSearchHaystack(court: Court): string {
  const addr = court.address;
  // Ignore placeholder copy so search only matches real name/street/city/place text.
  const searchableAddr =
    !addr || addr === 'Address unavailable' || addr === 'Finding address...' ? '' : addr;
  return `${court.name} ${searchableAddr}`.toLowerCase();
}

/** Significant query tokens: length ≥ 3, not street-suffix abbreviations. */
function significantQueryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,./#+]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !QUERY_SKIP_TOKENS.has(t));
}

/**
 * Case-insensitive match on court name + address (street / city / park / place).
 * Full-string substring OR every significant token must appear (so partial street works).
 */
export function filterCourtsByQuery(courts: Court[], query: string): Court[] {
  const q = query.trim().toLowerCase();
  if (!q) return courts;

  const tokens = significantQueryTokens(q);

  return courts.filter((c) => {
    const haystack = courtSearchHaystack(c);
    if (haystack.includes(q)) return true;
    if (tokens.length === 0) return false;
    return tokens.every((token) => haystack.includes(token));
  });
}
