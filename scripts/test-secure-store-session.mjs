/**
 * SecureStore session writes must not destroy the previous session first.
 * Run: node --experimental-strip-types --test scripts/test-secure-store-session.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  SECURE_STORE_VALUE_BYTES,
  createAuthStorage,
  createSessionStorage,
  splitUtf8ByBytes,
} from '../src/lib/supabase.ts';

const KEY = 'sb-test-auth-token';

function utf8Bytes(value) {
  return new TextEncoder().encode(value).length;
}

function createMemoryStore() {
  const data = new Map();
  const removed = [];
  return {
    data,
    removed,
    async getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async setItem(key, value) {
      if (utf8Bytes(value) > SECURE_STORE_VALUE_BYTES) {
        throw new Error(`SecureStore value exceeds ${SECURE_STORE_VALUE_BYTES} bytes`);
      }
      data.set(key, value);
    },
    async removeItem(key) {
      removed.push(key);
      data.delete(key);
    },
  };
}

function sessionJson(token, pad) {
  return JSON.stringify({
    access_token: token,
    refresh_token: token,
    expires_at: 1_700_000_000,
    pad,
  });
}

test('a value that fits is replaced before old chunks are deleted', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  store.data.set(`${KEY}_chunk_0`, 'legacy-a');
  store.data.set(`${KEY}_chunk_1`, 'legacy-b');

  await sessions.setItem(KEY, 'next-session');

  assert.equal(await sessions.getItem(KEY), 'next-session');
  assert.equal(store.data.get(KEY), 'next-session');
  assert.equal(store.data.has(`${KEY}_chunk_0`), false);
  assert.equal(store.data.has(`${KEY}_chunk_1`), false);
  assert.ok(store.removed.indexOf(KEY) === -1);
});

test('a failed small write leaves the previous primary session readable', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  await sessions.setItem(KEY, 'current-session');

  store.setItem = async (key, value) => {
    if (key === KEY && value === 'replacement') {
      throw new Error('disk full');
    }
    store.data.set(key, value);
  };

  await assert.rejects(sessions.setItem(KEY, 'replacement'), /disk full/);
  assert.equal(await sessions.getItem(KEY), 'current-session');
  assert.equal(store.data.get(KEY), 'current-session');
});

test('a failed small write leaves a legacy chunked session readable', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  store.data.set(`${KEY}_chunk_0`, 'leg-');
  store.data.set(`${KEY}_chunk_1`, 'acy');

  store.setItem = async () => {
    throw new Error('cannot publish');
  };

  await assert.rejects(sessions.setItem(KEY, 'replacement'), /cannot publish/);
  assert.equal(await sessions.getItem(KEY), 'leg-acy');
  assert.equal(store.data.has(`${KEY}_chunk_0`), true);
  assert.equal(store.data.has(`${KEY}_chunk_1`), true);
  assert.equal(store.data.has(KEY), false);
});

test('an interrupted chunk write keeps the previous session and hides the partial slot', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  const previous = sessionJson('previous', 'p'.repeat(100));
  await sessions.setItem(KEY, previous);
  const replacement = sessionJson('replacement', 'n'.repeat(4000));

  store.setItem = async (key, value) => {
    if (key.includes('_slot_') && key.endsWith('_chunk_1')) {
      throw new Error('interrupted');
    }
    store.data.set(key, value);
  };

  await assert.rejects(sessions.setItem(KEY, replacement), /interrupted/);
  assert.equal(await sessions.getItem(KEY), previous);
  assert.equal(
    [...store.data.keys()].some((key) => key.includes('_slot_')),
    false
  );
});

test('reads during a chunked replacement see the previous complete session', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  const previous = sessionJson('previous', 'p'.repeat(3000));
  const replacement = sessionJson('replacement', 'n'.repeat(3000));
  await sessions.setItem(KEY, previous);
  const previousPointer = JSON.parse(store.data.get(KEY));

  const seen = [];
  const baseSet = store.setItem.bind(store);
  store.setItem = async (key, value) => {
    await baseSet(key, value);
    if (key.includes('_slot_') || key === KEY) {
      seen.push(await sessions.getItem(KEY));
    }
    if (key.includes('_slot_') && key.includes(previousPointer.slot)) {
      throw new Error(`overwrote the active slot ${key}`);
    }
  };

  await sessions.setItem(KEY, replacement);

  assert.ok(seen.length >= 2);
  assert.deepEqual(new Set(seen), new Set([previous, replacement]));
  assert.equal(await sessions.getItem(KEY), replacement);
  assert.equal(
    [...store.data.keys()].some((key) => key.includes(previousPointer.slot)),
    false
  );
});

test('multi-byte characters round-trip inside the byte limit', async () => {
  const boundary = `${'a'.repeat(2046)}😀${'z'.repeat(80)}`;
  const pieces = splitUtf8ByBytes(boundary, SECURE_STORE_VALUE_BYTES);
  assert.equal(pieces.join(''), boundary);
  assert.ok(pieces.length > 1);
  for (const piece of pieces) {
    assert.ok(utf8Bytes(piece) <= SECURE_STORE_VALUE_BYTES);
    new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(piece));
  }

  const accented = 'é'.repeat(1500);
  assert.ok(accented.length < SECURE_STORE_VALUE_BYTES);
  assert.ok(utf8Bytes(accented) > SECURE_STORE_VALUE_BYTES);

  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  await sessions.setItem(KEY, accented);
  assert.equal(await sessions.getItem(KEY), accented);
  for (const [key, value] of store.data) {
    assert.ok(
      utf8Bytes(value) <= SECURE_STORE_VALUE_BYTES,
      `${key} is ${utf8Bytes(value)} bytes`
    );
  }
  await sessions.setItem(KEY, boundary);
  assert.equal(await sessions.getItem(KEY), boundary);
});

test('legacy raw JSON and legacy chunks stay readable and can be replaced', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  const raw = sessionJson('raw', 'short');
  store.data.set(KEY, raw);
  assert.equal(await sessions.getItem(KEY), raw);

  await sessions.setItem(KEY, sessionJson('after-raw', 'x'.repeat(3000)));
  assert.equal(
    await sessions.getItem(KEY),
    sessionJson('after-raw', 'x'.repeat(3000))
  );
  assert.notEqual(store.data.get(KEY), sessionJson('after-raw', 'x'.repeat(3000)));

  const legacyStore = createMemoryStore();
  const legacySessions = createSessionStorage(legacyStore);
  legacyStore.data.set(`${KEY}_chunk_0`, '{"access_token":');
  legacyStore.data.set(`${KEY}_chunk_1`, '"legacy"}');
  assert.equal(await legacySessions.getItem(KEY), '{"access_token":"legacy"}');

  await legacySessions.setItem(KEY, 'published');
  assert.equal(await legacySessions.getItem(KEY), 'published');
  assert.equal(legacyStore.data.has(`${KEY}_chunk_0`), false);
  assert.equal(legacyStore.data.has(`${KEY}_chunk_1`), false);
});

test('sign-out removes the active session, legacy chunks, and staged chunks', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  await sessions.setItem(KEY, sessionJson('active', 'a'.repeat(3000)));
  store.data.set(`${KEY}_chunk_0`, 'legacy-secret');
  store.data.set(`${KEY}__slots`, JSON.stringify(['active-slot', 'orphan']));
  store.data.set(`${KEY}_slot_orphan_chunk_0`, 'orphan-secret');
  store.data.set(`${KEY}_slot_orphan_chunk_1`, 'still-secret');

  await sessions.removeItem(KEY);

  assert.equal(await sessions.getItem(KEY), null);
  for (const [key, value] of store.data) {
    assert.equal(value.includes('secret'), false, key);
    assert.equal(value.includes('access_token'), false, key);
  }
  assert.equal(store.data.has(KEY), false);
  assert.equal(store.data.has(`${KEY}__slots`), false);
  assert.equal(store.data.has(`${KEY}_chunk_0`), false);
  assert.equal(store.data.has(`${KEY}_slot_orphan_chunk_0`), false);
  assert.equal(store.data.has(`${KEY}_slot_orphan_chunk_1`), false);
});

test('a bloated slot index cannot block the next save or delete the active session', async () => {
  const store = createMemoryStore();
  const sessions = createSessionStorage(store);
  const previous = sessionJson('previous', 'p'.repeat(3000));
  await sessions.setItem(KEY, previous);
  const pointer = JSON.parse(store.data.get(KEY));
  const activeChunk = `${KEY}_slot_${pointer.slot}_chunk_0`;
  assert.equal(store.data.has(activeChunk), true);

  const slots = [pointer.slot];
  let encoded = JSON.stringify(slots);
  let count = 0;
  while (utf8Bytes(encoded) <= SECURE_STORE_VALUE_BYTES) {
    const candidate = `o${count.toString(36).padStart(12, '0')}`;
    const next = JSON.stringify([...slots, candidate]);
    if (utf8Bytes(next) > SECURE_STORE_VALUE_BYTES) break;
    slots.push(candidate);
    encoded = next;
    count += 1;
  }
  assert.ok(count > 10);
  assert.ok(utf8Bytes(encoded) <= SECURE_STORE_VALUE_BYTES);
  assert.ok(utf8Bytes(JSON.stringify([...slots, 'vextra_1'])) > SECURE_STORE_VALUE_BYTES);
  store.data.set(`${KEY}__slots`, encoded);

  const replacement = sessionJson('replacement', 'n'.repeat(3000));
  const publish = store.setItem.bind(store);
  store.setItem = async (key, value) => {
    if (
      key.includes('_slot_') &&
      key.endsWith('_chunk_1') &&
      !key.includes(`_slot_${pointer.slot}_`)
    ) {
      throw new Error('interrupted');
    }
    await publish(key, value);
  };
  await assert.rejects(sessions.setItem(KEY, replacement), /interrupted/);
  assert.equal(await sessions.getItem(KEY), previous);
  assert.equal(store.data.has(activeChunk), true);

  store.setItem = publish;
  await sessions.setItem(KEY, replacement);
  assert.equal(await sessions.getItem(KEY), replacement);
  const index = store.data.get(`${KEY}__slots`);
  assert.equal(typeof index, 'string');
  assert.ok(utf8Bytes(index) <= SECURE_STORE_VALUE_BYTES);
  assert.ok(JSON.parse(index).length <= 2);
});

test('importing the storage adapter does not construct TextDecoder', () => {
  const moduleUrl = new URL('../src/lib/supabase.ts', import.meta.url).href;
  const source = `
    const RealTextDecoder = globalThis.TextDecoder;
    globalThis.TextDecoder = class TextDecoder extends RealTextDecoder {
      constructor(...args) {
        const stack = new Error().stack ?? '';
        if (stack.includes('/src/lib/supabase.ts')) {
          throw new Error('TextDecoder was constructed by the storage adapter');
        }
        super(...args);
      }
    };
    const {
      SECURE_STORE_VALUE_BYTES,
      createAuthStorage,
      createSessionStorage,
      splitUtf8ByBytes,
    } = await import(${JSON.stringify(moduleUrl)});

    globalThis.TextDecoder = function TextDecoder() {
      throw new Error('TextDecoder was constructed');
    };

    const memory = new Map();
    const store = {
      async getItem(key) {
        return memory.has(key) ? memory.get(key) : null;
      },
      async setItem(key, value) {
        if (new TextEncoder().encode(value).length > SECURE_STORE_VALUE_BYTES) {
          throw new Error('over byte limit');
        }
        memory.set(key, value);
      },
      async removeItem(key) {
        memory.delete(key);
      },
    };
    const sessions = createSessionStorage(store);
    const value = ${JSON.stringify(`${'a'.repeat(2046)}😀${'é'.repeat(40)}`)};
    await sessions.setItem('sb-test-auth-token', value);
    if ((await sessions.getItem('sb-test-auth-token')) !== value) {
      throw new Error('round trip failed');
    }
    const parts = splitUtf8ByBytes(value, SECURE_STORE_VALUE_BYTES);
    if (parts.join('') !== value) throw new Error('split did not rejoin');
    for (const part of parts) {
      if (new TextEncoder().encode(part).length > SECURE_STORE_VALUE_BYTES) {
        throw new Error('chunk exceeds the byte limit');
      }
    }
    const auth = createAuthStorage({
      getPlatform: () => 'ios',
      secureStore: store,
      getLocalStorage: () => undefined,
    });
    if ((await auth.getItem('sb-test-auth-token')) !== value) {
      throw new Error('adapter read failed');
    }
  `;
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', source],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
});

test('web storage keeps one localStorage value and does not use SecureStore', async () => {
  const calls = [];
  const local = new Map();
  const auth = createAuthStorage({
    getPlatform: () => 'web',
    secureStore: {
      async getItem(key) {
        calls.push(['get', key]);
        return null;
      },
      async setItem(key) {
        calls.push(['set', key]);
      },
      async removeItem(key) {
        calls.push(['remove', key]);
      },
    },
    getLocalStorage: () => ({
      getItem: (key) => (local.has(key) ? local.get(key) : null),
      setItem: (key, value) => {
        local.set(key, value);
      },
      removeItem: (key) => {
        local.delete(key);
      },
    }),
  });

  const value = `é${'n'.repeat(3000)}`;
  await auth.setItem(KEY, value);
  assert.equal(await auth.getItem(KEY), value);
  assert.equal(local.get(KEY), value);
  await auth.removeItem(KEY);
  assert.equal(await auth.getItem(KEY), null);
  assert.deepEqual(calls, []);
});
