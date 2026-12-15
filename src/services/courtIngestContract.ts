/**
 * Shared client contract for upsert-discovered-courts.
 * HTTP 503 and ok:false both fail the batch so the map cooldown can retry.
 */

export const INGEST_COOLDOWN_MS = 30_000;

export type DiscoveredCourtCounts = {
  inserted: number;
  skipped: number;
  rejected: number;
  refreshed?: number;
  remaining?: number;
};

export type DiscoveredCourtInvokeResult =
  | { ok: true; data: DiscoveredCourtCounts }
  | { ok: false; error: string };

type InvokeError = {
  message?: string;
  context?: { status?: number };
} | null;

function payloadRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  return payload as Record<string, unknown>;
}

/**
 * Map a Supabase function invoke result onto the court-ingest result.
 * A 503 body with ok:false is a temporary Overpass miss, not a completed batch.
 */
export function interpretDiscoveredCourtInvoke(input: {
  httpStatus: number | null;
  payload: unknown;
  transportError?: string | null;
}): DiscoveredCourtInvokeResult {
  const payload = payloadRecord(input.payload);
  const payloadOk = payload?.ok;
  const payloadError = typeof payload?.error === 'string' ? payload.error : null;

  if (input.httpStatus === 503 || payloadOk === false) {
    return {
      ok: false,
      error: payloadError || input.transportError || 'Court discovery failed.',
    };
  }

  if (input.transportError) {
    return { ok: false, error: input.transportError };
  }

  if (!payload) {
    return { ok: false, error: 'Unexpected response from court discovery.' };
  }

  return {
    ok: true,
    data: {
      inserted: Number(payload.inserted) || 0,
      skipped: Number(payload.skipped) || 0,
      rejected: Number(payload.rejected) || 0,
      refreshed: typeof payload.refreshed === 'number' ? payload.refreshed : undefined,
      remaining: typeof payload.remaining === 'number' ? payload.remaining : undefined,
    },
  };
}

/** Read the HTTP status Supabase attaches to a non-2xx FunctionsHttpError, when present. */
export function httpStatusFromInvokeError(error: InvokeError): number | null {
  const status = error?.context?.status;
  return typeof status === 'number' ? status : null;
}

type JsonBody = { json: () => Promise<unknown>; clone?: () => JsonBody };

/**
 * supabase-js returns data: null for non-2xx and leaves the Response on error.context.
 * Read that body so a 503 overpass_unavailable result is visible to the caller.
 */
export async function readFunctionInvokePayload(
  data: unknown,
  error: InvokeError
): Promise<unknown> {
  if (data != null) return data;
  const context = error?.context as (JsonBody & { status?: number }) | undefined;
  const source = context?.clone?.() ?? context;
  if (!source || typeof source.json !== 'function') return null;
  try {
    return await source.json();
  } catch {
    return null;
  }
}

export function interpretSupabaseFunctionInvoke(result: {
  data: unknown;
  error: InvokeError;
}): DiscoveredCourtInvokeResult {
  const httpStatus = result.error ? httpStatusFromInvokeError(result.error) : 200;
  return interpretDiscoveredCourtInvoke({
    httpStatus,
    payload: result.data,
    transportError: result.error?.message ?? null,
  });
}

/**
 * Batch errors where a later chunk may still succeed without another paid
 * Overpass outage. overpass_unavailable is not included: that request already
 * used the shared mirror deadline, and another batch would spend another rate-limit call.
 */
const TEMPORARY_INGEST_BATCH_ERRORS = new Set([
  'Court discovery failed.',
  'Network error. Check your connection and try again.',
]);

export function isTemporaryIngestBatchFailure(error: string | null | undefined): boolean {
  return typeof error === 'string' && TEMPORARY_INGEST_BATCH_ERRORS.has(error);
}

/**
 * One step of the map ingest loop.
 * Success continues.
 * A client network miss records the 30-second cooldown and still lets later
 * batches in this search run. overpass_unavailable, rate limits, auth failures,
 * and any unrecognized failure stop the loop so the same outage is not retried.
 */
export function onIngestBatchResult(
  now: number,
  outcomeOk: boolean,
  error?: string | null
): { cooldownUntil: number | null; continueLoop: boolean } {
  if (outcomeOk) {
    return { cooldownUntil: null, continueLoop: true };
  }
  return {
    cooldownUntil: now + INGEST_COOLDOWN_MS,
    continueLoop: isTemporaryIngestBatchFailure(error),
  };
}

const INGEST_RATE_LIMIT_ERRORS = new Set(['rate_limited', 'global_rate_limited']);

/** Per-bounds-key ingest cooldowns, plus one hook-wide block for server rate limits. */
export type IngestCooldownBook = {
  untilByKey: Map<string, number>;
  rateLimitUntil: number;
};

export function createIngestCooldownBook(): IngestCooldownBook {
  return { untilByKey: new Map(), rateLimitUntil: 0 };
}

/**
 * 'rate' blocks every area, including Retry. 'key' blocks one bounds key.
 * Retry (`force`) bypasses a key cooldown and does not bypass a server 429.
 */
export function ingestCooldownBlock(
  book: IngestCooldownBook,
  key: string,
  now: number,
  force: boolean
): 'rate' | 'key' | null {
  if (now < book.rateLimitUntil) return 'rate';
  if (force) return null;
  const until = book.untilByKey.get(key) ?? 0;
  if (now < until) return 'key';
  return null;
}

/** Record a failed batch. Rate-limit errors block the whole hook; others block this key. */
export function recordIngestCooldown(
  book: IngestCooldownBook,
  key: string,
  now: number,
  error: string
): number {
  const until = now + INGEST_COOLDOWN_MS;
  if (INGEST_RATE_LIMIT_ERRORS.has(error)) {
    book.rateLimitUntil = until;
  } else {
    book.untilByKey.set(key, until);
  }
  return until;
}

/** Latest in-flight search only. A newer searchId or an abort must not paint. */
export function shouldApplyVerifiedRefresh(options: {
  searchId: number;
  currentSearchId: number;
  aborted: boolean;
}): boolean {
  return !options.aborted && options.searchId === options.currentSearchId;
}
