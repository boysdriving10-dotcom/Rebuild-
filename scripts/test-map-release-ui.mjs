/**
 * Production map overlay and loading-indicator visibility.
 * Run: node --experimental-strip-types --test scripts/test-map-release-ui.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  shouldShowCourtLoadingIndicator,
  shouldShowMapDiagnosticsOverlay,
  shouldShowMapErrorBar,
} from '../src/utils/mapReleaseUi.ts';

const mapSource = readFileSync(new URL('../src/app/(tabs)/map.tsx', import.meta.url), 'utf8');

test('production builds hide the developer diagnostics overlay', () => {
  assert.equal(shouldShowMapDiagnosticsOverlay(false), false);
  assert.equal(shouldShowMapDiagnosticsOverlay(true), true);
  assert.match(mapSource, /shouldShowMapDiagnosticsOverlay\(/);
  assert.match(mapSource, /\[courts-diag\]/);
});

test('court-loading indicator stays visible during loading and discovery', () => {
  assert.equal(shouldShowCourtLoadingIndicator({ loading: true, discovering: false }), true);
  assert.equal(shouldShowCourtLoadingIndicator({ loading: false, discovering: true }), true);
  assert.equal(shouldShowCourtLoadingIndicator({ loading: true, discovering: true }), true);
  assert.equal(shouldShowCourtLoadingIndicator({ loading: false, discovering: false }), false);
  assert.match(mapSource, /Loading nearby courts/);
  assert.match(mapSource, /shouldShowCourtLoadingIndicator\(/);
});

test('error bar does not cover the loading indicator during discovery', () => {
  assert.equal(
    shouldShowMapErrorBar({
      error: 'Court service is busy. Tap retry or pan the map to try again.',
      loading: false,
      discovering: true,
      zoomedOut: false,
    }),
    false
  );
  assert.equal(
    shouldShowMapErrorBar({
      error: 'Could not load courts. Check your connection and try again.',
      loading: false,
      discovering: false,
      zoomedOut: false,
    }),
    true
  );
  assert.match(mapSource, /shouldShowMapErrorBar\(/);
});

test('map marker colors stay the existing verified and unverified pins', () => {
  assert.match(mapSource, /pinColor=\{count > 0 \? Colors\.accent : Colors\.textMuted\}/);
  assert.match(mapSource, /pinColor=\{Colors\.mapMarkerUnverified\}/);
  assert.match(mapSource, /description="Unverified"/);
});
