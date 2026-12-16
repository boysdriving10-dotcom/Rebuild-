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
