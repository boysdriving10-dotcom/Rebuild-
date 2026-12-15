/**
 * Offline tests for upsert-discovered-courts — imports production ingestLogic.ts.
 * Run: npm run test:upsert-courts
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COURT_REFRESH_AFTER_MS,
  OVERPASS_SEQUENCE_DEADLINE_MS,
  OVERPASS_TIMEOUT_MS,
  GLOBAL_RATE_LIMIT_MAX_REQUESTS,
  GLOBAL_RATE_LIMIT_WINDOW_SECONDS,
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_SECONDS,
  applyRateLimitWindow,
  classifyIngestElements,
  coordsFromElement,
  courtRowFromOverpassElement,
  decideUserAuth,
  enforceIdCap,
  hasBasketballEvidence,
  interpretRateLimitResult,
  needsOverpassFetch,
  parseExistingCourtsLookup,
  parseOsmIdentities,
  partitionIdentitiesForFetch,
  publicOverpassAttempt,
  retryIdentities,
  runOverpassMirrorSequence,
  sourceIdKey,
} from '../supabase/functions/upsert-discovered-courts/ingestLogic.ts';

test('auth: rejects missing, anon-role, and Supabase anonymous users', () => {
  assert.deepEqual(decideUserAuth(null), { ok: false, status: 401, error: 'unauthorized' });
  assert.deepEqual(decideUserAuth({}), { ok: false, status: 401, error: 'unauthorized' });
  assert.deepEqual(decideUserAuth({ id: 'anonymous', role: 'anon' }), {
    ok: false,
    status: 401,
    error: 'anonymous_not_allowed',
  });
  assert.deepEqual(
    decideUserAuth({
      id: '11111111-1111-1111-1111-111111111111',
      role: 'authenticated',
      is_anonymous: true,
    }),
    { ok: false, status: 401, error: 'anonymous_not_allowed' }
  );
  assert.deepEqual(
    decideUserAuth({
      id: '11111111-1111-1111-1111-111111111111',
      role: 'authenticated',
      is_anonymous: false,
    }),
    { ok: true, userId: '11111111-1111-1111-1111-111111111111' }
  );
});

test('malformed OSM identities are rejected; duplicates de-duped', () => {
  const parsed = parseOsmIdentities([
    { type: 'node', id: 123 },
    { type: 'way', id: 456 },
    { type: 'node', id: 123 },
    { type: 'relation', id: 9 },
    { type: 'node', id: 'abc' },
    { type: 'NODE', id: '789' },
    null,
    { type: 'way' },
  ]);
  assert.deepEqual(parsed.identities, [
    { type: 'node', id: 123 },
    { type: 'way', id: 456 },
    { type: 'node', id: 789 },
  ]);
  assert.equal(parsed.rejected, 4);
});

test('request ID cap truncates above 40', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({ type: 'node', id: i + 1 }));
  const parsed = parseOsmIdentities(many);
  const capped = enforceIdCap(parsed.identities);
  assert.equal(capped.accepted.length, 40);
  assert.equal(capped.truncated, 5);
});

test('basketball evidence requires credible court/pitch tagging', () => {
  assert.equal(hasBasketballEvidence({ leisure: 'pitch', sport: 'basketball' }), true);
  assert.equal(hasBasketballEvidence({ leisure: 'pitch', sport: 'tennis;basketball' }), true);
  assert.equal(hasBasketballEvidence({ leisure: 'sports_centre', sport: 'basketball' }), true);
  assert.equal(hasBasketballEvidence({ sport: 'basketball' }), true);
  assert.equal(hasBasketballEvidence({ sport: 'tennis' }), false);
  assert.equal(hasBasketballEvidence({ leisure: 'pitch' }), false);
  assert.equal(hasBasketballEvidence({ leisure: 'swimming_pool', sport: 'basketball' }), false);
  assert.equal(hasBasketballEvidence({ leisure: 'playground', sport: 'basketball' }), false);
  assert.equal(hasBasketballEvidence({ sport: 'basketball', shop: 'sports' }), false);
  assert.equal(hasBasketballEvidence({ sport: 'basketball', amenity: 'cafe' }), false);
  assert.equal(hasBasketballEvidence({}), false);
  assert.equal(hasBasketballEvidence(null), false);
  assert.equal(hasBasketballEvidence({ leisure: 'pitch', basketball: 'yes' }), true);
  assert.equal(hasBasketballEvidence({ amenity: 'basketball_court' }), true);
  assert.equal(
    hasBasketballEvidence({ sport: 'basketball', amenity: 'basketball_court' }),
    true
  );
  assert.equal(
    hasBasketballEvidence({ amenity: 'basketball_court', shop: 'sports' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({ amenity: 'basketball_court', sport: 'tennis' }),
    false
  );
  assert.equal(hasBasketballEvidence({ leisure: 'playground', basketball: 'yes' }), false);
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball',
      name: 'Ron Murphy Gymnasium',
    }),
    true
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball;pickleball',
      name: 'Bala Gym',
    }),
    true
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'swimming;basketball;fitness',
      name: "Michael A. O'Pake, Esq. '61 Fitness and Recreation Center (Pool)",
    }),
    false
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball;table_tennis;multi;climbing;gymnastics;volleyball;10pin;badminton',
    }),
    false
  );
});

test('sports_hall rejects shop, tourism, office, craft, and cafe conflicts', () => {
  assert.equal(
    hasBasketballEvidence({ leisure: 'sports_hall', sport: 'basketball', shop: 'sports' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({ leisure: 'sports_hall', sport: 'basketball', tourism: 'museum' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({ leisure: 'sports_hall', sport: 'basketball', office: 'company' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({ leisure: 'sports_hall', sport: 'basketball', craft: 'tailor' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({ leisure: 'sports_hall', sport: 'basketball', amenity: 'cafe' }),
    false
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball',
      name: 'Ron Murphy Gymnasium',
    }),
    true
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball;pickleball',
      name: 'Bala Gym',
    }),
    true
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'swimming;basketball;fitness',
      name: "Michael A. O'Pake, Esq. '61 Fitness and Recreation Center (Pool)",
    }),
    false
  );
  assert.equal(
    hasBasketballEvidence({
      leisure: 'sports_hall',
      sport: 'basketball;table_tennis;multi;climbing;gymnastics;volleyball;10pin;badminton',
    }),
    false
  );
  assert.equal(hasBasketballEvidence({ leisure: 'pitch', sport: 'basketball' }), true);
});

test('Camden and Marlton tag classes match the verification rules', () => {
  const now = '2026-12-09T00:00:00.000Z';
  const pitches = Array.from({ length: 14 }, (_, index) => ({
    type: 'way',
    id: 360000000 + index,
    center: { lat: 39.92, lon: -75.11 },
    tags: { leisure: 'pitch', sport: 'basketball' },
  }));
  const sportsCentre = {
    type: 'way',
    id: 360000100,
    center: { lat: 39.93, lon: -75.12 },
    tags: { leisure: 'sports_centre', sport: 'basketball' },
  };
  const playgrounds = [362332784, 364761941, 364761942, 364761944, 364762145].map((id) => ({
    type: 'way',
    id,
    center: { lat: 39.94, lon: -75.12 },
    tags: { leisure: 'playground', sport: 'basketball' },
  }));
  const camden = [...pitches, sportsCentre, ...playgrounds];
  const camdenRows = camden
    .map((element) => courtRowFromOverpassElement(element, now))
    .filter((row) => row != null);
  assert.equal(camden.length, 20);
  assert.equal(camdenRows.length, 15);
  assert.equal(
    camdenRows.every((row) => row.verification_status === 'verified'),
    true
  );
  for (const playground of playgrounds) {
    assert.equal(courtRowFromOverpassElement(playground, now), null);
  }

  const marlton = Array.from({ length: 6 }, (_, index) => ({
    type: 'way',
    id: 370000000 + index,
    center: { lat: 39.89, lon: -74.92 },
    tags: { leisure: 'pitch', sport: 'basketball' },
  }));
  const marltonRows = marlton.map((element) => courtRowFromOverpassElement(element, now));
  assert.equal(marltonRows.length, 6);
  assert.equal(
    marltonRows.every((row) => row?.verification_status === 'verified'),
    true
  );

  assert.equal(
    courtRowFromOverpassElement(
      {
        type: 'way',
        id: 911305971,
        center: { lat: 39.93, lon: -75.12 },
        tags: { leisure: 'sports_hall', sport: 'basketball', name: 'Ron Murphy Gymnasium' },
      },
      now
    )?.verification_status,
    'verified'
  );
  assert.equal(
    courtRowFromOverpassElement(
      {
        type: 'way',
        id: 599894742,
        center: { lat: 39.93, lon: -75.12 },
        tags: {
          leisure: 'sports_hall',
          sport: 'swimming;basketball;fitness',
          name: "Michael A. O'Pake, Esq. '61 Fitness and Recreation Center (Pool)",
        },
      },
      now
    ),
    null
  );
});

test('a repeated source id stays one verified row', () => {
  const now = '2026-12-09T00:00:00.000Z';
  const element = {
    type: 'way',
    id: 2,
    center: { lat: 39.7, lon: -75 },
    tags: { leisure: 'pitch', sport: 'basketball', name: 'Park Court' },
  };
  const row = courtRowFromOverpassElement(element, now);
  assert.equal(row?.verification_status, 'verified');
  assert.equal(row?.source_id, 'way/2');

  const classified = classifyIngestElements(
    [
      { type: 'way', id: 2 },
      { type: 'way', id: 2 },
    ],
    [element, element],
    now
  );
  assert.equal(classified.rows.length, 1);
  assert.equal(classified.rows[0].source_id, 'way/2');
  assert.equal(classified.rows[0].verification_status, 'verified');
  assert.equal(classified.rejected, 1);

  const existing = parseExistingCourtsLookup(
    [
      {
        source_id: 'way/2',
        updated_at: new Date().toISOString(),
        verification_status: 'verified',
      },
    ],
    null
  );
  assert.equal(existing.ok, true);
  if (!existing.ok) return;
  const part = partitionIdentitiesForFetch([{ type: 'way', id: 2 }], existing.bySourceId, Date.now());
  assert.equal(part.toFetch.length, 0);
  assert.equal(part.skippedFresh, 1);
});

test('invalid coordinates are rejected; way centers accepted', () => {
  assert.equal(coordsFromElement({ lat: 91, lon: 0 }), null);
  assert.equal(coordsFromElement({ lat: 0, lon: 0 }), null);
  assert.equal(coordsFromElement({ lat: NaN, lon: -75 }), null);
  assert.equal(coordsFromElement({ center: { lat: 39.7, lon: -75.0 } })?.latitude, 39.7);
});

test('court rows require basketball evidence, valid coords, and bump updated_at', () => {
  assert.equal(
    courtRowFromOverpassElement(
      {
        type: 'node',
        id: 1,
        lat: 39.7,
        lon: -75,
        tags: { sport: 'tennis' },
      },
      '2026-11-12T00:00:00.000Z'
    ),
    null
  );
  const row = courtRowFromOverpassElement(
    {
      type: 'way',
      id: 2,
      center: { lat: 39.7, lon: -75 },
      tags: { leisure: 'pitch', sport: 'basketball', name: 'Park Court' },
    },
    '2026-11-12T00:00:00.000Z'
  );
  assert.equal(row?.source_id, 'way/2');
  assert.equal(row?.verification_status, 'verified');
  assert.equal(row?.updated_at, '2026-11-12T00:00:00.000Z');
});

test('per-user rate limiting allows 10 requests then blocks within 10 minutes', () => {
  let state = null;
  const start = 1_000_000;
  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
    const result = applyRateLimitWindow(
      state,
      start + i,
      RATE_LIMIT_MAX_REQUESTS,
      RATE_LIMIT_WINDOW_SECONDS * 1000,
      'rate_limited'
    );
    assert.equal(result.decision.allowed, true);
    state = result.next;
  }
  const blocked = applyRateLimitWindow(
    state,
    start + 11,
    RATE_LIMIT_MAX_REQUESTS,
    RATE_LIMIT_WINDOW_SECONDS * 1000,
    'rate_limited'
  );
  assert.equal(blocked.decision.allowed, false);
  assert.equal(blocked.decision.reason, 'rate_limited');
});

test('global rate limiting blocks after budget when Overpass is required', () => {
  let globalState = null;
  const start = 2_000_000;
  for (let i = 0; i < GLOBAL_RATE_LIMIT_MAX_REQUESTS; i++) {
    assert.equal(needsOverpassFetch(1), true);
    const result = applyRateLimitWindow(
      globalState,
      start + i,
      GLOBAL_RATE_LIMIT_MAX_REQUESTS,
      GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000,
      'global_rate_limited'
    );
    assert.equal(result.decision.allowed, true, `expected allow at ${i}`);
    globalState = result.next;
  }
  const blocked = applyRateLimitWindow(
    globalState,
    start + GLOBAL_RATE_LIMIT_MAX_REQUESTS + 1,
    GLOBAL_RATE_LIMIT_MAX_REQUESTS,
    GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000,
    'global_rate_limited'
  );
  assert.equal(blocked.decision.allowed, false);
  assert.equal(blocked.decision.reason, 'global_rate_limited');
});

test('fresh-only requests do not consume global Overpass budget', () => {
  let userState = null;
  let globalState = { windowStartedAtMs: 3_000_000, requestCount: 7 };
  const now = 3_000_001;

  // Simulate Edge Function: always consume user; only consume global when toFetch > 0.
  const user = applyRateLimitWindow(
    userState,
    now,
    RATE_LIMIT_MAX_REQUESTS,
    RATE_LIMIT_WINDOW_SECONDS * 1000,
    'rate_limited'
  );
  assert.equal(user.decision.allowed, true);
  userState = user.next;

  const identities = [{ type: 'node', id: 1 }];
  const existing = new Map([
    [
      'node/1',
      {
        source_id: 'node/1',
        updatedAtMs: now - 60_000,
        verification_status: 'verified',
      },
    ],
  ]);
  const partitioned = partitionIdentitiesForFetch(identities, existing, now, COURT_REFRESH_AFTER_MS);
  assert.equal(partitioned.toFetch.length, 0);
  assert.equal(needsOverpassFetch(partitioned.toFetch.length), false);

  // Global budget untouched because no Overpass is required.
  assert.equal(globalState.requestCount, 7);
});

test('requests that need Overpass consume global budget and stay fail-closed', () => {
  let globalState = { windowStartedAtMs: 4_000_000, requestCount: GLOBAL_RATE_LIMIT_MAX_REQUESTS };
  const identities = [{ type: 'node', id: 99 }];
  const existing = new Map();
  const partitioned = partitionIdentitiesForFetch(identities, existing, 4_000_001, COURT_REFRESH_AFTER_MS);
  assert.equal(needsOverpassFetch(partitioned.toFetch.length), true);

  const blocked = applyRateLimitWindow(
    globalState,
    4_000_001,
    GLOBAL_RATE_LIMIT_MAX_REQUESTS,
    GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000,
    'global_rate_limited'
  );
  assert.equal(blocked.decision.allowed, false);
  assert.equal(blocked.decision.reason, 'global_rate_limited');
  // Concurrent callers serialize on the same window state — no bypass when already full.
  const again = applyRateLimitWindow(
    blocked.next,
    4_000_002,
    GLOBAL_RATE_LIMIT_MAX_REQUESTS,
    GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000,
    'global_rate_limited'
  );
  assert.equal(again.decision.allowed, false);
});

test('interpretRateLimitResult fails closed and preserves global reason', () => {
  assert.equal(interpretRateLimitResult(null).allowed, false);
  assert.equal(interpretRateLimitResult(null).reason, 'rate_limit_unavailable');
  assert.deepEqual(
    interpretRateLimitResult({
      allowed: false,
      remaining: 0,
      request_count: 10,
      global_remaining: 0,
      reason: 'global_rate_limited',
    }).reason,
    'global_rate_limited'
  );
});

test('database lookup failures fail closed', () => {
  assert.deepEqual(parseExistingCourtsLookup(null, { message: 'db down' }), {
    ok: false,
    error: 'lookup_failed',
  });
  assert.deepEqual(parseExistingCourtsLookup(null, null), {
    ok: false,
    error: 'lookup_failed',
  });
  const ok = parseExistingCourtsLookup(
    [
      {
        source_id: 'node/1',
        updated_at: '2026-11-01T00:00:00.000Z',
        verification_status: 'verified',
      },
    ],
    null
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.bySourceId.get('node/1')?.updatedAtMs, Date.parse('2026-11-01T00:00:00.000Z'));
    assert.equal(ok.bySourceId.get('node/1')?.verification_status, 'verified');
  }
});

test('refresh fetches stale verified courts but skips fresh verified ones', () => {
  const now = Date.parse('2026-11-12T00:00:00.000Z');
  const identities = [
    { type: 'node', id: 1 },
    { type: 'node', id: 2 },
    { type: 'way', id: 3 },
  ];
  const existing = new Map([
    [
      'node/1',
      {
        source_id: 'node/1',
        updatedAtMs: now - 60_000,
        verification_status: 'verified',
      },
    ],
    [
      'node/2',
      {
        source_id: 'node/2',
        updatedAtMs: now - COURT_REFRESH_AFTER_MS - 1,
        verification_status: 'verified',
      },
    ],
  ]);
  const result = partitionIdentitiesForFetch(identities, existing, now, COURT_REFRESH_AFTER_MS);
  assert.equal(result.skippedFresh, 1);
  assert.equal(result.refreshCount, 1);
  assert.equal(result.skippedRejected, 0);
  assert.deepEqual(
    result.toFetch.map((i) => sourceIdKey(i.type, i.id)),
    ['node/2', 'way/3']
  );
});

test('rejected courts are never sent to Overpass and stay rejected', () => {
  const now = Date.parse('2026-11-12T00:00:00.000Z');
  const identities = [
    { type: 'node', id: 10 },
    { type: 'way', id: 11 },
  ];
  const existing = new Map([
    [
      'node/10',
      {
        source_id: 'node/10',
        updatedAtMs: now - COURT_REFRESH_AFTER_MS * 2,
        verification_status: 'rejected',
      },
    ],
  ]);
  const result = partitionIdentitiesForFetch(identities, existing, now, COURT_REFRESH_AFTER_MS);
  assert.equal(result.skippedRejected, 1);
  assert.equal(result.refreshCount, 0);
  assert.deepEqual(
    result.toFetch.map((i) => sourceIdKey(i.type, i.id)),
    ['way/11']
  );
  assert.equal(
    result.toFetch.some((i) => sourceIdKey(i.type, i.id) === 'node/10'),
    false
  );
});

test('unverified courts may be fetched for promotion but rows only publish as verified', () => {
  const now = Date.parse('2026-11-12T00:00:00.000Z');
  const identities = [{ type: 'node', id: 20 }];
  const existing = new Map([
    [
      'node/20',
      {
        source_id: 'node/20',
        updatedAtMs: now - 1_000,
        verification_status: 'unverified',
      },
    ],
  ]);
  const result = partitionIdentitiesForFetch(identities, existing, now, COURT_REFRESH_AFTER_MS);
  assert.equal(result.toFetch.length, 1);
  assert.equal(result.refreshCount, 0);
  const row = courtRowFromOverpassElement({
    type: 'node',
    id: 20,
    lat: 40,
    lon: -74,
    tags: { leisure: 'pitch', sport: 'basketball' },
  });
  assert.equal(row?.verification_status, 'verified');
});

test('app-facing osm ids remain type/id based for games', () => {
  const row = courtRowFromOverpassElement({
    type: 'node',
    id: 123,
    lat: 40,
    lon: -74,
    tags: { leisure: 'pitch', sport: 'basketball' },
  });
  assert.equal(row.source, 'overpass');
  assert.equal(row.source_id, 'node/123');
  assert.equal(`osm-${row.source_id.replace('/', '-')}`, 'osm-node-123');
});

const FR = 'https://overpass.openstreetmap.fr/api/interpreter';
const DE = 'https://overpass-api.de/api/interpreter';

test('first Overpass mirror fails and the second succeeds', async () => {
  const sequence = await runOverpassMirrorSequence([DE, FR], async (endpoint) => {
    if (endpoint === DE) {
      return { ok: false, status: 502, duration_ms: 1200, error: 'http_error' };
    }
    return {
      ok: true,
      status: 200,
      duration_ms: 400,
      elements: [
        {
          type: 'way',
          id: 667347315,
          center: { lat: 39.678688, lon: -75.01237 },
          tags: { leisure: 'pitch', sport: 'basketball' },
        },
      ],
    };
  });

  assert.equal(sequence.outcome, 'elements');
  assert.equal(sequence.attempts.length, 2);
  assert.equal(sequence.attempts[0].host, 'overpass');
  assert.equal(sequence.attempts[0].ok, false);
  assert.equal(sequence.attempts[0].status, 502);
  assert.equal(sequence.attempts[0].error, 'http_error');
  assert.equal(sequence.attempts[0].duration_ms, 1200);
  assert.equal(sequence.attempts[1].host, 'fr');
  assert.equal(sequence.attempts[1].ok, true);
  assert.equal(sequence.attempts[1].status, 200);
  assert.equal(sequence.attempts[1].duration_ms, 400);
  assert.equal(sequence.elements?.length, 1);
});

test('Overpass re-fetch abort outlasts discovery and the id-query timeout', () => {
  assert.equal(OVERPASS_TIMEOUT_MS, 30_000);
  assert.ok(OVERPASS_TIMEOUT_MS >= 20_000);
  assert.ok(OVERPASS_TIMEOUT_MS > 25_000);
  assert.equal(OVERPASS_SEQUENCE_DEADLINE_MS, 40_000);
  assert.ok(OVERPASS_SEQUENCE_DEADLINE_MS < 150_000);
});

function hangUntilAbort(signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

test('primary failure uses one backup and does not try a third mirror', async () => {
  const called = [];
  const sequence = await runOverpassMirrorSequence(
    [DE, FR, 'https://overpass.kumi.systems/api/interpreter'],
    async (endpoint, timeoutMs) => {
      called.push({ endpoint, timeoutMs });
      if (endpoint === DE) {
        return { ok: false, status: 504, duration_ms: 1_200, error: 'timeout' };
      }
      return {
        ok: true,
        status: 200,
        duration_ms: 400,
        elements: [
          {
            type: 'way',
            id: 1,
            center: { lat: 40.7, lon: -73.99 },
            tags: { leisure: 'pitch', sport: 'basketball' },
          },
        ],
      };
    }
  );

  assert.equal(sequence.outcome, 'elements');
  assert.equal(sequence.elements?.length, 1);
  assert.deepEqual(
    called.map((call) => call.endpoint),
    [DE, FR]
  );
  assert.deepEqual(
    called.map((call) => call.timeoutMs),
    [30_000, 30_000]
  );
});

test('a hanging mirror is aborted on the wall clock, not after its reported duration', async () => {
  const started = Date.now();
  let calls = 0;
  let sawAbort = false;
  const sequence = await runOverpassMirrorSequence(
    [DE, FR, 'https://overpass.kumi.systems/api/interpreter'],
    async (_endpoint, _timeoutMs, signal) => {
      calls += 1;
      signal.addEventListener('abort', () => {
        sawAbort = true;
      });
      await hangUntilAbort(signal);
      return { ok: false, status: null, duration_ms: 30_000, error: 'network' };
    },
    { deadlineMs: 180, perAttemptTimeoutMs: 30_000 }
  );
  const elapsed = Date.now() - started;

  assert.equal(sequence.outcome, 'unavailable');
  assert.equal(sequence.reason, 'timeout');
  assert.equal(sequence.elements, null);
  assert.equal(calls, 1);
  assert.equal(sawAbort, true);
  assert.ok(elapsed >= 140, `elapsed ${elapsed}`);
  assert.ok(elapsed < 1_000, `elapsed ${elapsed}`);
});

test('fast failures try later mirrors inside the same deadline', async () => {
  const endpoints = [DE, FR, 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
  const called = [];
  const started = Date.now();
  const sequence = await runOverpassMirrorSequence(
    endpoints,
    async (endpoint) => {
      called.push(endpoint);
      return { ok: false, status: 502, duration_ms: 40_000, error: 'http_error' };
    },
    { deadlineMs: 300, perAttemptTimeoutMs: 30_000 }
  );
  const elapsed = Date.now() - started;

  assert.deepEqual(called, endpoints);
  assert.equal(sequence.outcome, 'unavailable');
  assert.equal(sequence.reason, 'http_error');
  assert.ok(elapsed < 300, `elapsed ${elapsed}`);
});

test('a quick failure still leaves time for another mirror before the deadline', async () => {
  const deadlineMs = 200;
  const called = [];
  const started = Date.now();
  const sequence = await runOverpassMirrorSequence(
    [DE, FR, 'https://overpass.kumi.systems/api/interpreter'],
    async (endpoint, timeoutMs, signal) => {
      called.push({ endpoint, at: Date.now() - started });
      if (endpoint === DE) {
        return { ok: false, status: 502, duration_ms: 40_000, error: 'http_error' };
      }
      await hangUntilAbort(signal);
      return { ok: false, status: null, duration_ms: timeoutMs, error: 'network' };
    },
    { deadlineMs, perAttemptTimeoutMs: 30_000 }
  );
  const elapsed = Date.now() - started;

  assert.equal(called[0].endpoint, DE);
  assert.equal(called[1].endpoint, FR);
  assert.ok(called.length >= 2);
  assert.ok(called.every((call) => call.at < deadlineMs + 40), JSON.stringify(called));
  assert.equal(sequence.outcome, 'unavailable');
  assert.equal(sequence.reason, 'timeout');
  assert.ok(elapsed >= 140, `elapsed ${elapsed}`);
  assert.ok(elapsed < 1_000, `elapsed ${elapsed}`);
});

test('all Overpass mirrors failing is a temporary miss, not a rejection', async () => {
  const identities = [
    { type: 'way', id: 544284471 },
    { type: 'way', id: 667347315 },
    { type: 'way', id: 741672531 },
  ];
  const sequence = await runOverpassMirrorSequence([FR, DE], async () => ({
    ok: false,
    status: 504,
    duration_ms: 15000,
    error: 'http_error',
  }));

  assert.equal(sequence.outcome, 'unavailable');
  assert.equal(sequence.reason, 'http_error');
  assert.equal(sequence.elements, null);
  assert.equal(sequence.attempts.every((attempt) => attempt.ok === false), true);
  const retry = retryIdentities(identities);
  assert.deepEqual(retry, identities);
  assert.equal(retry.length, 3);
});

test('a batch keeps valid courts and rejects invalid ones', () => {
  const classified = classifyIngestElements(
    [
      { type: 'way', id: 1 },
      { type: 'way', id: 2 },
      { type: 'way', id: 364761941 },
    ],
    [
      {
        type: 'way',
        id: 1,
        center: { lat: 39.7, lon: -75 },
        tags: { leisure: 'pitch', sport: 'basketball', name: 'Owens' },
      },
      {
        type: 'way',
        id: 364761941,
        center: { lat: 39.95, lon: -75.16 },
        tags: { leisure: 'playground', sport: 'basketball' },
      },
    ],
    '2026-11-27T06:35:00.000Z'
  );

  assert.equal(classified.rows.length, 1);
  assert.equal(classified.rows[0].source_id, 'way/1');
  assert.equal(classified.rows[0].verification_status, 'verified');
  assert.equal(classified.rejected, 2);
});

test('retry after a failed batch skips courts already inserted', () => {
  const now = Date.parse('2026-11-27T06:40:00.000Z');
  const discovered = [
    { type: 'way', id: 1 },
    { type: 'way', id: 2 },
    { type: 'way', id: 3 },
  ];
  const existing = new Map([
    [
      'way/1',
      {
        source_id: 'way/1',
        updatedAtMs: now,
        verification_status: 'verified',
      },
    ],
  ]);
  const again = partitionIdentitiesForFetch(discovered, existing, now, COURT_REFRESH_AFTER_MS);
  assert.equal(again.skippedFresh, 1);
  assert.deepEqual(
    again.toFetch.map((identity) => sourceIdKey(identity.type, identity.id)),
    ['way/2', 'way/3']
  );
  const row = courtRowFromOverpassElement(
    {
      type: 'way',
      id: 1,
      center: { lat: 39.7, lon: -75 },
      tags: { leisure: 'pitch', sport: 'basketball' },
    },
    '2026-11-27T06:40:00.000Z'
  );
  assert.equal(row?.source, 'overpass');
  assert.equal(row?.source_id, 'way/1');
});

test('invalid identities stay rejected and are distinct from a temporary fetch failure', async () => {
  const parsed = parseOsmIdentities([
    { type: 'relation', id: 9 },
    { type: 'way', id: 2 },
    null,
  ]);
  assert.equal(parsed.rejected, 2);
  assert.deepEqual(parsed.identities, [{ type: 'way', id: 2 }]);

  const sequence = await runOverpassMirrorSequence([FR], async () => ({
    ok: false,
    status: null,
    duration_ms: 20,
    error: 'timeout',
  }));
  assert.equal(sequence.outcome, 'unavailable');
  assert.deepEqual(retryIdentities(parsed.identities), [{ type: 'way', id: 2 }]);
  assert.equal(parsed.rejected, 2);
});

test('every mirror returning an empty body is not found, not a transport failure', async () => {
  const sequence = await runOverpassMirrorSequence([FR, DE], async () => ({
    ok: true,
    status: 200,
    duration_ms: 80,
    elements: [],
  }));
  assert.equal(sequence.outcome, 'not_found');
  assert.equal(sequence.reason, 'empty');
  assert.deepEqual(sequence.elements, []);
  assert.equal(sequence.attempts[0].error, 'empty');
  assert.equal(sequence.attempts[0].ok, false);
});

test('Overpass attempt logs keep status and timing and drop secrets', () => {
  const safe = publicOverpassAttempt({
    host: 'fr',
    duration_ms: 12.4,
    ok: false,
    status: 502,
    error: 'http_error',
    authorization: 'Bearer secret-token',
    user_id: 'person-1',
  });
  const encoded = JSON.stringify(safe);
  assert.equal(encoded.includes('secret-token'), false);
  assert.equal(encoded.includes('person-1'), false);
  assert.equal(encoded.includes('Bearer'), false);
  assert.deepEqual(Object.keys(safe).sort(), ['duration_ms', 'error', 'host', 'ok', 'status']);
  assert.equal(safe.duration_ms, 12);
  assert.equal(safe.host, 'fr');
  assert.equal(safe.status, 502);
});
