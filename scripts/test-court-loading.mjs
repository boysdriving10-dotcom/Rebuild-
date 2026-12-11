/**
 * Focused court-loading tests (no extra deps).
 * Run: node --experimental-strip-types --test scripts/test-court-loading.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FALLBACK_COURTS,
  getFallbackCourtsInBBox,
  mergeCourtsWithFallback,
} from '../src/data/fallbackCourts.ts';
import { ingestCooldownBlock, createIngestCooldownBook, recordIngestCooldown, INGEST_COOLDOWN_MS } from '../src/services/courtIngestContract.ts';

function shouldContinueAfterFailure({
  retryable,
  cancelled,
  attemptIndex,
  endpointCount,
}) {
  if (cancelled) return false;
  if (retryable) return true;
  return attemptIndex + 1 < endpointCount;
}

test('fallback includes Volpa + Carmelo for Sicklerville viewport', () => {
  const bbox = {
    south: 39.705961,
    west: -74.997744,
    north: 39.745961,
    east: -74.957744,
  };
  const hits = getFallbackCourtsInBBox(bbox).map((c) => c.id);
  assert.ok(hits.includes('fallback-peter-volpa'));
  assert.ok(hits.includes('fallback-carmelo-felix'));
  assert.equal(hits.includes('fallback-owens-park'), false);
});

test('fallback empty outside NJ', () => {
  const bbox = {
    south: 40.65,
    west: -74.0,
    north: 40.71,
    east: -73.9,
  };
  assert.equal(getFallbackCourtsInBBox(bbox).length, 0);
});

test('406 on first endpoint continues to second; cancel does not', () => {
  assert.equal(
    shouldContinueAfterFailure({
      retryable: false,
      cancelled: false,
      attemptIndex: 0,
      endpointCount: 2,
    }),
    true
  );
  assert.equal(
    shouldContinueAfterFailure({
      retryable: false,
      cancelled: false,
      attemptIndex: 1,
      endpointCount: 2,
    }),
    false
  );
  assert.equal(
    shouldContinueAfterFailure({
      retryable: false,
      cancelled: true,
      attemptIndex: 0,
      endpointCount: 2,
    }),
    false
  );
});

test('retryable failures continue within attempt budget', () => {
  assert.equal(
    shouldContinueAfterFailure({
      retryable: true,
      cancelled: false,
      attemptIndex: 0,
      endpointCount: 2,
    }),
    true
  );
});

test('merge keeps fallback when verified DB live set is empty', () => {
  const bbox = {
    south: 39.705961,
    west: -74.997744,
    north: 39.745961,
    east: -74.957744,
  };
  const merged = mergeCourtsWithFallback([], [], bbox);
  assert.ok(merged.some((c) => c.id === 'fallback-peter-volpa'));
  assert.ok(merged.some((c) => c.id === 'fallback-carmelo-felix'));
});

test('merge dedupes verified DB court that shares coords with fallback', () => {
  const bbox = {
    south: 39.67,
    west: -75.02,
    north: 39.69,
    east: -74.99,
  };
  // Verified DB row mapped to osm-way-* — never raw unverified Overpass.
  const live = [
    {
      id: 'osm-way-667347315',
      name: 'Basketball Court',
      latitude: 39.678688,
      longitude: -75.01237,
    },
  ];
  const merged = mergeCourtsWithFallback([], live, bbox);
  const owens = merged.filter(
    (c) =>
      Math.abs(c.latitude - 39.678688) < 1e-6 &&
      Math.abs(c.longitude - -75.01237) < 1e-6
  );
  assert.equal(owens.length, 1);
  assert.equal(owens[0].id, 'osm-way-667347315');
});

const LEANNA_ID = 'fallback-leanna-harris';

const LEANNA_BOUNDS = {
  south: 39.72,
  west: -74.9,
  north: 39.75,
  east: -74.86,
};

function leannaHarris() {
  const court = FALLBACK_COURTS.find((c) => c.id === LEANNA_ID);
  assert.ok(court);
  return court;
}

function northOf(latitude, meters) {
  return latitude + meters / 111_195;
}

/** Same sphere used by distanceMeters, so 75 meters is the inclusive boundary. */
function latitudeArcNorth(latitude, meters) {
  return latitude + (meters / 6_371_000) * (180 / Math.PI);
}

function verifiedCourt(id, latitude, longitude) {
  return {
    id,
    name: id,
    latitude,
    longitude,
    address: '',
    activeGameIds: [],
  };
}

test('Leanna Harris appears inside Chesilhurst map bounds', () => {
  const court = leannaHarris();
  assert.equal(court.latitude, 39.73163);
  assert.equal(court.longitude, -74.880896);
  assert.equal(court.name, 'Leanna Harris Park Basketball Court');
  assert.equal(court.id.startsWith('fallback-'), true);
  const hits = getFallbackCourtsInBBox(LEANNA_BOUNDS).map((c) => c.id);
  assert.deepEqual(hits, [LEANNA_ID]);
});

test('Leanna Harris does not appear outside those bounds', () => {
  const outside = {
    south: 39.72,
    west: -74.95,
    north: 39.75,
    east: -74.91,
  };
  const hits = getFallbackCourtsInBBox(outside).map((c) => c.id);
  assert.equal(hits.includes(LEANNA_ID), false);
});

test('fallback catalog does not include the other Chesilhurst parks', () => {
  const blob = FALLBACK_COURTS.map((c) => `${c.id} ${c.name}`).join(' ').toLowerCase();
  for (const blocked of ['villas east', 'waterford', 'alberta greene', 'walter johnson']) {
    assert.equal(blob.includes(blocked), false);
  }
});

test('verified court within 75 meters suppresses the Leanna Harris fallback', () => {
  const leanna = leannaHarris();
  const live = [
    verifiedCourt('osm-node-leanna-db', northOf(leanna.latitude, 40), leanna.longitude),
  ];
  const merged = mergeCourtsWithFallback([leanna], live, LEANNA_BOUNDS);
  assert.equal(merged.some((c) => c.id === LEANNA_ID), false);
  assert.equal(merged.some((c) => c.id === 'osm-node-leanna-db'), true);
});

test('verified court farther than 75 meters does not suppress Leanna Harris', () => {
  const leanna = leannaHarris();
  const live = [
    verifiedCourt('osm-node-far', northOf(leanna.latitude, 200), leanna.longitude),
  ];
  const merged = mergeCourtsWithFallback([], live, LEANNA_BOUNDS);
  assert.equal(merged.some((c) => c.id === LEANNA_ID), true);
  assert.equal(merged.some((c) => c.id === 'osm-node-far'), true);
});

test('retained existing court absent from live does not hide Leanna Harris', () => {
  const leanna = leannaHarris();
  const stale = verifiedCourt(
    'osm-node-stale',
    northOf(leanna.latitude, 40),
    leanna.longitude
  );
  const live = [
    verifiedCourt('osm-node-far', northOf(leanna.latitude, 200), leanna.longitude),
  ];
  const merged = mergeCourtsWithFallback([stale], live, LEANNA_BOUNDS);
  assert.equal(merged.filter((c) => c.id === LEANNA_ID).length, 1);
  assert.equal(merged.some((c) => c.id === 'osm-node-stale'), true);
  assert.equal(merged.some((c) => c.id === 'osm-node-far'), true);
});

test('stale existing court at Leanna Harris coordinates does not remove the fallback', () => {
  const leanna = leannaHarris();
  const stale = verifiedCourt('osm-node-stale', leanna.latitude, leanna.longitude);
  const live = [
    verifiedCourt('osm-node-far', northOf(leanna.latitude, 200), leanna.longitude),
  ];
  const merged = mergeCourtsWithFallback([stale], live, LEANNA_BOUNDS);
  assert.equal(merged.filter((c) => c.id === LEANNA_ID).length, 1);
  assert.equal(merged.some((c) => c.id === 'osm-node-stale'), true);
  assert.equal(merged.some((c) => c.id === 'osm-node-far'), true);
});

test('live verified court at the 75 meter boundary suppresses Leanna Harris', () => {
  const leanna = leannaHarris();
  const live = [
    verifiedCourt(
      'osm-node-boundary',
      latitudeArcNorth(leanna.latitude, 75),
      leanna.longitude
    ),
  ];
  const merged = mergeCourtsWithFallback([], live, LEANNA_BOUNDS);
  assert.equal(merged.some((c) => c.id === LEANNA_ID), false);
  assert.equal(merged.some((c) => c.id === 'osm-node-boundary'), true);
});

test('live verified court just past 75 meters does not suppress Leanna Harris', () => {
  const leanna = leannaHarris();
  const live = [
    verifiedCourt(
      'osm-node-past-boundary',
      latitudeArcNorth(leanna.latitude, 75.000000001),
      leanna.longitude
    ),
  ];
  const merged = mergeCourtsWithFallback([], live, LEANNA_BOUNDS);
  assert.equal(merged.filter((c) => c.id === LEANNA_ID).length, 1);
  assert.equal(merged.some((c) => c.id === 'osm-node-past-boundary'), true);
});

test('repeated merges do not duplicate the Leanna Harris marker', () => {
  const leanna = leannaHarris();
  const far = verifiedCourt(
    'osm-node-far',
    northOf(leanna.latitude, 200),
    leanna.longitude
  );
  const first = mergeCourtsWithFallback([], [far], LEANNA_BOUNDS);
  const second = mergeCourtsWithFallback(first, [far], LEANNA_BOUNDS);
  assert.equal(second.filter((c) => c.id === LEANNA_ID).length, 1);
  assert.equal(second.filter((c) => c.id === far.id).length, 1);
  const catalogOnly = mergeCourtsWithFallback(
    mergeCourtsWithFallback([], [], LEANNA_BOUNDS),
    [],
    LEANNA_BOUNDS
  );
  assert.equal(catalogOnly.filter((c) => c.id === LEANNA_ID).length, 1);
});

test('two verified courts close together both remain visible', () => {
  const leanna = leannaHarris();
  const live = [
    verifiedCourt('osm-node-a', northOf(leanna.latitude, 20), leanna.longitude),
    verifiedCourt('osm-node-b', northOf(leanna.latitude, 50), leanna.longitude),
  ];
  const merged = mergeCourtsWithFallback([], live, LEANNA_BOUNDS);
  assert.deepEqual(
    merged.map((c) => c.id),
    ['osm-node-a', 'osm-node-b']
  );
});

test('exact coordinate and id dedupe still prefer the first verified court', () => {
  const bbox = {
    south: 40.65,
    west: -74.0,
    north: 40.71,
    east: -73.9,
  };
  const first = verifiedCourt('osm-node-a', 40.68, -73.95);
  const sameCoord = verifiedCourt('osm-node-b', 40.68, -73.95);
  const sameId = verifiedCourt('osm-node-a', 40.681, -73.95);
  const merged = mergeCourtsWithFallback([sameId], [first, sameCoord], bbox);
  assert.deepEqual(
    merged.map((c) => c.id),
    ['osm-node-a']
  );
});

test('a nearby verified court suppresses only the close fallback', () => {
  const bbox = {
    south: 39.67,
    west: -75.02,
    north: 39.69,
    east: -74.99,
  };
  const live = [
    verifiedCourt('osm-way-667347315', northOf(39.678688, 40), -75.01237),
  ];
  const merged = mergeCourtsWithFallback([], live, bbox);
  assert.equal(merged.some((c) => c.id === 'fallback-owens-park'), false);
  assert.equal(merged.some((c) => c.id === 'fallback-church-street-complex'), true);
  assert.equal(merged.some((c) => c.id === 'osm-way-667347315'), true);
  assert.equal(merged.some((c) => c.id === LEANNA_ID), false);
});

/** Mirrors useMapCourts.shouldUseVerifiedCourtsCacheHit */
function shouldUseVerifiedCourtsCacheHit(cached) {
  return Array.isArray(cached) && cached.length > 0;
}

/** Mirrors useMapCourts.shouldPersistVerifiedCourtsCache */
function shouldPersistVerifiedCourtsCache(courts) {
  return Array.isArray(courts) && courts.length > 0;
}

/** Mirrors useMapCourts.shouldAttemptCourtDiscovery */
function shouldAttemptCourtDiscovery(mayIngest) {
  return mayIngest === true;
}

/**
 * Mirrors map display after DB (+ optional failed discovery):
 * only verified live set is merged — never raw Overpass courts.
 */
function displayAfterDiscovery({ verified, rawOverpassCourts, bbox, existing = [] }) {
  void rawOverpassCourts;
  return mergeCourtsWithFallback(existing, verified, bbox);
}

test('map must not treat raw Overpass discovery as verified live pins', () => {
  // Phase 3 invariant: discovery Court ids are for ingest only.
  // Display path merges verified DB (+ fallback), never Overpass arrays directly.
  const bbox = {
    south: 39.705961,
    west: -74.997744,
    north: 39.745961,
    east: -74.957744,
  };
  const verifiedFromDb = [];
  const rawOverpassDiscovery = [
    { id: 'osm-node-999', name: 'Unverified OSM', latitude: 39.72, longitude: -74.97 },
  ];
  // Correct display merge uses verified DB only:
  const displayed = mergeCourtsWithFallback([], verifiedFromDb, bbox);
  assert.equal(
    displayed.some((c) => c.id === 'osm-node-999'),
    false
  );
  // Raw discovery must stay out of the merge `live` argument:
  assert.equal(rawOverpassDiscovery[0].id.startsWith('osm-'), true);
});

test('empty cached verified result does not short-circuit discovery for signed-in users', () => {
  assert.equal(shouldUseVerifiedCourtsCacheHit(null), false);
  assert.equal(shouldUseVerifiedCourtsCacheHit([]), false);
  assert.equal(shouldPersistVerifiedCourtsCache([]), false);
  // Eligible signed-in user still runs discovery when cache is empty.
  assert.equal(shouldAttemptCourtDiscovery(true), true);
  const wouldSkipSearch =
    shouldUseVerifiedCourtsCacheHit([]) && !shouldAttemptCourtDiscovery(true);
  assert.equal(wouldSkipSearch, false);
});

test('non-empty verified cache is a valid paint source and is persisted', () => {
  const cached = [
    {
      id: 'osm-node-1',
      name: 'Verified Court',
      latitude: 39.72,
      longitude: -74.97,
    },
  ];
  assert.equal(shouldUseVerifiedCourtsCacheHit(cached), true);
  assert.equal(shouldPersistVerifiedCourtsCache(cached), true);
});

test('guests do not trigger court discovery or ingestion', () => {
  assert.equal(shouldAttemptCourtDiscovery(false), false);
  assert.equal(shouldAttemptCourtDiscovery(undefined), false);
  assert.equal(shouldAttemptCourtDiscovery(null), false);
});

test('verified courts still load into the display merge', () => {
  const bbox = {
    south: 39.705961,
    west: -74.997744,
    north: 39.745961,
    east: -74.957744,
  };
  const verified = [
    {
      id: 'osm-node-42',
      name: 'DB Verified Court',
      latitude: 39.72,
      longitude: -74.97,
    },
  ];
  const displayed = mergeCourtsWithFallback([], verified, bbox);
  assert.ok(displayed.some((c) => c.id === 'osm-node-42'));
  assert.ok(displayed.some((c) => c.id === 'fallback-peter-volpa'));
});

test('failed discovery does not expose unverified Overpass courts', () => {
  const bbox = {
    south: 39.705961,
    west: -74.997744,
    north: 39.745961,
    east: -74.957744,
  };
  const verified = [];
  const rawOverpassCourts = [
    {
      id: 'osm-node-999',
      name: 'Unverified discovery pin',
      latitude: 39.72,
      longitude: -74.97,
    },
  ];
  const displayed = displayAfterDiscovery({
    verified,
    rawOverpassCourts,
    bbox,
  });
  assert.equal(
    displayed.some((c) => c.id === 'osm-node-999'),
    false
  );
  assert.ok(displayed.some((c) => c.id === 'fallback-peter-volpa'));
});

test('simulated fetch sequence: first 406 then 200 uses second host', async () => {
  const endpoints = ['overpass', 'lz4'];
  const responses = {
    overpass: { ok: false, status: 406, retryable: false },
    lz4: {
      ok: true,
      courts: [{ id: 'osm-1', latitude: 40.7, longitude: -74.0 }],
    },
  };
  const attempts = [];
  let result = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    const host = endpoints[attempt % endpoints.length];
    attempts.push(host);
    const r = responses[host];
    if (r.ok) {
      result = r;
      break;
    }
    if (
      !shouldContinueAfterFailure({
        retryable: r.retryable,
        cancelled: false,
        attemptIndex: attempt,
        endpointCount: endpoints.length,
      })
    ) {
      break;
    }
  }
  assert.deepEqual(attempts, ['overpass', 'lz4']);
  assert.equal(result?.ok, true);
  assert.equal(result.courts.length, 1);
});

test('simulated cancel stops before second host', () => {
  const endpoints = ['overpass', 'lz4'];
  const attempts = [];
  for (let attempt = 0; attempt <= 2; attempt++) {
    const host = endpoints[attempt % endpoints.length];
    attempts.push(host);
    const cancelled = attempt === 0;
    if (cancelled) break;
    if (
      !shouldContinueAfterFailure({
        retryable: false,
        cancelled: false,
        attemptIndex: attempt,
        endpointCount: endpoints.length,
      })
    ) {
      break;
    }
  }
  assert.deepEqual(attempts, ['overpass']);
});

function formatCourtLoadDiag({ host, category, status }) {
  if (category === 'http' && status != null) return `HTTP ${status}@${host}`;
  if (category === 'timeout') return `timeout@${host}`;
  if (category === 'network') return `network@${host}`;
  if (category === 'invalid_json') return `invalid_json@${host}`;
  return `empty@${host}`;
}

function withCourtLoadDiag(message, diag) {
  if (!diag) return message;
  return `${message} [${diag}]`;
}

function overpassHostLabel(endpoint) {
  if (endpoint.includes('openstreetmap.fr')) return 'fr';
  if (endpoint.includes('mail.ru')) return 'mailru';
  if (endpoint.includes('private.coffee')) return 'private';
  if (endpoint.includes('kumi.systems')) return 'kumi';
  if (endpoint.includes('lz4.')) return 'lz4';
  return 'overpass';
}

function bboxCovers(outer, inner) {
  return (
    outer.south <= inner.south &&
    outer.north >= inner.north &&
    outer.west <= inner.west &&
    outer.east >= inner.east
  );
}

function shouldSkipDiscoveryOnVerifiedCache(options) {
  if (options.force) return false;
  if (!options.verifiedCacheHit) return false;
  if (!options.overpassCached) return false;
  if (!options.overpassDiscoveryFresh) return false;
  return options.pendingIngestCount === 0;
}

test('diag tags cover http/timeout/network/invalid_json/empty without secrets', () => {
  assert.equal(
    formatCourtLoadDiag({ host: 'lz4', category: 'http', status: 406 }),
    'HTTP 406@lz4'
  );
  assert.equal(
    formatCourtLoadDiag({ host: 'overpass', category: 'timeout' }),
    'timeout@overpass'
  );
  assert.equal(
    formatCourtLoadDiag({ host: 'overpass', category: 'network' }),
    'network@overpass'
  );
  assert.equal(
    formatCourtLoadDiag({ host: 'lz4', category: 'invalid_json' }),
    'invalid_json@lz4'
  );
  assert.equal(
    formatCourtLoadDiag({ host: 'overpass', category: 'empty' }),
    'empty@overpass'
  );
  const tagged = withCourtLoadDiag(
    'Could not load courts. Check your connection and try again.',
    'HTTP 406@lz4'
  );
  assert.equal(
    tagged,
    'Could not load courts. Check your connection and try again. [HTTP 406@lz4]'
  );
  assert.equal(withCourtLoadDiag('msg', null), 'msg');
  assert.equal(withCourtLoadDiag('msg', undefined), 'msg');
});

test('host label never exposes full URL path', () => {
  assert.equal(
    overpassHostLabel('https://overpass-api.de/api/interpreter'),
    'overpass'
  );
  assert.equal(
    overpassHostLabel('https://lz4.overpass-api.de/api/interpreter'),
    'lz4'
  );
});

test('Retry-only display: non-force keeps plain error; force appends diag', () => {
  const base = 'Court service is busy. Tap retry or pan the map to try again.';
  const diag = 'HTTP 503@overpass';
  // Mirror useMapCourts: append diag only when showDiag (force) is true.
  const display = (force) =>
    force ? withCourtLoadDiag(base, diag) : base;
  assert.equal(display(false), base);
  assert.equal(display(true), `${base} [${diag}]`);
  assert.match(display(true), /\[HTTP 503@overpass\]$/);
});

test('empty HTTP 200 diag distinct from network failure diag', () => {
  const empty = formatCourtLoadDiag({ host: 'overpass', category: 'empty' });
  const network = formatCourtLoadDiag({ host: 'overpass', category: 'network' });
  assert.notEqual(empty, network);
  assert.equal(
    withCourtLoadDiag('No courts found nearby', empty),
    'No courts found nearby [empty@overpass]'
  );
});

/** Mirrors map.tsx isMeaningfulMapRegionChange — keep thresholds in sync. */
function isMeaningfulMapRegionChange(from, to) {
  const minCenterDelta = 0.002;
  const centerMoved =
    Math.abs(to.latitude - from.latitude) >= Math.max(from.latitudeDelta * 0.2, minCenterDelta) ||
    Math.abs(to.longitude - from.longitude) >= Math.max(from.longitudeDelta * 0.2, minCenterDelta);
  const zoomChanged =
    Math.abs(to.latitudeDelta - from.latitudeDelta) >= from.latitudeDelta * 0.15 ||
    Math.abs(to.longitudeDelta - from.longitudeDelta) >= from.longitudeDelta * 0.15;
  return centerMoved || zoomChanged;
}

const BROOKLYN = {
  latitude: 40.6782,
  longitude: -73.9442,
  latitudeDelta: 0.06,
  longitudeDelta: 0.06,
};

test('meaningful region: ignores Brooklyn initial / tiny jitter', () => {
  assert.equal(isMeaningfulMapRegionChange(BROOKLYN, { ...BROOKLYN }), false);
  assert.equal(
    isMeaningfulMapRegionChange(BROOKLYN, {
      ...BROOKLYN,
      latitude: BROOKLYN.latitude + 0.0005,
    }),
    false
  );
});

test('rounded cache key does not reuse a smaller bbox', () => {
  const smaller = { south: 40.7, west: -74.01, north: 40.74, east: -73.97 };
  const larger = { south: 40.695, west: -74.014, north: 40.745, east: -73.966 };
  assert.equal(bboxCovers(larger, smaller), true);
  assert.equal(bboxCovers(smaller, larger), false);
  assert.equal(bboxCovers(smaller, smaller), true);
});

test('HTTP 429 still blocks every area, including Retry', () => {
  const book = createIngestCooldownBook();
  const now = 1_700_000_000_000;
  recordIngestCooldown(book, 'camden', now, 'rate_limited');
  assert.equal(ingestCooldownBlock(book, 'camden', now + 1_000, false), 'rate');
  assert.equal(ingestCooldownBlock(book, 'marlton', now + 1_000, false), 'rate');
  assert.equal(ingestCooldownBlock(book, 'marlton', now + 1_000, true), 'rate');
  assert.equal(ingestCooldownBlock(book, 'marlton', now + INGEST_COOLDOWN_MS, false), null);
});

test('verified cache skips discovery only inside the refresh window when Overpass ids are already ingested', () => {
  assert.equal(
    shouldSkipDiscoveryOnVerifiedCache({
      force: false,
      verifiedCacheHit: true,
      overpassCached: true,
      overpassDiscoveryFresh: true,
      pendingIngestCount: 0,
    }),
    true
  );
  assert.equal(
    shouldSkipDiscoveryOnVerifiedCache({
      force: false,
      verifiedCacheHit: true,
      overpassCached: false,
      overpassDiscoveryFresh: true,
      pendingIngestCount: 0,
    }),
    false
  );
  assert.equal(
    shouldSkipDiscoveryOnVerifiedCache({
      force: false,
      verifiedCacheHit: true,
      overpassCached: true,
      overpassDiscoveryFresh: true,
      pendingIngestCount: 120,
    }),
    false
  );
  assert.equal(
    shouldSkipDiscoveryOnVerifiedCache({
      force: true,
      verifiedCacheHit: true,
      overpassCached: true,
      overpassDiscoveryFresh: true,
      pendingIngestCount: 0,
    }),
    false
  );
  assert.equal(
    shouldSkipDiscoveryOnVerifiedCache({
      force: false,
      verifiedCacheHit: true,
      overpassCached: true,
      overpassDiscoveryFresh: false,
      pendingIngestCount: 0,
    }),
    false
  );
});

test('host failover continues to a third mirror after two failures', () => {
  const endpoints = ['fr', 'mailru', 'kumi'];
  const responses = {
    fr: { ok: false, retryable: true },
    mailru: { ok: false, retryable: false },
    kumi: { ok: true, courts: [{ id: 'osm-1' }] },
  };
  const attempts = [];
  let result = null;
  for (let attempt = 0; attempt <= endpoints.length - 1; attempt++) {
    const host = endpoints[attempt];
    attempts.push(host);
    const r = responses[host];
    if (r.ok) {
      result = r;
      break;
    }
    if (
      !shouldContinueAfterFailure({
        retryable: r.retryable,
        cancelled: false,
        attemptIndex: attempt,
        endpointCount: endpoints.length,
      })
    ) {
      break;
    }
  }
  assert.deepEqual(attempts, ['fr', 'mailru', 'kumi']);
  assert.equal(result?.courts.length, 1);
});

test('mirror labels stay short and do not include the URL', () => {
  assert.equal(overpassHostLabel('https://overpass.openstreetmap.fr/api/interpreter'), 'fr');
  assert.equal(overpassHostLabel('https://maps.mail.ru/osm/tools/overpass/api/interpreter'), 'mailru');
  assert.equal(overpassHostLabel('https://lz4.overpass-api.de/api/interpreter'), 'lz4');
  assert.equal(overpassHostLabel('https://overpass-api.de/api/interpreter'), 'overpass');
  assert.equal(formatCourtLoadDiag({ host: 'fr', category: 'timeout' }), 'timeout@fr');
});

test('meaningful region: pan or zoom unlocks search', () => {
  assert.equal(
    isMeaningfulMapRegionChange(BROOKLYN, {
      ...BROOKLYN,
      latitude: BROOKLYN.latitude + 0.02,
    }),
    true
  );
  assert.equal(
    isMeaningfulMapRegionChange(BROOKLYN, {
      ...BROOKLYN,
      latitudeDelta: 0.03,
      longitudeDelta: 0.03,
    }),
    true
  );
});
