/**
 * Unverified discovery layer stays beside verified courts.
 * Run: node --experimental-strip-types --test scripts/test-unverified-layer.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeCourtsWithFallback } from '../src/data/fallbackCourts.ts';
import { shouldStartMapSearch } from '../src/data/mapRegion.ts';
import {
  __resetOverpassCourtsTestState,
  fetchCourtsInRegion,
  getBoundsCacheKey,
  regionToBBox,
} from '../src/data/overpassCourts.ts';
import {
  isCurrentSearchOwner,
  reduceUnverifiedLayer,
  regionRequestedDuringVerifiedFetch,
  separateCourtLayers,
  shouldShowNoCourtsNearbyHint,
  suppressDiscoveriesByVerifiedId,
} from '../src/data/unverifiedLayer.ts';

const matching = {
  id: 'osm-node-1',
  latitude: 40.7,
  longitude: -73.99,
  name: 'Verified match',
  tags: { leisure: 'pitch', sport: 'basketball' },
};

/** About 20 meters north of the matching pin. */
const nearby = {
  id: 'osm-node-2',
  latitude: 40.70018,
  longitude: -73.99,
  name: 'Different court',
  tags: { leisure: 'pitch', sport: 'basketball' },
};

test('a matching OSM id is removed and a different id 20 meters away remains', () => {
  const visible = suppressDiscoveriesByVerifiedId([matching, nearby], ['osm-node-1']);
  assert.deepEqual(
    visible.map((discovery) => discovery.id),
    ['osm-node-2']
  );
});

test('discoveries never enter the verified fallback merge', () => {
  const bbox = {
    south: 39.72,
    west: -74.9,
    north: 39.75,
    east: -74.86,
  };
  const discovery = {
    id: 'osm-node-9',
    latitude: 39.732,
    longitude: -74.881,
    name: 'Unverified near Leanna Harris',
    tags: { leisure: 'pitch', sport: 'basketball' },
  };
  const verifiedOnly = mergeCourtsWithFallback([], [], bbox);
  const layers = separateCourtLayers([], [], [discovery], bbox);

  assert.deepEqual(layers.courts, verifiedOnly);
  assert.equal(
    layers.courts.some((court) => court.id === 'osm-node-9'),
    false
  );
  assert.equal(
    layers.courts.some((court) => court.id === 'fallback-leanna-harris'),
    true
  );
  assert.deepEqual(
    layers.discoveries.map((item) => item.id),
    ['osm-node-9']
  );
});

test('a cache hit preserves the credible discovery list and the ingest court list', async () => {
  __resetOverpassCourtsTestState();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        elements: [
          {
            type: 'node',
            id: 55,
            lat: 40.7,
            lon: -73.99,
            tags: { leisure: 'pitch', sport: 'basketball', name: 'Cached Court' },
          },
          {
            type: 'node',
            id: 56,
            lat: 40.71,
            lon: -73.98,
            tags: { leisure: 'playground', name: 'Playground' },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  try {
    const region = {
      latitude: 40.7,
      longitude: -73.99,
      latitudeDelta: 0.04,
      longitudeDelta: 0.04,
    };
    const first = await fetchCourtsInRegion(region);
    const second = await fetchCourtsInRegion(region);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;

    assert.equal(first.fromCache, false);
    assert.equal(second.fromCache, true);
    assert.equal(calls, 1);
    assert.deepEqual(
      first.courts.map((court) => court.id),
      ['osm-node-55', 'osm-node-56']
    );
    assert.deepEqual(
      second.courts.map((court) => court.id),
      ['osm-node-55', 'osm-node-56']
    );
    assert.deepEqual(
      first.discoveries.map((discovery) => discovery.id),
      ['osm-node-55']
    );
    assert.deepEqual(
      second.discoveries.map((discovery) => discovery.id),
      ['osm-node-55']
    );
  } finally {
    globalThis.fetch = originalFetch;
    __resetOverpassCourtsTestState();
  }
});

test('a new search region clears discoveries before the next list arrives', () => {
  const first = reduceUnverifiedLayer(
    { searchKey: null, discoveries: [] },
    { type: 'region', key: 'camden' }
  );
  const withDiscoveries = reduceUnverifiedLayer(first, {
    type: 'discoveries',
    key: 'camden',
    discoveries: [matching],
    verifiedIds: [],
  });
  const moved = reduceUnverifiedLayer(withDiscoveries, { type: 'region', key: 'brooklyn' });

  assert.equal(moved.searchKey, 'brooklyn');
  assert.deepEqual(moved.discoveries, []);
});

test('a new region requested during an in-flight verified fetch clears discoveries immediately', () => {
  const camden = {
    latitude: 39.93,
    longitude: -75.12,
    latitudeDelta: 0.04,
    longitudeDelta: 0.04,
  };
  const camdenJitter = { ...camden, latitude: camden.latitude + 0.0001 };
  const brooklyn = {
    latitude: 40.6782,
    longitude: -73.9442,
    latitudeDelta: 0.04,
    longitudeDelta: 0.04,
  };
  const camdenKey = getBoundsCacheKey(regionToBBox(camden));
  const sameKey = getBoundsCacheKey(regionToBBox(camdenJitter));
  const brooklynKey = getBoundsCacheKey(regionToBBox(brooklyn));
  assert.equal(camdenKey, sameKey);
  assert.notEqual(camdenKey, brooklynKey);

  const showingCamden = {
    searchKey: camdenKey,
    discoveries: [matching],
  };
  // The verified fetch itself does not remove the pins already on screen.
  const duringFetch = reduceUnverifiedLayer(showingCamden, { type: 'verified-painted' });
  assert.equal(duringFetch, showingCamden);

  const moved = regionRequestedDuringVerifiedFetch(duringFetch, brooklynKey);
  assert.equal(moved.searchKey, brooklynKey);
  assert.deepEqual(moved.discoveries, []);

  const lateCamdenResponse = reduceUnverifiedLayer(moved, {
    type: 'discoveries',
    key: camdenKey,
    discoveries: [matching],
    verifiedIds: [],
  });
  assert.equal(lateCamdenResponse.searchKey, brooklynKey);
  assert.deepEqual(lateCamdenResponse.discoveries, []);

  const harmless = regionRequestedDuringVerifiedFetch(showingCamden, sameKey);
  assert.equal(harmless, showingCamden);
  assert.deepEqual(
    harmless.discoveries.map((discovery) => discovery.id),
    ['osm-node-1']
  );
});

test('verified paint does not add discoveries; they arrive on the later event', () => {
  const region = reduceUnverifiedLayer(
    { searchKey: null, discoveries: [] },
    { type: 'region', key: 'manhattan' }
  );
  const verifiedPainted = reduceUnverifiedLayer(region, { type: 'verified-painted' });
  assert.deepEqual(verifiedPainted.discoveries, []);

  const discovered = reduceUnverifiedLayer(verifiedPainted, {
    type: 'discoveries',
    key: 'manhattan',
    discoveries: [nearby],
    verifiedIds: [],
  });
  assert.deepEqual(
    discovered.discoveries.map((discovery) => discovery.id),
    ['osm-node-2']
  );
});

test('an insignificant camera correction preserves discoveries; a meaningful move clears them', () => {
  const searched = {
    latitude: 40.6949,
    longitude: -73.99,
    latitudeDelta: 0.04,
    longitudeDelta: 0.04,
  };
  // 0.0002 degrees flips the rounded bounds key (south 40.67 → 40.68) but is
  // far below the 0.008 center threshold for a 0.04 latitude span.
  const settling = { ...searched, latitude: searched.latitude + 0.0002 };
  const step = { ...searched, latitude: searched.latitude + 0.005 };
  const accumulated = { ...searched, latitude: searched.latitude + 0.01 };

  const searchedKey = getBoundsCacheKey(regionToBBox(searched));
  const settlingKey = getBoundsCacheKey(regionToBBox(settling));
  const accumulatedKey = getBoundsCacheKey(regionToBBox(accumulated));
  assert.notEqual(searchedKey, settlingKey);
  assert.notEqual(searchedKey, accumulatedKey);

  const showing = {
    searchKey: searchedKey,
    discoveries: [matching, nearby],
  };

  assert.equal(shouldStartMapSearch(searched, settling), false);
  assert.equal(shouldStartMapSearch(searched, step), false);
  // The second step is tiny versus the previous callback, but meaningful versus the last search.
  assert.equal(shouldStartMapSearch(step, accumulated), false);
  assert.equal(shouldStartMapSearch(searched, accumulated), true);
  assert.equal(shouldStartMapSearch(null, settling), true);

  const afterSettle = shouldStartMapSearch(searched, settling)
    ? reduceUnverifiedLayer(showing, { type: 'region', key: settlingKey })
    : showing;
  assert.equal(afterSettle, showing);
  assert.deepEqual(
    afterSettle.discoveries.map((discovery) => discovery.id),
    ['osm-node-1', 'osm-node-2']
  );

  const ingested = reduceUnverifiedLayer(afterSettle, {
    type: 'verified-refreshed',
    verifiedIds: ['osm-node-1'],
  });
  assert.deepEqual(
    ingested.discoveries.map((discovery) => discovery.id),
    ['osm-node-2']
  );

  const moved = reduceUnverifiedLayer(ingested, { type: 'region', key: accumulatedKey });
  assert.equal(moved.searchKey, accumulatedKey);
  assert.deepEqual(moved.discoveries, []);
});

test('empty hint stays hidden while discovery is running or after a failure', () => {
  const base = {
    hasSearchedCourts: true,
    loading: false,
    discovering: false,
    error: null,
    zoomedOut: false,
    verifiedCount: 0,
    discoveryCount: 0,
  };

  assert.equal(shouldShowNoCourtsNearbyHint({ ...base, discovering: true }), false);
  assert.equal(shouldShowNoCourtsNearbyHint({ ...base, loading: true }), false);
  assert.equal(
    shouldShowNoCourtsNearbyHint({
      ...base,
      error: 'Could not load courts. Check your connection and try again.',
    }),
    false
  );
  assert.equal(shouldShowNoCourtsNearbyHint({ ...base, discoveryCount: 2 }), false);
  assert.equal(shouldShowNoCourtsNearbyHint(base), true);
});

test('an older search cannot clear a newer search busy state', () => {
  assert.equal(isCurrentSearchOwner(4, 4), true);
  assert.equal(isCurrentSearchOwner(4, 5), false);
});
