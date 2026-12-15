/** Pure ingest helpers shared by the Edge Function and offline tests. */

export const MAX_OSM_IDS_PER_REQUEST = 40;
export const RATE_LIMIT_MAX_REQUESTS = 10;
export const RATE_LIMIT_WINDOW_SECONDS = 600;
export const GLOBAL_RATE_LIMIT_MAX_REQUESTS = 100;
export const GLOBAL_RATE_LIMIT_WINDOW_SECONDS = 600;
/** Re-fetch existing verified courts at most once per week. */
export const COURT_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Abort one mirror re-fetch after this long.
 * The id query allows 25s (`[timeout:25]`), and the phone allows 20s for discovery.
 * 30s lets that query finish and the body arrive instead of dropping a list the
 * client already fetched.
 */
export const OVERPASS_TIMEOUT_MS = 30_000;
/**
 * Wall-clock budget for every mirror tried by one re-fetch.
 * The function returns overpass_unavailable when this deadline passes, before
 * the 150s gateway timeout. A new mirror is not started after it expires.
 */
export const OVERPASS_SEQUENCE_DEADLINE_MS = 40_000;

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

export type OsmElementType = 'node' | 'way';

export type OsmIdentity = {
  type: OsmElementType;
  id: number;
};

export type OverpassElement = {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
};

export type CourtUpsertRow = {
  name: string;
  latitude: number;
  longitude: number;
  address: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  source: 'overpass';
  source_id: string;
  verification_status: 'verified';
  updated_at: string;
};

export type CourtVerificationStatus = 'unverified' | 'verified' | 'rejected';

export type ExistingCourtRecord = {
  source_id: string;
  updatedAtMs: number | null;
  verification_status: CourtVerificationStatus | null;
};

/** True when the partitioned fetch set requires an Overpass round-trip (and thus global budget). */
export function needsOverpassFetch(toFetchCount: number): boolean {
  return toFetchCount > 0;
}

export function parseOsmIdentities(input: unknown): {
  identities: OsmIdentity[];
  rejected: number;
} {
  if (!Array.isArray(input)) {
    return { identities: [], rejected: 0 };
  }

  const seen = new Set<string>();
  const identities: OsmIdentity[] = [];
  let rejected = 0;

  for (const item of input) {
    if (!item || typeof item !== 'object') {
      rejected += 1;
      continue;
    }
    const raw = item as { type?: unknown; id?: unknown };
    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    const idNum =
      typeof raw.id === 'number'
        ? raw.id
        : typeof raw.id === 'string' && /^\d+$/.test(raw.id.trim())
          ? Number(raw.id.trim())
          : NaN;

    if ((type !== 'node' && type !== 'way') || !Number.isInteger(idNum) || idNum <= 0) {
      rejected += 1;
      continue;
    }

    const key = `${type}/${idNum}`;
    if (seen.has(key)) {
      // Duplicate in the same request — skipped later, not rejected.
      continue;
    }
    seen.add(key);
    identities.push({ type, id: idNum });
  }

  return { identities, rejected };
}

export function enforceIdCap(identities: OsmIdentity[]): {
  accepted: OsmIdentity[];
  truncated: number;
} {
  if (identities.length <= MAX_OSM_IDS_PER_REQUEST) {
    return { accepted: identities, truncated: 0 };
  }
  return {
    accepted: identities.slice(0, MAX_OSM_IDS_PER_REQUEST),
    truncated: identities.length - MAX_OSM_IDS_PER_REQUEST,
  };
}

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

export function coordsFromElement(el: OverpassElement): { latitude: number; longitude: number } | null {
  const latitude = el.lat ?? el.center?.lat;
  const longitude = el.lon ?? el.center?.lon;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  // Reject null-island style junk.
  if (latitude === 0 && longitude === 0) return null;
  return { latitude, longitude };
}

function firstTag(tags: Record<string, string>, keys: string[]): string | null {
  for (const key of keys) {
    const value = tags[key]?.trim();
    if (value) return value;
  }
  return null;
}

export function displayNameFromTags(tags: Record<string, string>): string {
  const named = firstTag(tags, ['name', 'name:en', 'official_name', 'alt_name', 'loc_name']);
  if (named) return named;
  return 'Basketball Court';
}

export function addressFromTags(tags: Record<string, string>): string | null {
  const full = tags['addr:full']?.trim();
  if (full) return full;
  const number = tags['addr:housenumber']?.trim() ?? '';
  const street = tags['addr:street']?.trim() ?? '';
  const line = [number, street].filter(Boolean).join(' ').trim();
  const city = firstTag(tags, ['addr:city', 'addr:town', 'addr:village']);
  const state = firstTag(tags, ['addr:state', 'addr:province']);
  const locality = [city, state].filter(Boolean).join(', ');
  const parts = [line || null, locality || null].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Build a verified upsert row from a trusted Overpass element, or null if rejected.
 */
export function courtRowFromOverpassElement(
  el: OverpassElement,
  nowIso: string = new Date().toISOString()
): CourtUpsertRow | null {
  const type = el.type === 'node' || el.type === 'way' ? el.type : null;
  const id = typeof el.id === 'number' && Number.isInteger(el.id) && el.id > 0 ? el.id : null;
  if (!type || id == null) return null;

  if (!hasBasketballEvidence(el.tags)) return null;

  const coords = coordsFromElement(el);
  if (!coords) return null;

  const tags = el.tags ?? {};
  return {
    name: displayNameFromTags(tags),
    latitude: coords.latitude,
    longitude: coords.longitude,
    address: addressFromTags(tags),
    city: firstTag(tags, ['addr:city', 'addr:town', 'addr:village']),
    region: firstTag(tags, ['addr:state', 'addr:province']),
    country: firstTag(tags, ['addr:country', 'is_in:country_code', 'is_in:country']),
    source: 'overpass',
    source_id: `${type}/${id}`,
    verification_status: 'verified',
    updated_at: nowIso,
  };
}

export function buildOverpassIdsQuery(identities: OsmIdentity[]): string {
  const nodeIds = identities.filter((i) => i.type === 'node').map((i) => i.id);
  const wayIds = identities.filter((i) => i.type === 'way').map((i) => i.id);
  const parts: string[] = [];
  if (nodeIds.length > 0) parts.push(`  node(id:${nodeIds.join(',')});`);
  if (wayIds.length > 0) parts.push(`  way(id:${wayIds.join(',')});`);
  return `
[out:json][timeout:25];
(
${parts.join('\n')}
);
out center;
`.trim();
}

export function sourceIdKey(type: OsmElementType, id: number): string {
  return `${type}/${id}`;
}

export type AuthDecision =
  | { ok: true; userId: string }
  | { ok: false; status: 401; error: 'unauthorized' | 'anonymous_not_allowed' };

/** Decide auth from a Supabase getUser-style result. */
export function decideUserAuth(
  user:
    | {
        id?: string | null;
        role?: string | null;
        is_anonymous?: boolean | null;
      }
    | null
    | undefined
): AuthDecision {
  if (!user || typeof user.id !== 'string' || user.id.length === 0) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  // Reject anon JWT role, literal anonymous id, and Supabase Anonymous Sign-In users.
  if (user.role === 'anon' || user.id === 'anonymous' || user.is_anonymous === true) {
    return { ok: false, status: 401, error: 'anonymous_not_allowed' };
  }
  return { ok: true, userId: user.id };
}

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  request_count: number;
  global_remaining?: number;
  reason?: string;
};

export function interpretRateLimitResult(data: unknown): RateLimitDecision {
  if (!data || typeof data !== 'object') {
    return { allowed: false, remaining: 0, request_count: 0, reason: 'rate_limit_unavailable' };
  }
  const row = data as Record<string, unknown>;
  return {
    allowed: row.allowed === true,
    remaining: typeof row.remaining === 'number' ? row.remaining : 0,
    request_count: typeof row.request_count === 'number' ? row.request_count : 0,
    global_remaining: typeof row.global_remaining === 'number' ? row.global_remaining : undefined,
    reason: typeof row.reason === 'string' ? row.reason : undefined,
  };
}

export type RateLimitWindowState = {
  windowStartedAtMs: number;
  requestCount: number;
};

/** Simulate a fixed window counter (mirrors SQL per-bucket semantics). */
export function applyRateLimitWindow(
  state: RateLimitWindowState | null,
  nowMs: number,
  maxRequests: number,
  windowMs: number,
  blockedReason: string
): {
  next: RateLimitWindowState;
  decision: RateLimitDecision;
} {
  let windowStartedAtMs = state?.windowStartedAtMs ?? nowMs;
  let requestCount = state?.requestCount ?? 0;

  if (!state || windowStartedAtMs <= nowMs - windowMs) {
    windowStartedAtMs = nowMs;
    requestCount = 0;
  }

  if (requestCount >= maxRequests) {
    return {
      next: { windowStartedAtMs, requestCount },
      decision: {
        allowed: false,
        remaining: 0,
        request_count: requestCount,
        reason: blockedReason,
      },
    };
  }

  requestCount += 1;
  return {
    next: { windowStartedAtMs, requestCount },
    decision: {
      allowed: true,
      remaining: Math.max(maxRequests - requestCount, 0),
      request_count: requestCount,
    },
  };
}

/**
 * Simulate combined global + per-user limits (global checked first; user block
 * does not consume global — mirrors SQL).
 */
export function applyCombinedRateLimits(
  globalState: RateLimitWindowState | null,
  userState: RateLimitWindowState | null,
  nowMs: number,
  opts: {
    userMax?: number;
    userWindowMs?: number;
    globalMax?: number;
    globalWindowMs?: number;
  } = {}
): {
  nextGlobal: RateLimitWindowState;
  nextUser: RateLimitWindowState;
  decision: RateLimitDecision;
} {
  const userMax = opts.userMax ?? RATE_LIMIT_MAX_REQUESTS;
  const userWindowMs = opts.userWindowMs ?? RATE_LIMIT_WINDOW_SECONDS * 1000;
  const globalMax = opts.globalMax ?? GLOBAL_RATE_LIMIT_MAX_REQUESTS;
  const globalWindowMs = opts.globalWindowMs ?? GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000;

  const globalProbe = applyRateLimitWindow(
    globalState,
    nowMs,
    globalMax,
    globalWindowMs,
    'global_rate_limited'
  );
  if (!globalProbe.decision.allowed) {
    return {
      nextGlobal: globalProbe.next,
      nextUser: userState ?? { windowStartedAtMs: nowMs, requestCount: 0 },
      decision: {
        ...globalProbe.decision,
        global_remaining: 0,
      },
    };
  }

  // Peek user limit without yet committing global — if user blocked, revert global consume.
  let userWindowStartedAtMs = userState?.windowStartedAtMs ?? nowMs;
  let userCount = userState?.requestCount ?? 0;
  if (!userState || userWindowStartedAtMs <= nowMs - userWindowMs) {
    userWindowStartedAtMs = nowMs;
    userCount = 0;
  }
  if (userCount >= userMax) {
    // Restore global to pre-consume state.
    const restoredGlobal = globalState ?? { windowStartedAtMs: nowMs, requestCount: 0 };
    let gStarted = restoredGlobal.windowStartedAtMs;
    let gCount = restoredGlobal.requestCount;
    if (!globalState || gStarted <= nowMs - globalWindowMs) {
      gStarted = nowMs;
      gCount = 0;
    }
    return {
      nextGlobal: { windowStartedAtMs: gStarted, requestCount: gCount },
      nextUser: { windowStartedAtMs: userWindowStartedAtMs, requestCount: userCount },
      decision: {
        allowed: false,
        remaining: 0,
        request_count: userCount,
        global_remaining: Math.max(globalMax - gCount, 0),
        reason: 'rate_limited',
      },
    };
  }

  userCount += 1;
  return {
    nextGlobal: globalProbe.next,
    nextUser: { windowStartedAtMs: userWindowStartedAtMs, requestCount: userCount },
    decision: {
      allowed: true,
      remaining: Math.max(userMax - userCount, 0),
      request_count: userCount,
      global_remaining: globalProbe.decision.remaining,
    },
  };
}

export type ExistingLookupResult =
  | { ok: true; bySourceId: Map<string, ExistingCourtRecord> }
  | { ok: false; error: 'lookup_failed' };

function parseVerificationStatus(value: unknown): CourtVerificationStatus | null {
  if (value === 'unverified' || value === 'verified' || value === 'rejected') {
    return value;
  }
  return null;
}

/** Parse a courts select payload into an existing-record map (fail closed on bad input). */
export function parseExistingCourtsLookup(data: unknown, error: unknown): ExistingLookupResult {
  if (error) {
    return { ok: false, error: 'lookup_failed' };
  }
  if (!Array.isArray(data)) {
    return { ok: false, error: 'lookup_failed' };
  }

  const bySourceId = new Map<string, ExistingCourtRecord>();
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const sourceId = (row as { source_id?: unknown }).source_id;
    if (typeof sourceId !== 'string' || sourceId.length === 0) continue;
    const updatedRaw = (row as { updated_at?: unknown }).updated_at;
    let updatedAtMs: number | null = null;
    if (typeof updatedRaw === 'string' || typeof updatedRaw === 'number') {
      const parsed = new Date(updatedRaw).getTime();
      updatedAtMs = Number.isFinite(parsed) ? parsed : null;
    }
    const verification_status = parseVerificationStatus(
      (row as { verification_status?: unknown }).verification_status
    );
    bySourceId.set(sourceId, { source_id: sourceId, updatedAtMs, verification_status });
  }
  return { ok: true, bySourceId };
}

/**
 * Decide which IDs need Overpass:
 * - missing → fetch (new)
 * - rejected → never fetch / never upsert (preserve rejection)
 * - verified + fresh → skip
 * - verified + stale → refresh fetch
 * - unverified → fetch so Overpass can promote to verified (never weaken)
 */
export function partitionIdentitiesForFetch(
  identities: OsmIdentity[],
  existing: Map<string, ExistingCourtRecord>,
  nowMs: number,
  refreshAfterMs: number = COURT_REFRESH_AFTER_MS
): {
  toFetch: OsmIdentity[];
  skippedFresh: number;
  skippedRejected: number;
  refreshCount: number;
} {
  const toFetch: OsmIdentity[] = [];
  let skippedFresh = 0;
  let skippedRejected = 0;
  let refreshCount = 0;

  for (const identity of identities) {
    const key = sourceIdKey(identity.type, identity.id);
    const record = existing.get(key);
    if (!record) {
      toFetch.push(identity);
      continue;
    }

    if (record.verification_status === 'rejected') {
      skippedRejected += 1;
      continue;
    }

    if (record.verification_status === 'unverified' || record.verification_status == null) {
      // Allow Overpass to strengthen unverified → verified; never write a weaker status.
      toFetch.push(identity);
      continue;
    }

    // verified (or unexpected status treated cautiously via updated_at freshness)
    const updatedAtMs = record.updatedAtMs;
    const isStale =
      updatedAtMs == null || !Number.isFinite(updatedAtMs) || nowMs - updatedAtMs >= refreshAfterMs;
    if (isStale) {
      toFetch.push(identity);
      refreshCount += 1;
    } else {
      skippedFresh += 1;
    }
  }

  return { toFetch, skippedFresh, skippedRejected, refreshCount };
}

/** Short mirror label for logs. Never a full URL. */
export type OverpassMirrorHost = 'fr' | 'mailru' | 'private' | 'kumi' | 'overpass' | 'lz4' | 'other';

export type OverpassAttemptError = 'timeout' | 'network' | 'invalid_json' | 'http_error' | 'empty';

/** One mirror try. Safe to log and return: host label, status, timing, and outcome only. */
export type OverpassAttempt = {
  host: OverpassMirrorHost;
  duration_ms: number;
  ok: boolean;
  status: number | null;
  error?: OverpassAttemptError;
};

export const OVERPASS_UNAVAILABLE_ERROR = 'overpass_unavailable';

export function overpassMirrorHost(endpoint: string): OverpassMirrorHost {
  if (endpoint.includes('openstreetmap.fr')) return 'fr';
  if (endpoint.includes('mail.ru')) return 'mailru';
  if (endpoint.includes('private.coffee')) return 'private';
  if (endpoint.includes('kumi.systems')) return 'kumi';
  if (endpoint.includes('lz4.')) return 'lz4';
  if (endpoint.includes('overpass-api.de')) return 'overpass';
  return 'other';
}

/** Copy only the diagnostic fields so a log line cannot carry tokens or headers. */
export function publicOverpassAttempt(attempt: OverpassAttempt): OverpassAttempt {
  const safe: OverpassAttempt = {
    host: attempt.host,
    duration_ms: Math.max(0, Math.round(attempt.duration_ms)),
    ok: attempt.ok === true,
    status: typeof attempt.status === 'number' ? attempt.status : null,
  };
  if (!safe.ok && attempt.error) safe.error = attempt.error;
  return safe;
}

export type MirrorProbe =
  | { ok: true; status: number; duration_ms: number; elements: OverpassElement[] }
  | { ok: false; status: number | null; duration_ms: number; error: OverpassAttemptError };

export type MirrorSequenceResult = {
  attempts: OverpassAttempt[];
  elements: OverpassElement[] | null;
  outcome: 'elements' | 'not_found' | 'unavailable';
  reason: OverpassAttemptError | null;
};

function attemptFromProbe(endpoint: string, probe: MirrorProbe, error?: OverpassAttemptError): OverpassAttempt {
  return publicOverpassAttempt({
    host: overpassMirrorHost(endpoint),
    duration_ms: probe.duration_ms,
    ok: error ? false : probe.ok,
    status: probe.status,
    error,
  });
}

/** Remaining wall-clock time for the next mirror. Does not use reported durations. */
function mirrorTimeoutFromClock(
  startedAt: number,
  now: number,
  deadlineMs: number,
  perAttemptTimeoutMs: number
): { start: boolean; timeoutMs: number } {
  const remaining = deadlineMs - (now - startedAt);
  if (remaining <= 0) return { start: false, timeoutMs: 0 };
  return { start: true, timeoutMs: Math.min(perAttemptTimeoutMs, remaining) };
}

/**
 * Abort the in-flight probe at timeoutMs even if the probe ignores its own timer.
 * timeoutMs is min(per-attempt cap, time left on the shared wall clock).
 */
function runBoundedProbe(
  endpoint: string,
  timeoutMs: number,
  probe: (endpoint: string, timeoutMs: number, signal: AbortSignal) => Promise<MirrorProbe>
): Promise<MirrorProbe> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  return new Promise((resolve) => {
    const finish = (result: MirrorProbe) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      resolve(result);
    };

    timer = setTimeout(() => {
      controller.abort();
      finish({
        ok: false,
        status: null,
        duration_ms: timeoutMs,
        error: 'timeout',
      });
    }, timeoutMs);

    Promise.resolve()
      .then(() => probe(endpoint, timeoutMs, controller.signal))
      .then(
      (result) => {
        if (controller.signal.aborted) {
          finish({
            ok: false,
            status: null,
            duration_ms: result.duration_ms,
            error: 'timeout',
          });
          return;
        }
        finish(result);
      },
      () => {
        controller.abort();
        finish({
          ok: false,
          status: null,
          duration_ms: timeoutMs,
          error: 'network',
        });
      }
    );
  });
}

/**
 * Try each mirror until one returns elements or the shared wall-clock deadline
 * passes. Fast failures move on to the next independent mirror. A new mirror
 * is not started after the deadline. An in-flight fetch is aborted when its
 * attempt budget ends, which is the shared deadline when that is sooner than
 * the 30s per-mirror cap. Deadline expiry is overpass_unavailable.
 */
export async function runOverpassMirrorSequence(
  endpoints: readonly string[],
  probe: (endpoint: string, timeoutMs: number, signal: AbortSignal) => Promise<MirrorProbe>,
  options?: { deadlineMs?: number; perAttemptTimeoutMs?: number }
): Promise<MirrorSequenceResult> {
  const deadlineMs = options?.deadlineMs ?? OVERPASS_SEQUENCE_DEADLINE_MS;
  const perAttemptTimeoutMs = options?.perAttemptTimeoutMs ?? OVERPASS_TIMEOUT_MS;
  const startedAt = Date.now();
  const attempts: OverpassAttempt[] = [];

  for (const endpoint of endpoints) {
    const budget = mirrorTimeoutFromClock(startedAt, Date.now(), deadlineMs, perAttemptTimeoutMs);
    if (!budget.start) {
      return { attempts, elements: null, outcome: 'unavailable', reason: 'timeout' };
    }
    const result = await runBoundedProbe(endpoint, budget.timeoutMs, probe);
    if (result.ok && result.elements.length > 0) {
      attempts.push(attemptFromProbe(endpoint, result));
      return { attempts, elements: result.elements, outcome: 'elements', reason: null };
    }
    if (result.ok) {
      attempts.push(attemptFromProbe(endpoint, result, 'empty'));
    } else {
      attempts.push(attemptFromProbe(endpoint, result, result.error));
    }
    if (Date.now() - startedAt >= deadlineMs) {
      return { attempts, elements: null, outcome: 'unavailable', reason: 'timeout' };
    }
  }

  if (attempts.length > 0 && attempts.every((attempt) => attempt.error === 'empty')) {
    return { attempts, elements: [], outcome: 'not_found', reason: 'empty' };
  }

  let reason: OverpassAttemptError | null = null;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const error = attempts[i]?.error;
    if (error && error !== 'empty') {
      reason = error;
      break;
    }
  }

  return {
    attempts,
    elements: null,
    outcome: 'unavailable',
    reason: reason ?? 'network',
  };
}

/** Identities the client should send again after a temporary Overpass failure. */
export function retryIdentities(identities: OsmIdentity[]): { type: OsmElementType; id: number }[] {
  return identities.map((identity) => ({ type: identity.type, id: identity.id }));
}

/**
 * Split a successful Overpass answer into verified rows and permanent rejects.
 * Missing elements and tags without basketball evidence are rejects, not retries.
 */
export function classifyIngestElements(
  identities: OsmIdentity[],
  elements: OverpassElement[],
  nowIso: string
): { rows: CourtUpsertRow[]; rejected: number } {
  const byKey = new Map<string, OverpassElement>();
  for (const el of elements) {
    if ((el.type === 'node' || el.type === 'way') && typeof el.id === 'number') {
      byKey.set(sourceIdKey(el.type, el.id), el);
    }
  }

  const rows: CourtUpsertRow[] = [];
  const seen = new Set<string>();
  let rejected = 0;

  for (const identity of identities) {
    const el = byKey.get(sourceIdKey(identity.type, identity.id));
    if (!el) {
      rejected += 1;
      continue;
    }
    const row = courtRowFromOverpassElement(el, nowIso);
    if (!row || seen.has(row.source_id)) {
      rejected += 1;
      continue;
    }
    seen.add(row.source_id);
    rows.push(row);
  }

  return { rows, rejected };
}
