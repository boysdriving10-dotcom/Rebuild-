/**
 * Credible discovery filter. Does not touch the verified map merge or ingest.
 * Run: node --experimental-strip-types --test scripts/test-credible-discoveries.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { filterCredibleDiscoveries } from '../src/data/overpassCourts.ts';

test('a basketball pitch passes and keeps its OSM id, coordinates, and name', () => {
  const tags = { leisure: 'pitch', sport: 'basketball', name: 'Rucker Park' };
  const element = { type: 'node', id: 9, lat: 40.829, lon: -73.936, tags };
  const before = structuredClone(element);

  const found = filterCredibleDiscoveries([element]);

  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'osm-node-9');
  assert.equal(found[0].latitude, 40.829);
  assert.equal(found[0].longitude, -73.936);
  assert.equal(found[0].name, 'Rucker Park');
  assert.deepEqual(found[0].tags, tags);
  assert.deepEqual(element, before);
});

test('a basketball court amenity passes and keeps way center coordinates', () => {
  const found = filterCredibleDiscoveries([
    {
      type: 'way',
      id: 42,
      center: { lat: 40.7, lon: -73.99 },
      tags: { amenity: 'basketball_court', name: 'PS 1' },
    },
  ]);

  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'osm-way-42');
  assert.equal(found[0].latitude, 40.7);
  assert.equal(found[0].longitude, -73.99);
  assert.equal(found[0].name, 'PS 1');
  assert.equal(found[0].tags.amenity, 'basketball_court');
});

test('a basketball-only sports hall passes', () => {
  const found = filterCredibleDiscoveries([
    {
      type: 'way',
      id: 7,
      lat: 40.71,
      lon: -73.98,
      tags: { leisure: 'sports_hall', sport: 'basketball', name: 'School Gym' },
    },
  ]);

  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'osm-way-7');
  assert.equal(found[0].name, 'School Gym');
});

test('a playground without sufficient basketball evidence is rejected', () => {
  const found = filterCredibleDiscoveries([
    {
      type: 'node',
      id: 3,
      lat: 40.72,
      lon: -73.97,
      tags: { leisure: 'playground', sport: 'basketball' },
    },
  ]);

  assert.deepEqual(found, []);
});

test('a shop or unrelated commercial location is rejected', () => {
  const found = filterCredibleDiscoveries([
    {
      type: 'node',
      id: 4,
      lat: 40.73,
      lon: -73.96,
      tags: { sport: 'basketball', shop: 'sports', name: 'Hoops Store' },
    },
  ]);

  assert.deepEqual(found, []);
});

test('filtering does not mutate the input elements or their tags', () => {
  const tags = { leisure: 'pitch', sport: 'basketball', name: 'West 4th' };
  const element = { type: 'node', id: 11, lat: 40.731, lon: -74.001, tags };
  Object.freeze(tags);
  Object.freeze(element);

  const found = filterCredibleDiscoveries([element]);

  assert.equal(found.length, 1);
  found[0].tags.sport = 'tennis';
  found[0].name = 'Changed';
  assert.equal(tags.sport, 'basketball');
  assert.equal(element.tags.name, 'West 4th');
  assert.equal(element.lat, 40.731);
  assert.equal(element.id, 11);
});
