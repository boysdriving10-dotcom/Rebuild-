/**
 * Client contract for a temporary Overpass miss from upsert-discovered-courts.
 * Run: node --experimental-strip-types --test scripts/test-ingest-contract.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INGEST_COOLDOWN_MS,
  createIngestCooldownBook,
  ingestCooldownBlock,
  interpretSupabaseFunctionInvoke,
  isTemporaryIngestBatchFailure,
  onIngestBatchResult,
  readFunctionInvokePayload,
  recordIngestCooldown,
  shouldApplyVerifiedRefresh,
} from '../src/services/courtIngestContract.ts';
import { chunkIdentities, listOsmIdentitiesForIngest } from '../src/services/osmCourtIds.ts';

test('HTTP 503 with ok:false becomes a failed ingest result', async () => {
  const body = {
    ok: false,
    error: 'overpass_unavailable',
    inserted: 0,
    skipped: 0,
    rejected: 0,
    retry_ids: [{ type: 'way', id: 9 }],
  };
  const payload = await readFunctionInvokePayload(null, {
    message: 'Edge Function returned a non-2xx status code',
    context: {
      status: 503,
      json: async () => body,
      clone() {
        return this;
      },
    },
  });
  const result = interpretSupabaseFunctionInvoke({
    data: payload,
    error: {
      message: 'Edge Function returned a non-2xx status code',
      context: { status: 503 },
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, 'overpass_unavailable');
  }
});

test('HTTP 503 with ok:false becomes a failed ingest result when the body is already parsed', () => {
  const result = interpretSupabaseFunctionInvoke({
    data: {
      ok: false,
      error: 'overpass_unavailable',
      inserted: 0,
      skipped: 0,
      rejected: 0,
      retry_ids: [
        { type: 'way', id: 3 },
        { type: 'way', id: 4 },
      ],
    },
    error: {
      message: 'Edge Function returned a non-2xx status code',
      context: { status: 503 },
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, 'overpass_unavailable');
  }
});

test('an unrecognized batch failure still stops later batches and retries the missing ids', () => {
  const discovered = ['osm-way-1', 'osm-way-2', 'osm-way-3', 'osm-way-4', 'osm-way-5', 'osm-way-6'];
  const batches = chunkIdentities(listOsmIdentitiesForIngest(discovered), 2);
  const now = 1_700_000_000_000;
  let cooldownUntil = 0;
  const called = [];
  let dbIds = [];

  for (const batch of batches) {
    if (now < cooldownUntil) break;
    called.push(batch.map((identity) => identity.id));
    const failed = batch.some((identity) => identity.id === 3);
    if (!failed) {
      dbIds = dbIds.concat(batch.map((identity) => `osm-${identity.type}-${identity.id}`));
    }
    const step = onIngestBatchResult(now, !failed);
    if (!step.continueLoop) {
      cooldownUntil = step.cooldownUntil ?? now;
      break;
    }
  }

  assert.deepEqual(called, [
    [1, 2],
    [3, 4],
  ]);
  assert.equal(INGEST_COOLDOWN_MS, 30_000);
  assert.equal(cooldownUntil, now + INGEST_COOLDOWN_MS);
  assert.equal(now + 1_000 < cooldownUntil, true);
  assert.deepEqual(dbIds, ['osm-way-1', 'osm-way-2']);

  const retry = listOsmIdentitiesForIngest(discovered, dbIds);
  assert.deepEqual(retry, [
    { type: 'way', id: 3 },
    { type: 'way', id: 4 },
    { type: 'way', id: 5 },
    { type: 'way', id: 6 },
  ]);
});

test('overpass_unavailable stops later batches in the same search', () => {
  const discovered = ['osm-way-1', 'osm-way-2', 'osm-way-3', 'osm-way-4', 'osm-way-5', 'osm-way-6'];
  const batches = chunkIdentities(listOsmIdentitiesForIngest(discovered), 2);
  const now = 1_700_000_000_000;
  let cooldownUntil = 0;
  const called = [];
  let dbIds = [];

  for (const batch of batches) {
    called.push(batch.map((identity) => identity.id));
    const failed = batch.some((identity) => identity.id === 3);
    const error = failed ? 'overpass_unavailable' : null;
    if (!failed) {
      dbIds = dbIds.concat(batch.map((identity) => `osm-${identity.type}-${identity.id}`));
    }
    assert.equal(isTemporaryIngestBatchFailure(error), false);
    const step = onIngestBatchResult(now, !failed, error);
    if (step.cooldownUntil) cooldownUntil = step.cooldownUntil;
    if (!step.continueLoop) break;
  }

  assert.deepEqual(called, [
    [1, 2],
    [3, 4],
  ]);
  assert.deepEqual(dbIds, ['osm-way-1', 'osm-way-2']);
  assert.equal(cooldownUntil, now + INGEST_COOLDOWN_MS);

  const retry = listOsmIdentitiesForIngest(discovered, dbIds);
  assert.deepEqual(retry, [
    { type: 'way', id: 3 },
    { type: 'way', id: 4 },
    { type: 'way', id: 5 },
    { type: 'way', id: 6 },
  ]);
});

test('a rate limit still stops later batches', () => {
  const discovered = ['osm-way-1', 'osm-way-2', 'osm-way-3', 'osm-way-4', 'osm-way-5', 'osm-way-6'];
  const batches = chunkIdentities(listOsmIdentitiesForIngest(discovered), 2);
  const now = 1_700_000_000_000;
  const called = [];
  let dbIds = [];
  let stopped = false;

  for (const batch of batches) {
    called.push(batch.map((identity) => identity.id));
    const rateLimited = batch.some((identity) => identity.id === 3);
    const error = rateLimited ? 'rate_limited' : null;
    if (!rateLimited) {
      dbIds = dbIds.concat(batch.map((identity) => `osm-${identity.type}-${identity.id}`));
    }
    assert.equal(isTemporaryIngestBatchFailure(error), false);
    const step = onIngestBatchResult(now, !rateLimited, error);
    if (!step.continueLoop) {
      stopped = true;
      assert.equal(step.cooldownUntil, now + INGEST_COOLDOWN_MS);
      break;
    }
  }

  assert.equal(stopped, true);
  assert.deepEqual(called, [
    [1, 2],
    [3, 4],
  ]);
  assert.deepEqual(dbIds, ['osm-way-1', 'osm-way-2']);
});

test('a failed Camden ingest blocks only Camden, and a 429 blocks Marlton too', () => {
  const now = 1_700_000_000_000;
  const book = createIngestCooldownBook();
  const calls = [];

  function attempt(target, at, force, outcome) {
    const block = ingestCooldownBlock(book, target, at, force);
    if (block) return { upsert: false, block };
    calls.push(target);
    if (!outcome.ok) {
      const step = onIngestBatchResult(at, false);
      assert.equal(step.continueLoop, false);
      recordIngestCooldown(book, target, at, outcome.error);
    }
    return { upsert: true, block: null };
  }

  assert.equal(
    attempt('camden', now, false, { ok: false, error: 'overpass_unavailable' }).upsert,
    true
  );
  assert.equal(attempt('camden', now + 1_000, false, { ok: true }).upsert, false);
  assert.equal(attempt('camden', now + 1_000, false, { ok: true }).block, 'key');
  assert.equal(attempt('marlton', now + 1_000, false, { ok: true }).upsert, true);
  assert.deepEqual(calls, ['camden', 'marlton']);
  assert.equal(attempt('camden', now + 1_000, true, { ok: true }).block, null);
  assert.equal(ingestCooldownBlock(book, 'camden', now + INGEST_COOLDOWN_MS, false), null);

  const limited = createIngestCooldownBook();
  recordIngestCooldown(limited, 'camden', now, 'rate_limited');
  assert.equal(ingestCooldownBlock(limited, 'marlton', now + 1_000, false), 'rate');
  assert.equal(ingestCooldownBlock(limited, 'marlton', now + 1_000, true), 'rate');
  recordIngestCooldown(limited, 'camden', now, 'global_rate_limited');
  assert.equal(ingestCooldownBlock(limited, 'marlton', now + 1_000, true), 'rate');
});

test('a newer search id does not apply a stale refresh', () => {
  assert.equal(
    shouldApplyVerifiedRefresh({ searchId: 4, currentSearchId: 4, aborted: false }),
    true
  );
  assert.equal(
    shouldApplyVerifiedRefresh({ searchId: 4, currentSearchId: 5, aborted: false }),
    false
  );
  assert.equal(
    shouldApplyVerifiedRefresh({ searchId: 4, currentSearchId: 4, aborted: true }),
    false
  );

  const batches = [[{ type: 'way', id: 1 }]];
  const calls = [];
  let currentSearchId = 4;
  for (const batch of batches) {
    if (
      !shouldApplyVerifiedRefresh({
        searchId: 4,
        currentSearchId,
        aborted: false,
      })
    ) {
      break;
    }
    calls.push(`upsert:${batch[0].id}`);
    currentSearchId = 5;
    calls.push('refresh');
    if (
      shouldApplyVerifiedRefresh({
        searchId: 4,
        currentSearchId,
        aborted: true,
      })
    ) {
      calls.push('apply');
    }
  }
  assert.deepEqual(calls, ['upsert:1', 'refresh']);
});

test('a successful batch refreshes and applies only while its search is current', () => {
  function runBatch(currentAtApply) {
    const calls = [];
    const searchId = 1;
    if (
      !shouldApplyVerifiedRefresh({
        searchId,
        currentSearchId: searchId,
        aborted: false,
      })
    ) {
      return calls;
    }
    calls.push('upsert');
    const step = onIngestBatchResult(0, true);
    assert.equal(step.continueLoop, true);
    calls.push('refresh');
    if (
      shouldApplyVerifiedRefresh({
        searchId,
        currentSearchId: currentAtApply,
        aborted: currentAtApply !== searchId,
      })
    ) {
      calls.push('apply');
    }
    return calls;
  }

  assert.deepEqual(runBatch(1), ['upsert', 'refresh', 'apply']);
  assert.deepEqual(runBatch(2), ['upsert', 'refresh']);
});
