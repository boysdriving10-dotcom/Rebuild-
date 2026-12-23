/**
 * Custom and preset game-time labels. Times stay display strings in public.games.time.
 * Run: node --experimental-strip-types --test scripts/test-game-time.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { gameInsertFromInput, mapGameRowToGame } from '../src/services/gameRecord.ts';
import {
  DEFAULT_GAME_TIME_LABEL,
  PRESET_GAME_TIMES,
  clampGameTimeLabel,
  defaultGameTimeLabel,
  formatGameTimeLabel,
  isPresetGameTime,
  isScheduledGameInPast,
  nextFiveMinuteFutureTime,
  parseGameTimeLabel,
  snapDateToFiveMinutes,
  timeLabelToDateOnDay,
} from '../src/utils/gameTime.ts';

test('preset list stays the existing 4 PM through 9 PM buttons', () => {
  assert.deepEqual([...PRESET_GAME_TIMES], [
    '4:00 PM',
    '5:00 PM',
    '6:00 PM',
    '7:00 PM',
    '8:00 PM',
    '9:00 PM',
  ]);
  assert.equal(DEFAULT_GAME_TIME_LABEL, '6:00 PM');
});

test('formats AM, PM, noon, and midnight labels', () => {
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 0, 0)), '12:00 AM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 0, 5)), '12:05 AM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 10, 30)), '10:30 AM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 12, 0)), '12:00 PM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 12, 15)), '12:15 PM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 18, 0)), '6:00 PM');
  assert.equal(formatGameTimeLabel(new Date(2026, 11, 22, 23, 55)), '11:55 PM');
});

test('parses AM/PM conversion, noon, midnight, and custom minutes', () => {
  assert.deepEqual(parseGameTimeLabel('12:00 AM'), { hours24: 0, minutes: 0 });
  assert.deepEqual(parseGameTimeLabel('12:05 AM'), { hours24: 0, minutes: 5 });
  assert.deepEqual(parseGameTimeLabel('10:30 AM'), { hours24: 10, minutes: 30 });
  assert.deepEqual(parseGameTimeLabel('12:00 PM'), { hours24: 12, minutes: 0 });
  assert.deepEqual(parseGameTimeLabel('12:15 PM'), { hours24: 12, minutes: 15 });
  assert.deepEqual(parseGameTimeLabel('6:00 PM'), { hours24: 18, minutes: 0 });
  assert.deepEqual(parseGameTimeLabel('11:55 PM'), { hours24: 23, minutes: 55 });
  assert.equal(parseGameTimeLabel('18:00'), null);
  assert.equal(parseGameTimeLabel('6:00'), null);
});

test('round-trips custom labels through local Date conversion', () => {
  for (const label of ['12:00 AM', '10:35 AM', '12:00 PM', '6:00 PM', '11:55 PM']) {
    const date = timeLabelToDateOnDay('2026-12-22', label);
    assert.ok(date);
    assert.equal(formatGameTimeLabel(date), label);
  }
});

test('snaps picker minutes to five-minute increments', () => {
  assert.equal(
    formatGameTimeLabel(snapDateToFiveMinutes(new Date(2026, 11, 22, 10, 32))),
    '10:30 AM'
  );
  assert.equal(
    formatGameTimeLabel(snapDateToFiveMinutes(new Date(2026, 11, 22, 10, 33))),
    '10:35 AM'
  );
  assert.equal(
    formatGameTimeLabel(snapDateToFiveMinutes(new Date(2026, 11, 22, 23, 58))),
    '12:00 AM'
  );
  assert.equal(
    formatGameTimeLabel(snapDateToFiveMinutes(new Date(2026, 11, 22, 12, 0))),
    '12:00 PM'
  );
});

test('next future default uses a five-minute slot after now', () => {
  const next = nextFiveMinuteFutureTime(new Date(2026, 11, 22, 18, 2, 10));
  assert.equal(formatGameTimeLabel(next), '6:05 PM');
  const onBoundary = nextFiveMinuteFutureTime(new Date(2026, 11, 22, 18, 0, 0));
  assert.equal(formatGameTimeLabel(onBoundary), '6:05 PM');
});

test('keeps 6:00 PM when it is still in the future, otherwise picks a future time', () => {
  const morning = new Date(2026, 11, 22, 10, 0, 0);
  assert.equal(defaultGameTimeLabel('Today', morning), '6:00 PM');
  assert.equal(defaultGameTimeLabel('Tomorrow', morning), '6:00 PM');

  const evening = new Date(2026, 11, 22, 18, 2, 0);
  assert.equal(defaultGameTimeLabel('Today', evening), '6:05 PM');
  assert.equal(defaultGameTimeLabel('Tomorrow', evening), '6:00 PM');
});

test('rejects past times on Today and allows the same clock time tomorrow', () => {
  const now = new Date(2026, 11, 22, 18, 30, 0);
  assert.equal(isScheduledGameInPast('Today', '6:00 PM', now), true);
  assert.equal(isScheduledGameInPast('Today', '6:30 PM', now), true);
  assert.equal(isScheduledGameInPast('Today', '6:35 PM', now), false);
  assert.equal(isScheduledGameInPast('Today', '10:30 AM', now), true);
  assert.equal(isScheduledGameInPast('Tomorrow', '10:30 AM', now), false);
  assert.equal(isScheduledGameInPast('Tomorrow', '12:00 AM', now), false);
  assert.equal(clampGameTimeLabel('Today', '4:00 PM', now), '6:35 PM');
});

test('custom labels persist through game insert and row mapping', () => {
  const input = {
    courtId: 'osm-node-55',
    courtName: 'Cached Court',
    courtLatitude: 40.7,
    courtLongitude: -73.99,
    courtAddress: '123 Main St',
    date: '2026-12-22',
    time: '10:35 AM',
    maxPlayers: 10,
    isPublic: true,
  };
  const inserted = gameInsertFromInput(input, { id: 'user-1', username: 'alex' });
  assert.equal(inserted.time, '10:35 AM');
  assert.equal(inserted.date, '2026-12-22');

  const mapped = mapGameRowToGame({
    id: 'game-1',
    host_id: 'user-1',
    host_username: 'alex',
    court_id: 'osm-node-55',
    court_name: 'Cached Court',
    court_latitude: 40.7,
    court_longitude: -73.99,
    court_address: '123 Main St',
    date: '2026-12-22',
    time: '12:00 AM',
    max_players: 10,
    current_players: 1,
    is_public: true,
    status: 'open',
  });
  assert.equal(mapped.time, '12:00 AM');
  assert.equal(isPresetGameTime('6:00 PM'), true);
  assert.equal(isPresetGameTime('10:35 AM'), false);
});
