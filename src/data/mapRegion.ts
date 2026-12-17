import type { Region } from 'react-native-maps';

/**
 * True when the user has panned or zoomed enough vs a baseline region.
 * Used so deny/GPS-failure does not search Brooklyn from tiny jitter or the initial camera,
 * and so a later iOS settle does not start another search.
 */
export function isMeaningfulMapRegionChange(from: Region, to: Region): boolean {
  const minCenterDelta = 0.002;
  const centerMoved =
    Math.abs(to.latitude - from.latitude) >= Math.max(from.latitudeDelta * 0.2, minCenterDelta) ||
    Math.abs(to.longitude - from.longitude) >= Math.max(from.longitudeDelta * 0.2, minCenterDelta);
  const zoomChanged =
    Math.abs(to.latitudeDelta - from.latitudeDelta) >= from.latitudeDelta * 0.15 ||
    Math.abs(to.longitudeDelta - from.longitudeDelta) >= from.longitudeDelta * 0.15;
  return centerMoved || zoomChanged;
}

/**
 * A camera callback starts a search only when it differs meaningfully from the
 * last region that was actually searched. The previous callback is not the baseline,
 * so several small settles cannot hide a real move, and one settle cannot clear discoveries.
 */
export function shouldStartMapSearch(lastSearched: Region | null, next: Region): boolean {
  if (!lastSearched) return true;
  return isMeaningfulMapRegionChange(lastSearched, next);
}
