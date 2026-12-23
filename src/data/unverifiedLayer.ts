import { mergeCourtsWithFallback } from './fallbackCourts.ts';
import type { BBox, CredibleDiscovery } from './overpassCourts';
import type { Court } from '@/types';

/**
 * Hide a discovery only when a verified court already uses that exact OSM id.
 * Nearby courts with different ids stay visible.
 */
export function suppressDiscoveriesByVerifiedId(
  discoveries: readonly CredibleDiscovery[],
  verifiedIds: Iterable<string>
): CredibleDiscovery[] {
  const known = new Set(verifiedIds);
  return discoveries.filter((discovery) => !known.has(discovery.id));
}

export type UnverifiedLayerState = {
  searchKey: string | null;
  discoveries: CredibleDiscovery[];
};

export type UnverifiedLayerEvent =
  | { type: 'region'; key: string }
  | { type: 'verified-painted' }
  | {
      type: 'discoveries';
      key: string;
      discoveries: readonly CredibleDiscovery[];
      verifiedIds: Iterable<string>;
    }
  | { type: 'verified-refreshed'; verifiedIds: Iterable<string> }
  | { type: 'cleared' };

/**
 * Discovery list for the visible search.
 * A new region clears the previous list before the next response arrives.
 * Verified paint does not add discoveries. A later discovery event can.
 */
export function reduceUnverifiedLayer(
  state: UnverifiedLayerState,
  event: UnverifiedLayerEvent
): UnverifiedLayerState {
  switch (event.type) {
    case 'cleared':
      return { searchKey: null, discoveries: [] };
    case 'region':
      if (state.searchKey === event.key) return state;
      return { searchKey: event.key, discoveries: [] };
    case 'verified-painted':
      return state;
    case 'discoveries':
      if (event.key !== state.searchKey) return state;
      return {
        searchKey: state.searchKey,
        discoveries: suppressDiscoveriesByVerifiedId(event.discoveries, event.verifiedIds),
      };
    case 'verified-refreshed':
      return {
        searchKey: state.searchKey,
        discoveries: suppressDiscoveriesByVerifiedId(state.discoveries, event.verifiedIds),
      };
    default:
      return state;
  }
}

/**
 * A search region arrived while a verified database fetch is still running.
 * A new bounds key clears discoveries immediately. The same key keeps them.
 * The returned search key also rejects a later discovery payload for the old region.
 */
export function regionRequestedDuringVerifiedFetch(
  state: UnverifiedLayerState,
  requestedKey: string
): UnverifiedLayerState {
  return reduceUnverifiedLayer(state, { type: 'region', key: requestedKey });
}

/**
 * Verified map pins come only from mergeCourtsWithFallback.
 * Discoveries are returned beside that list and never added to it.
 */
/**
 * Empty-map hint. Discovery must finish first, and gray pins count as courts
 * on screen even when the verified list is empty.
 */
export function shouldShowNoCourtsNearbyHint(options: {
  hasSearchedCourts: boolean;
  loading: boolean;
  discovering: boolean;
  error: string | null;
  zoomedOut: boolean;
  verifiedCount: number;
  discoveryCount: number;
}): boolean {
  return (
    options.hasSearchedCourts &&
    !options.loading &&
    !options.discovering &&
    !options.error &&
    !options.zoomedOut &&
    options.verifiedCount === 0 &&
    options.discoveryCount === 0
  );
}

/**
 * Loading and discovery flags belong to the search that started them.
 * An older search must not clear a newer search's busy state.
 */
export function isCurrentSearchOwner(searchId: number, currentSearchId: number): boolean {
  return searchId === currentSearchId;
}

export function separateCourtLayers(
  existing: Court[],
  verified: Court[],
  discoveries: readonly CredibleDiscovery[],
  bbox: BBox
): { courts: Court[]; discoveries: CredibleDiscovery[] } {
  const courts = mergeCourtsWithFallback(existing, verified, bbox);
  return {
    courts,
    discoveries: suppressDiscoveriesByVerifiedId(
      discoveries,
      courts.map((court) => court.id)
    ),
  };
}
