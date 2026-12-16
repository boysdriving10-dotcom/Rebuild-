/**
 * Unverified status on games is an explicit boolean, never inferred from the court id.
 * Run: node --experimental-strip-types --test scripts/test-game-unverified.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  courtUnverifiedFromRow,
  gameInsertFromInput,
  mapGameRowToGame,
} from '../src/services/gameRecord.ts';

const baseRow = {
  id: 'game-1',
  host_id: 'user-1',
  host_username: 'alex',
  court_id: 'osm-node-55',
  court_name: 'Cached Court',
  court_latitude: 40.7,
  court_longitude: -73.99,
  court_address: '123 Main St',
  date: '2026-12-16',
  time: '6:00 PM',
  max_players: 10,
  current_players: 1,
  is_public: true,
  status: 'open',
};

const baseInput = {
  courtId: 'osm-node-55',
  courtName: 'Cached Court',
  courtLatitude: 40.7,
  courtLongitude: -73.99,
  courtAddress: '123 Main St',
  date: '2026-12-16',
  time: '6:00 PM',
  maxPlayers: 10,
  isPublic: true,
};

test('an unverified game row maps to courtUnverified true', () => {
  const game = mapGameRowToGame({ ...baseRow, court_unverified: true });
  assert.equal(game.courtUnverified, true);
  assert.equal(game.courtId, 'osm-node-55');
});

test('false and missing court_unverified stay unlabeled', () => {
  assert.equal(mapGameRowToGame({ ...baseRow, court_unverified: false }).courtUnverified, false);
  assert.equal(mapGameRowToGame({ ...baseRow }).courtUnverified, false);
  assert.equal(mapGameRowToGame({ ...baseRow, court_unverified: null }).courtUnverified, false);
  assert.equal(courtUnverifiedFromRow(undefined), false);
  assert.equal(courtUnverifiedFromRow(false), false);
  assert.equal(courtUnverifiedFromRow(null), false);
  assert.equal(courtUnverifiedFromRow('true'), false);
  assert.equal(courtUnverifiedFromRow(true), true);
});

test('insert stores true only when the create input says so', () => {
  const host = { id: 'user-1', username: 'alex' };
  const unverified = gameInsertFromInput({ ...baseInput, courtUnverified: true }, host);
  const verified = gameInsertFromInput({ ...baseInput, courtUnverified: false }, host);
  const omitted = gameInsertFromInput(baseInput, host);
  const fallback = gameInsertFromInput(
    { ...baseInput, courtId: 'fallback-leanna-harris', courtUnverified: false },
    host
  );

  assert.equal(unverified.court_unverified, true);
  assert.equal(unverified.court_id, 'osm-node-55');
  assert.equal(verified.court_unverified, false);
  assert.equal(omitted.court_unverified, false);
  assert.equal(fallback.court_unverified, false);
  assert.equal(fallback.court_id, 'fallback-leanna-harris');
});

test('the games migration adds a not-null false default and does not touch courts', () => {
  const sql = readFileSync(
    new URL('../supabase/migrations/20261216125400_games_court_unverified.sql', import.meta.url),
    'utf8'
  );
  assert.match(sql, /alter table public\.games/i);
  assert.match(sql, /court_unverified boolean not null default false/i);
  assert.doesNotMatch(sql, /alter table public\.courts/i);
  assert.doesNotMatch(sql, /verification_status/i);
});
