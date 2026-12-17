import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

/**
 * SecureStore rejects values larger than 2048 bytes. Count UTF-8 bytes, not
 * JavaScript characters, and stay on the documented limit.
 */
export const SECURE_STORE_VALUE_BYTES = 2048;

export type SessionKv = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
};

type SessionPointer = {
  balloutSessionChunks: number;
  slot: string;
};

/** UTF-8 size of one code point. Lone surrogates count as 3 bytes, matching TextEncoder. */
function utf8Size(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function byteLength(value: string): number {
  let total = 0;
  for (const char of value) {
    total += utf8Size(char.codePointAt(0) ?? 0);
  }
  return total;
}

/**
 * Split on UTF-8 code-point boundaries so each piece fits in one SecureStore item
 * and joining the pieces restores the original string.
 * This does not construct TextDecoder. Hermes in Expo SDK 57 does not provide it,
 * and Expo's polyfill is not guaranteed to have run when this module loads.
 */
export function splitUtf8ByBytes(value: string, maxBytes: number): string[] {
  if (byteLength(value) <= maxBytes) return [value];

  const parts: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const char of value) {
    const size = utf8Size(char.codePointAt(0) ?? 0);
    if (size > maxBytes) {
      throw new Error('SecureStore value contains a character larger than the byte limit.');
    }
    if (chunkBytes + size > maxBytes) {
      parts.push(chunk);
      chunk = char;
      chunkBytes = size;
    } else {
      chunk += char;
      chunkBytes += size;
    }
  }
  if (chunk.length > 0) parts.push(chunk);
  return parts;
}

function legacyChunkKey(key: string, index: number): string {
  return `${key}_chunk_${index}`;
}

function slotChunkKey(key: string, slot: string, index: number): string {
  return `${key}_slot_${slot}_chunk_${index}`;
}

function slotsIndexKey(key: string): string {
  return `${key}__slots`;
}

function parsePointer(raw: string): SessionPointer | null {
  if (!raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionPointer>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Object.keys(parsed).length !== 2 ||
      typeof parsed.balloutSessionChunks !== 'number' ||
      !Number.isInteger(parsed.balloutSessionChunks) ||
      parsed.balloutSessionChunks <= 0 ||
      typeof parsed.slot !== 'string' ||
      !/^v[0-9a-z]+_\d+$/.test(parsed.slot)
    ) {
      return null;
    }
    return { balloutSessionChunks: parsed.balloutSessionChunks, slot: parsed.slot };
  } catch {
    return null;
  }
}

async function readSlotIndex(store: SessionKv, key: string): Promise<string[]> {
  const raw = await store.getItem(slotsIndexKey(key));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((slot): slot is string => typeof slot === 'string');
  } catch {
    return [];
  }
}

async function writeSlotIndex(store: SessionKv, key: string, slots: string[]): Promise<void> {
  if (slots.length === 0) {
    await store.removeItem(slotsIndexKey(key));
    return;
  }
  await store.setItem(slotsIndexKey(key), JSON.stringify(slots));
}

/**
 * Keep the index to the published slot plus the slot being written.
 * Orphan ids left by interrupted writes are removed first so the index cannot
 * grow past SecureStore's byte limit. The active slot's chunks stay in place.
 */
async function retainBoundedSlotIndex(
  store: SessionKv,
  key: string,
  activeSlot: string | null,
  incomingSlot: string
): Promise<void> {
  const indexed = await readSlotIndex(store, key);
  for (const existing of indexed) {
    if (existing === activeSlot || existing === incomingSlot) continue;
    await deleteSlotChunks(store, key, existing);
  }
  const next = activeSlot ? [activeSlot, incomingSlot] : [incomingSlot];
  await writeSlotIndex(store, key, next);
}

async function deleteLegacyChunks(store: SessionKv, key: string): Promise<void> {
  for (let index = 0; ; index += 1) {
    const chunkKey = legacyChunkKey(key, index);
    const existing = await store.getItem(chunkKey);
    if (existing == null) return;
    await store.removeItem(chunkKey);
  }
}

async function deleteSlotChunks(store: SessionKv, key: string, slot: string): Promise<void> {
  for (let index = 0; ; index += 1) {
    const chunkKey = slotChunkKey(key, slot, index);
    const existing = await store.getItem(chunkKey);
    if (existing == null) return;
    await store.removeItem(chunkKey);
  }
}

async function deleteInactiveSlots(
  store: SessionKv,
  key: string,
  keep: string | null,
  previousSlot: string | null
): Promise<void> {
  const doomed = new Set(await readSlotIndex(store, key));
  if (previousSlot) doomed.add(previousSlot);
  if (keep) doomed.delete(keep);
  for (const slot of doomed) {
    await deleteSlotChunks(store, key, slot);
  }
  await writeSlotIndex(store, key, keep ? [keep] : []);
}

async function readSession(store: SessionKv, key: string): Promise<string | null> {
  const single = await store.getItem(key);
  if (single != null) {
    const pointer = parsePointer(single);
    if (!pointer) return single;

    const parts: string[] = [];
    for (let index = 0; index < pointer.balloutSessionChunks; index += 1) {
      const piece = await store.getItem(slotChunkKey(key, pointer.slot, index));
      if (piece == null) return null;
      parts.push(piece);
    }
    return parts.join('');
  }

  const legacy: string[] = [];
  for (let index = 0; ; index += 1) {
    const piece = await store.getItem(legacyChunkKey(key, index));
    if (piece == null) break;
    legacy.push(piece);
  }
  return legacy.length > 0 ? legacy.join('') : null;
}

async function writeSession(
  store: SessionKv,
  key: string,
  value: string,
  nextSlotId: () => string
): Promise<void> {
  const parts = splitUtf8ByBytes(value, SECURE_STORE_VALUE_BYTES);
  const previousRaw = await store.getItem(key);
  const previousPointer = previousRaw == null ? null : parsePointer(previousRaw);

  if (parts.length === 1) {
    // The new value is durable before any old chunk is removed.
    await store.setItem(key, parts[0]);
    await deleteLegacyChunks(store, key);
    await deleteInactiveSlots(store, key, null, previousPointer?.slot ?? null);
    return;
  }

  const slot = nextSlotId();
  if (previousPointer?.slot === slot) {
    throw new Error('Session slot id collided with the active session.');
  }

  await retainBoundedSlotIndex(store, key, previousPointer?.slot ?? null, slot);

  try {
    for (let index = 0; index < parts.length; index += 1) {
      await store.setItem(slotChunkKey(key, slot, index), parts[index]);
    }
  } catch (error) {
    await deleteSlotChunks(store, key, slot);
    await writeSlotIndex(
      store,
      key,
      (await readSlotIndex(store, key)).filter((existing) => existing !== slot)
    );
    throw error;
  }

  const pointer = JSON.stringify({
    balloutSessionChunks: parts.length,
    slot,
  } satisfies SessionPointer);
  if (byteLength(pointer) > SECURE_STORE_VALUE_BYTES) {
    await deleteSlotChunks(store, key, slot);
    await writeSlotIndex(
      store,
      key,
      (await readSlotIndex(store, key)).filter((existing) => existing !== slot)
    );
    throw new Error('Session pointer exceeds the SecureStore byte limit.');
  }

  // Publishing the pointer is the commit. Older chunks are removed only after this.
  await store.setItem(key, pointer);
  await deleteLegacyChunks(store, key);
  await deleteInactiveSlots(store, key, slot, previousPointer?.slot ?? null);
}

async function removeSession(store: SessionKv, key: string): Promise<void> {
  const current = await store.getItem(key);
  const pointer = current == null ? null : parsePointer(current);
  const indexed = await readSlotIndex(store, key);
  if (pointer) indexed.push(pointer.slot);

  // Drop chunks before the primary key so a concurrent read cannot fall back to them.
  await deleteLegacyChunks(store, key);
  for (const slot of new Set(indexed)) {
    await deleteSlotChunks(store, key, slot);
  }
  await store.removeItem(slotsIndexKey(key));
  await store.removeItem(key);
}

/**
 * Session storage that never destroys the readable session before its replacement
 * is fully written. Existing raw primary-key values and legacy `key_chunk_N`
 * values stay readable.
 */
export function createSessionStorage(store: SessionKv): SessionKv {
  let slotWriteCount = 0;
  let writeTail: Promise<void> = Promise.resolve();

  function nextSlotId(): string {
    slotWriteCount += 1;
    return `v${Date.now().toString(36)}_${slotWriteCount}`;
  }

  function enqueue(task: () => Promise<void>): Promise<void> {
    const run = writeTail.then(task, task);
    writeTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  return {
    getItem: (key) => readSession(store, key),
    setItem: (key, value) => enqueue(() => writeSession(store, key, value, nextSlotId)),
    removeItem: (key) => enqueue(() => removeSession(store, key)),
  };
}

type WebStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

type AuthStorageDeps = {
  getPlatform: () => Promise<string> | string;
  secureStore: SessionKv;
  getLocalStorage: () => WebStorage | undefined;
};

/** Web keeps one localStorage value. Native sessions use the chunked store. */
export function createAuthStorage(deps: AuthStorageDeps): SessionKv {
  const nativeSessions = createSessionStorage(deps.secureStore);

  async function platform(): Promise<string> {
    return deps.getPlatform();
  }

  return {
    getItem: async (key) => {
      if ((await platform()) === 'web') {
        const localStorage = deps.getLocalStorage();
        if (!localStorage) return null;
        return localStorage.getItem(key);
      }
      return nativeSessions.getItem(key);
    },
    setItem: async (key, value) => {
      if ((await platform()) === 'web') {
        const localStorage = deps.getLocalStorage();
        if (localStorage) localStorage.setItem(key, value);
        return;
      }
      await nativeSessions.setItem(key, value);
    },
    removeItem: async (key) => {
      if ((await platform()) === 'web') {
        const localStorage = deps.getLocalStorage();
        if (localStorage) localStorage.removeItem(key);
        return;
      }
      await nativeSessions.removeItem(key);
    },
  };
}

let secureStoreModule: Promise<typeof import('expo-secure-store')> | null = null;

function loadSecureStore(): Promise<typeof import('expo-secure-store')> {
  if (!secureStoreModule) {
    secureStoreModule = import('expo-secure-store');
  }
  return secureStoreModule;
}

const nativeSecureStore: SessionKv = {
  getItem: async (key) => (await loadSecureStore()).getItemAsync(key),
  setItem: async (key, value) => {
    await (await loadSecureStore()).setItemAsync(key, value);
  },
  removeItem: async (key) => {
    await (await loadSecureStore()).deleteItemAsync(key);
  },
};

let platformName: Promise<string> | null = null;

function loadPlatformName(): Promise<string> {
  if (!platformName) {
    platformName = import('react-native').then((mod) => mod.Platform.OS);
  }
  return platformName;
}

function canLoadReactNative(): boolean {
  const navigatorProduct = (globalThis.navigator as { product?: string } | undefined)?.product;
  if (navigatorProduct === 'ReactNative') return true;
  if ('HermesInternal' in globalThis) return true;
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

const unavailableStorage: SessionKv = {
  async getItem() {
    return null;
  },
  async setItem() {},
  async removeItem() {},
};

const ExpoSecureStoreAdapter = canLoadReactNative()
  ? createAuthStorage({
      getPlatform: loadPlatformName,
      secureStore: nativeSecureStore,
      getLocalStorage: () =>
        typeof localStorage === 'undefined' ? undefined : localStorage,
    })
  : unavailableStorage;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

if (!isSupabaseConfigured && typeof __DEV__ !== 'undefined' && __DEV__) {
  console.warn(
    '[auth] Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY. Add them to a .env file.'
  );
}

export const supabase = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseAnonKey || 'placeholder-anon-key',
  {
    auth: {
      storage: ExpoSecureStoreAdapter,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
  }
);
