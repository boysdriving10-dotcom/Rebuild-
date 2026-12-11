/**
 * Per-bounds-key Overpass cooldown. Imports the production client.
 * Run: npm run test:court-loading
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OVERPASS_COOLDOWN_MS,
  OVERPASS_DISCOVERY_REFRESH_MS,
  __resetOverpassCourtsTestState,
  appendCourtDiagCoolToken,
  fetchCourtsInRegion,
  isOverpassDiscoveryFresh,
} from '../src/data/overpassCourts.ts';

const CAMDEN = {
  latitude: 39.9259,
  longitude: -75.1196,
  latitudeDelta: 0.04,
  longitudeDelta: 0.04,
};

const MARLTON = {
  latitude: 39.8912,
  longitude: -74.9218,
  latitudeDelta: 0.04,
  longitudeDelta: 0.04,
};

function busyResponse() {
  return new Response('busy', { status: 503 });
}

function emptyResponse() {
  return new Response(JSON.stringify({ elements: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function courtResponse(id) {
  return new Response(
    JSON.stringify({
      elements: [{ type: 'node', id, lat: 39.93, lon: -75.12, tags: { sport: 'basketball' } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

test('cooldown diagnostic keeps the existing source, abort, rows, and next fields', () => {
  const line =
    's2 src=db abort=0 rows=2 next=2 osm-way-1 osm-way-2 | s2 abort=0 src=db box=39.9059,-75.1396,39.9459,-75.0996 ok=1 rows=2';
  const overpass = appendCourtDiagCoolToken(line, 'overpass');
  const ingest = appendCourtDiagCoolToken(line, 'ingest');
  for (const next of [overpass, ingest]) {
    assert.match(next, /src=db/);
    assert.match(next, /abort=0/);
    assert.match(next, /rows=2/);
    assert.match(next, /next=2/);
  }
  assert.match(overpass, /cool=overpass/);
  assert.match(ingest, /cool=ingest/);
  assert.equal(appendCourtDiagCoolToken(overpass, 'overpass'), overpass);
});

test(
  'a failed Camden Overpass cooldown does not block Marlton, and cancel does not cool down',
  { timeout: 20_000 },
  async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let mode = 'fail';
    globalThis.fetch = async () => {
      calls += 1;
      return mode === 'fail' ? busyResponse() : emptyResponse();
    };

    try {
      __resetOverpassCourtsTestState();
      assert.equal(OVERPASS_COOLDOWN_MS, 45_000);

      const failed = await fetchCourtsInRegion(CAMDEN);
      assert.equal(failed.ok, false);
      assert.equal(failed.skippedCooldown, undefined);
      const failedCalls = calls;
      assert.equal(failedCalls > 1, true);

      const blocked = await fetchCourtsInRegion(CAMDEN);
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.skippedCooldown, true);
      }
      assert.equal(calls, failedCalls);

      mode = 'ok';
      const marlton = await fetchCourtsInRegion(MARLTON);
      assert.equal(marlton.ok, true);
      assert.equal(calls, failedCalls + 1);

      const stillBlocked = await fetchCourtsInRegion(CAMDEN);
      assert.equal(stillBlocked.ok, false);
      if (!stillBlocked.ok) {
        assert.equal(stillBlocked.skippedCooldown, true);
      }
      assert.equal(calls, failedCalls + 1);

      const forced = await fetchCourtsInRegion(CAMDEN, { force: true });
      assert.equal(forced.ok, true);
      assert.equal(calls, failedCalls + 2);

      __resetOverpassCourtsTestState();
      calls = 0;
      const controller = new AbortController();
      controller.abort();
      const cancelled = await fetchCourtsInRegion(CAMDEN, { signal: controller.signal });
      assert.equal(cancelled.ok, false);
      if (!cancelled.ok) {
        assert.equal(cancelled.error, 'Request cancelled.');
        assert.equal(cancelled.skippedCooldown, undefined);
      }
      assert.equal(calls, 0);

      mode = 'ok';
      const afterCancel = await fetchCourtsInRegion(CAMDEN);
      assert.equal(afterCancel.ok, true);
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = originalFetch;
      __resetOverpassCourtsTestState();
    }
  }
);

test('ingested Overpass ids do not suppress discovery after the refresh interval', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return courtResponse(1000 + calls);
  };

  try {
    __resetOverpassCourtsTestState();
    assert.equal(OVERPASS_DISCOVERY_REFRESH_MS, 2 * 60 * 1000);
    assert.equal(isOverpassDiscoveryFresh(1_000, 1_000 + OVERPASS_DISCOVERY_REFRESH_MS - 1), true);
    assert.equal(isOverpassDiscoveryFresh(1_000, 1_000 + OVERPASS_DISCOVERY_REFRESH_MS), false);

    const first = await fetchCourtsInRegion(CAMDEN);
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.fromCache, false);
    assert.equal(calls, 1);

    const repeated = await fetchCourtsInRegion(CAMDEN, { nowMs: Date.now() + 1_000 });
    assert.equal(repeated.ok, true);
    if (repeated.ok) assert.equal(repeated.fromCache, true);
    assert.equal(calls, 1);

    const otherArea = await fetchCourtsInRegion(MARLTON, { nowMs: Date.now() + 1_000 });
    assert.equal(otherArea.ok, true);
    if (otherArea.ok) assert.equal(otherArea.fromCache, false);
    assert.equal(calls, 2);

    const refreshed = await fetchCourtsInRegion(CAMDEN, {
      nowMs: Date.now() + OVERPASS_DISCOVERY_REFRESH_MS + 1_000,
    });
    assert.equal(refreshed.ok, true);
    if (refreshed.ok) assert.equal(refreshed.fromCache, false);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = originalFetch;
    __resetOverpassCourtsTestState();
  }
});
