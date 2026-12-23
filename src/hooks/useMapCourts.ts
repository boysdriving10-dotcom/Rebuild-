import { useCallback, useEffect, useRef, useState } from 'react';
import type { Region } from 'react-native-maps';

import { mergeCourtsWithFallback } from '@/data/fallbackCourts';
import {
  appendCourtDiagCoolToken,
  fetchCourtsInRegion,
  getBoundsCacheKey,
  getCachedCourts,
  getCachedDiscoveries,
  isRegionTooZoomedOut,
  OVERPASS_BUSY_ERROR,
  regionToBBox,
  withCourtLoadDiag,
  type BBox,
  type CredibleDiscovery,
} from '@/data/overpassCourts';
import {
  isCurrentSearchOwner,
  reduceUnverifiedLayer,
  regionRequestedDuringVerifiedFetch,
  type UnverifiedLayerEvent,
  type UnverifiedLayerState,
} from '@/data/unverifiedLayer';
import {
  createIngestCooldownBook,
  ingestCooldownBlock,
  onIngestBatchResult,
  recordIngestCooldown,
  shouldApplyVerifiedRefresh,
} from '@/services/courtIngestContract';
import {
  DISCOVERED_COURT_ID_CAP,
  canIngestDiscoveredCourts,
  chunkIdentities,
  fetchCourtsInBounds,
  listOsmIdentitiesForIngest,
  upsertDiscoveredCourtIds,
} from '@/services/courtsApi';
import type { Court } from '@/types';

function courtsInBBox(courts: Court[], bbox: BBox): Court[] {
  return courts.filter(
    (c) =>
      c.latitude >= bbox.south &&
      c.latitude <= bbox.north &&
      c.longitude >= bbox.west &&
      c.longitude <= bbox.east
  );
}

/** Temporary map diagnostic. Court ids and rounded coordinates only. */
function diagCoord(value: number): string {
  return value.toFixed(4);
}

function diagPin(court: Court): string {
  return `${court.id}@${diagCoord(court.latitude)},${diagCoord(court.longitude)}`;
}

function diagPins(courts: Court[]): string {
  if (courts.length === 0) return '0';
  const shown = courts.slice(0, 6).map(diagPin).join(' ');
  const extra = courts.length > 6 ? ` +${courts.length - 6}` : '';
  return `${courts.length} ${shown}${extra}`;
}

function diagIds(courts: Court[]): string {
  if (courts.length === 0) return '0';
  const shown = courts.slice(0, 6).map((court) => court.id).join(' ');
  const extra = courts.length > 6 ? ` +${courts.length - 6}` : '';
  return `${courts.length} ${shown}${extra}`;
}

/** Lead with source and conclusion so the clipped on-screen box still shows them. */
function diagOnScreen(fetchLine: string, conclusion: string): string {
  const search = /^s\d+/.exec(fetchLine)?.[0] ?? '';
  const src = /src=\S+/.exec(fetchLine)?.[0] ?? '';
  const abort = /abort=\d/.exec(fetchLine)?.[0] ?? '';
  const rows = /rows=-?\d+/.exec(fetchLine)?.[0] ?? '';
  const head = [search, src, abort, rows, conclusion].filter(Boolean).join(' ');
  return fetchLine ? `${head} | ${fetchLine}` : head;
}

function diagBox(bbox: BBox): string {
  return `${diagCoord(bbox.south)},${diagCoord(bbox.west)},${diagCoord(bbox.north)},${diagCoord(bbox.east)}`;
}

function diagFetchLine(input: {
  searchId: number;
  source: 'db' | 'refresh';
  aborted: boolean;
  bbox: BBox;
  ok: boolean;
  rows: Court[];
}): string {
  return `s${input.searchId} abort=${input.aborted ? 1 : 0} src=${input.source} box=${diagBox(input.bbox)} ok=${input.ok ? 1 : 0} rows=${input.ok ? input.rows.length : -1} ${input.ok ? diagPins(input.rows) : ''}`.trim();
}

const DEBOUNCE_MS = 500;
const VERIFIED_CACHE_TTL_MS = 5 * 60 * 1000;

type VerifiedCacheEntry = {
  courts: Court[];
  savedAt: number;
};

/** Memory cache for verified DB courts only — never store raw Overpass pins here. */
const verifiedCourtsCache = new Map<string, VerifiedCacheEntry>();

/**
 * Non-empty verified cache may paint the map immediately.
 * Empty `[]` must NOT count as a hit — signed-in users still need Overpass discovery.
 * A hit does not by itself skip discovery; see shouldSkipDiscoveryOnVerifiedCache.
 * Exported for regression tests (keep in sync with runSearch).
 */
export function shouldUseVerifiedCourtsCacheHit(cached: Court[] | null): boolean {
  return Array.isArray(cached) && cached.length > 0;
}

/**
 * Only non-empty verified DB results are stored in the memory cache.
 * Exported for regression tests (keep in sync with setCachedVerifiedCourts).
 */
export function shouldPersistVerifiedCourtsCache(courts: Court[]): boolean {
  return Array.isArray(courts) && courts.length > 0;
}

/**
 * Guests / signed-out / anonymous must not run Overpass discovery or ingestion.
 * Exported for regression tests.
 */
export function shouldAttemptCourtDiscovery(mayIngest: boolean): boolean {
  return mayIngest === true;
}

/**
 * Skip another Overpass round only inside the discovery refresh window, and
 * only when every id from that recent list is already ingested.
 * A non-empty Overpass response is not proof the area is fully covered.
 * After the refresh interval, search again even if those ids were ingested.
 * A non-empty verified cache by itself is not enough — that was the handful of
 * rows already in the DB, while the rest of the city was still undiscovered.
 */
export function shouldSkipDiscoveryOnVerifiedCache(options: {
  force: boolean;
  verifiedCacheHit: boolean;
  overpassCached: boolean;
  pendingIngestCount: number;
  /** False once the cached Overpass list is older than the refresh interval. */
  overpassDiscoveryFresh: boolean;
}): boolean {
  if (options.force) return false;
  if (!options.verifiedCacheHit) return false;
  if (!options.overpassCached) return false;
  if (!options.overpassDiscoveryFresh) return false;
  return options.pendingIngestCount === 0;
}

function getCachedVerifiedCourts(region: Region): Court[] | null {
  const key = getBoundsCacheKey(regionToBBox(region));
  const entry = verifiedCourtsCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > VERIFIED_CACHE_TTL_MS) {
    verifiedCourtsCache.delete(key);
    return null;
  }
  // Treat stale empty entries as a miss (defense in depth if an older build cached []).
  if (!shouldUseVerifiedCourtsCacheHit(entry.courts)) {
    verifiedCourtsCache.delete(key);
    return null;
  }
  return entry.courts;
}

function setCachedVerifiedCourts(region: Region, courts: Court[]) {
  const key = getBoundsCacheKey(regionToBBox(region));
  // Never cache empty verified results — that blocked signed-in discovery (Phase 3 review).
  if (!shouldPersistVerifiedCourtsCache(courts)) {
    verifiedCourtsCache.delete(key);
    return;
  }
  verifiedCourtsCache.set(key, { courts, savedAt: Date.now() });
}

export type MapCourtsState = {
  courts: Court[];
  /** Credible Overpass discoveries. Never merged into `courts`. */
  discoveries: CredibleDiscovery[];
  loading: boolean;
  /** True while signed-in Overpass discovery is running for the current search. */
  discovering: boolean;
  error: string | null;
  zoomedOut: boolean;
  /** Temporary on-screen trace. Court ids and rounded coordinates only. */
  diag: string;
  retry: () => void;
  onRegionChangeComplete: (region: Region) => void;
};

export { mergeCourtsWithFallback };

export function useMapCourts(_initialRegion: Region): MapCourtsState {
  const [courts, setCourts] = useState<Court[]>([]);
  const [discoveries, setDiscoveries] = useState<CredibleDiscovery[]>([]);
  const [loading, setLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomedOut, setZoomedOut] = useState(false);
  const [diag, setDiag] = useState('');
  const diagFetchRef = useRef('');
  const diagLineRef = useRef('');

  const regionRef = useRef(_initialRegion);
  const courtsRef = useRef<Court[]>([]);
  const layerRef = useRef<UnverifiedLayerState>({ searchKey: null, discoveries: [] });
  const loadingRef = useRef(false);
  const pendingRegionRef = useRef<Region | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** Monotonic id so only the latest in-flight search may update success/error UI. */
  const searchIdRef = useRef(0);
  /** Per-bounds-key ingest failures, plus a hook-wide block after HTTP 429. */
  const ingestCooldownsRef = useRef(createIngestCooldownBook());

  const publishDiag = useCallback((line: string) => {
    diagLineRef.current = line;
    console.log(`[courts-diag] ${line}`);
    setDiag(line);
  }, []);

  const publishCoolDiag = useCallback(
    (kind: 'overpass' | 'ingest') => {
      publishDiag(appendCourtDiagCoolToken(diagLineRef.current, kind));
    },
    [publishDiag]
  );

  const commitLayer = useCallback((event: UnverifiedLayerEvent) => {
    const next = reduceUnverifiedLayer(layerRef.current, event);
    layerRef.current = next;
    setDiscoveries(next.discoveries);
  }, []);

  const syncDiscoveriesToVerified = useCallback(() => {
    commitLayer({
      type: 'verified-refreshed',
      verifiedIds: courtsRef.current.map((court) => court.id),
    });
  }, [commitLayer]);

  const applyVerifiedToMap = useCallback(
    (region: Region, verified: Court[], showDiag: boolean, emptyDiag?: string | null) => {
      const bbox = regionToBBox(region);
      const next = mergeCourtsWithFallback(courtsRef.current, verified, bbox);
      courtsRef.current = next;
      setCourts(next);
      syncDiscoveriesToVerified();
      if (next.length > 0) {
        setError(null);
      } else if (showDiag && emptyDiag) {
        setError(withCourtLoadDiag('No courts found nearby', emptyDiag));
      } else {
        setError(null);
      }
      const line = `${diagOnScreen(
        diagFetchRef.current,
        `next=${diagIds(next)} ref=${courtsRef.current.length}`
      )} in=${diagPins(verified)} next=${diagPins(next)}`;
      publishDiag(line);
    },
    [publishDiag, syncDiscoveriesToVerified]
  );

  const runSearch = useCallback(async function searchRegion(region: Region, opts?: { force?: boolean }) {
    regionRef.current = region;

    if (isRegionTooZoomedOut(region)) {
      setZoomedOut(true);
      setError(null);
      setDiscovering(false);
      commitLayer({ type: 'cleared' });
      const line = `src=zoom box=${diagBox(regionToBBox(region))}`;
      publishDiag(line);
      return;
    }

    setZoomedOut(false);

    // If busy, queue latest area — do not abort mid-flight (keeps verified markers stable).
    // A genuinely new bounds key still drops unverified pins immediately.
    if (loadingRef.current) {
      pendingRegionRef.current = region;
      const requestedKey = getBoundsCacheKey(regionToBBox(region));
      const nextLayer = regionRequestedDuringVerifiedFetch(layerRef.current, requestedKey);
      if (nextLayer !== layerRef.current) {
        layerRef.current = nextLayer;
        setDiscoveries(nextLayer.discoveries);
      }
      if (__DEV__) {
        console.log('[courts] search skipped because another request is loading', {
          key: requestedKey,
        });
      }
      return;
    }

    // Retry (`force`) must hit the network — do not short-circuit on memory cache.
    // Paint a verified-cache hit immediately. A recent Overpass list can pause
    // another search only while its ids are still being ingested, or until the
    // discovery refresh interval elapses. It is not proof the area is complete.
    const force = !!opts?.force;
    const cached = !force ? getCachedVerifiedCourts(region) : null;
    const verifiedHit = shouldUseVerifiedCourtsCacheHit(cached);
    const bboxNow = regionToBBox(region);
    const overpassCached = !force ? getCachedCourts(region) : null;
    const overpassDiscoveryFresh = overpassCached != null;
    const pendingIngestCount =
      verifiedHit && overpassCached
        ? listOsmIdentitiesForIngest(
            courtsInBBox(overpassCached, bboxNow).map((court) => court.id),
            (cached as Court[]).map((court) => court.id)
          ).length
        : 0;

    const searchKey = getBoundsCacheKey(bboxNow);
    commitLayer({ type: 'region', key: searchKey });

    if (verifiedHit) {
      const next = mergeCourtsWithFallback([], cached as Court[], bboxNow);
      courtsRef.current = next;
      setCourts(next);
      syncDiscoveriesToVerified();
      setError(null);
      const line = `s${searchIdRef.current} src=cache box=${diagBox(bboxNow)} next=${diagPins(next)} ref=${courtsRef.current.length}`;
      publishDiag(line);
    }

    if (
      shouldSkipDiscoveryOnVerifiedCache({
        force,
        verifiedCacheHit: verifiedHit,
        overpassCached: overpassCached != null,
        pendingIngestCount,
        overpassDiscoveryFresh,
      })
    ) {
      const cachedDiscoveries = getCachedDiscoveries(region) ?? [];
      const verifiedIds = courtsRef.current.map((court) => court.id);
      queueMicrotask(() => {
        commitLayer({
          type: 'discoveries',
          key: searchKey,
          discoveries: cachedDiscoveries,
          verifiedIds,
        });
      });
      return;
    }

    const searchId = ++searchIdRef.current;
    const ownsSearch = () => isCurrentSearchOwner(searchId, searchIdRef.current);
    loadingRef.current = true;
    setLoading(true);
    setDiscovering(false);
    // Clear error only when starting a fresh attempt with nothing on the map yet.
    // Keep success UI if markers are already showing (avoids Retry flash from follow-ups).
    if (courtsRef.current.length === 0) {
      setError(null);
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const showDiag = !!opts?.force;
    const bbox = regionToBBox(region);

    // 1) Load verified courts from public.courts (primary map source).
    const dbResult = await fetchCourtsInBounds(bbox);
    const searchStillCurrent = () =>
      shouldApplyVerifiedRefresh({
        searchId,
        currentSearchId: searchIdRef.current,
        aborted: controller.signal.aborted,
      });
    const fetchAborted = !searchStillCurrent();
    diagFetchRef.current = diagFetchLine({
      searchId,
      source: 'db',
      aborted: fetchAborted,
      bbox,
      ok: dbResult.ok,
      rows: dbResult.ok ? dbResult.data : [],
    });

    if (fetchAborted) {
      const line = diagOnScreen(diagFetchRef.current, 'apply=-');
      publishDiag(line);
      if (ownsSearch()) {
        loadingRef.current = false;
        setLoading(false);
        setDiscovering(false);
      }
      return;
    }

    let verified: Court[] = [];

    if (dbResult.ok) {
      verified = dbResult.data;
      setCachedVerifiedCourts(region, verified);
      applyVerifiedToMap(region, verified, showDiag, verified.length === 0 ? 'empty@db' : null);
    } else {
      // Soft failure: keep in-bounds pins + verified fallback for these bounds.
      const next = mergeCourtsWithFallback(courtsRef.current, [], bbox);

      if (next.length > 0) {
        courtsRef.current = next;
        setCourts(next);
        syncDiscoveriesToVerified();
        setError(null);
        if (__DEV__) {
          console.log('[courts] DB load failed — showing in-bounds courts', {
            count: next.length,
            error: dbResult.error,
          });
        }
      } else {
        courtsRef.current = [];
        setCourts([]);
        syncDiscoveriesToVerified();
        setError(showDiag ? withCourtLoadDiag(dbResult.error, 'db') : dbResult.error);
      }
      const line = diagOnScreen(
        diagFetchRef.current,
        `apply=db-fail next=${diagIds(courtsRef.current)} ref=${courtsRef.current.length}`
      );
      publishDiag(line);
    }

    // End primary loading so the map is usable before optional discovery.
    if (ownsSearch()) {
      loadingRef.current = false;
      setLoading(false);
    }

    const justKey = getBoundsCacheKey(bbox);

    // If the user already moved on during the DB fetch, search that area next
    // instead of spending Overpass budget on a stale viewport.
    const pendingAfterDb = pendingRegionRef.current;
    if (pendingAfterDb) {
      const pendingKey = getBoundsCacheKey(regionToBBox(pendingAfterDb));
      if (pendingKey !== justKey) {
        pendingRegionRef.current = null;
        void searchRegion(pendingAfterDb);
        return;
      }
      pendingRegionRef.current = null;
    }

    // 2–5) Signed-in non-anonymous: Overpass for OSM IDs only → Edge Function → refetch DB.
    // Guests / signed-out / anonymous browse verified courts without ingestion.
    // Never display raw Overpass results as verified pins.
    if (searchStillCurrent()) {
      const mayIngest = await canIngestDiscoveredCourts();

      if (shouldAttemptCourtDiscovery(mayIngest) && searchStillCurrent()) {
        if (ownsSearch()) setDiscovering(true);
        let discovery: Awaited<ReturnType<typeof fetchCourtsInRegion>>;
        try {
          discovery = await fetchCourtsInRegion(region, {
            signal: controller.signal,
            force: opts?.force,
          });
        } catch {
          discovery = {
            ok: false,
            error: 'Could not load courts. Check your connection and try again.',
          };
        } finally {
          if (ownsSearch()) setDiscovering(false);
        }

        if (discovery.ok && searchStillCurrent()) {
          commitLayer({
            type: 'discoveries',
            key: justKey,
            discoveries: discovery.discoveries,
            verifiedIds: courtsRef.current.map((court) => court.id),
          });
          const knownIds = verified.map((c) => c.id);
          const elements = listOsmIdentitiesForIngest(
            courtsInBBox(discovery.courts, bbox).map((c) => c.id),
            knownIds
          );
          const ingestBlock = ingestCooldownBlock(
            ingestCooldownsRef.current,
            justKey,
            Date.now(),
            !!opts?.force
          );

          if (elements.length > 0 && ingestBlock) {
            publishCoolDiag('ingest');
          } else if (elements.length > 0) {
            for (const batch of chunkIdentities(elements, DISCOVERED_COURT_ID_CAP)) {
              if (!searchStillCurrent()) break;
              const ingest = await upsertDiscoveredCourtIds(batch);
              const step = onIngestBatchResult(
                Date.now(),
                ingest.ok,
                ingest.ok ? null : ingest.error
              );
              if (!ingest.ok) {
                // Cooldown applies to the next search. overpass_unavailable stops
                // this search. A client network miss can still try the next batch.
                recordIngestCooldown(
                  ingestCooldownsRef.current,
                  justKey,
                  Date.now(),
                  ingest.error
                );
                if (__DEV__) {
                  console.log('[courts] ingest batch failed', {
                    error: ingest.error,
                    continueLoop: step.continueLoop,
                  });
                }
                if (!step.continueLoop) break;
                continue;
              }

              // Show each batch as it lands so a dense city is not stuck at the first 40.
              const refreshed = await fetchCourtsInBounds(bbox);
              const refreshAborted = !searchStillCurrent();
              diagFetchRef.current = diagFetchLine({
                searchId,
                source: 'refresh',
                aborted: refreshAborted,
                bbox,
                ok: refreshed.ok,
                rows: refreshed.ok ? refreshed.data : [],
              });
              if (refreshAborted || !refreshed.ok) {
                const line = diagOnScreen(diagFetchRef.current, 'apply=-');
                publishDiag(line);
              }
              if (refreshed.ok && searchStillCurrent()) {
                setCachedVerifiedCourts(region, refreshed.data);
                applyVerifiedToMap(region, refreshed.data, false, null);
              }
            }
          }
        } else if (!discovery.ok && discovery.skippedCooldown && searchStillCurrent()) {
          publishCoolDiag('overpass');
          setError(OVERPASS_BUSY_ERROR);
        } else if (!discovery.ok && discovery.error !== 'Request cancelled.' && searchStillCurrent()) {
          // Keep verified pins, but do not report a failed search as "no courts".
          setError(showDiag ? withCourtLoadDiag(discovery.error, discovery.diag) : discovery.error);
          if (__DEV__) {
            console.log('[courts] Overpass discovery failed — keeping verified courts', {
              error: discovery.error,
              diag: discovery.diag,
            });
          }
        }
      }
    }

    // If the user settled on a newer area during discovery/ingest, search that next.
    const pending = pendingRegionRef.current;
    pendingRegionRef.current = null;
    if (pending) {
      const pendingKey = getBoundsCacheKey(regionToBBox(pending));
      if (pendingKey !== justKey) {
        void searchRegion(pending);
      }
    }
  }, [applyVerifiedToMap, commitLayer, publishCoolDiag, publishDiag, syncDiscoveriesToVerified]);

  const onRegionChangeComplete = useCallback(
    (region: Region) => {
      regionRef.current = region;

      if (__DEV__) {
        console.log('[courts] region settled', {
          key: getBoundsCacheKey(regionToBBox(region)),
          latitudeDelta: region.latitudeDelta,
        });
      }

      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        void runSearch(region);
      }, DEBOUNCE_MS);
    },
    [runSearch]
  );

  const retry = useCallback(() => {
    // Deliberate Retry: bypass this key's Overpass and ingest cooldowns once.
    // A server rate-limit block still applies.
    void runSearch(regionRef.current, { force: true });
  }, [runSearch]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
    };
  }, []);

  return {
    courts,
    discoveries,
    loading,
    discovering,
    error,
    zoomedOut,
    diag,
    retry,
    onRegionChangeComplete,
  };
}
