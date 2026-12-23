/**
 * Production map UI gates. Discovery, ranking, cache, and timeouts stay elsewhere.
 * Internal builds keep the on-screen court diagnostic overlay.
 */
export function shouldShowMapDiagnosticsOverlay(isDev: boolean): boolean {
  return isDev === true;
}

/** Court-loading pill stays visible for verified fetch and Overpass discovery. */
export function shouldShowCourtLoadingIndicator(options: {
  loading: boolean;
  discovering: boolean;
}): boolean {
  return options.loading === true || options.discovering === true;
}

/**
 * Error and Retry share the loading pill's map slot.
 * Hide that bar while discovery is still running so the pill stays unobstructed.
 */
export function shouldShowMapErrorBar(options: {
  error: string | null;
  loading: boolean;
  discovering: boolean;
  zoomedOut: boolean;
}): boolean {
  return Boolean(options.error) && !options.loading && !options.discovering && !options.zoomedOut;
}
