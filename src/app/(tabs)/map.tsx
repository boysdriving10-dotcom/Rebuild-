import Constants from 'expo-constants';
import * as Location from 'expo-location';
import { router } from 'expo-router';
import * as Updates from 'expo-updates';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import MapView, { Marker, PROVIDER_DEFAULT, type Region } from 'react-native-maps';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CourtDetailContent } from '@/components/CourtDetailContent';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Colors, Fonts, FontSize, Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/context/AuthContext';
import { useGames } from '@/context/GamesContext';
import { isMeaningfulMapRegionChange, shouldStartMapSearch } from '@/data/mapRegion';
import { DEFAULT_REGION } from '@/data/mock';
import { courtFromCredibleDiscovery, filterCourtsByQuery } from '@/data/overpassCourts';
import { shouldShowNoCourtsNearbyHint } from '@/data/unverifiedLayer';
import { useCourtAddresses } from '@/hooks/useCourtAddresses';
import { useMapCourts } from '@/hooks/useMapCourts';
import type { Court, Game } from '@/types';
import {
  shouldShowCourtLoadingIndicator,
  shouldShowMapDiagnosticsOverlay,
  shouldShowMapErrorBar,
} from '@/utils/mapReleaseUi';

type LocationStatus = 'pending' | 'granted' | 'denied';

export { isMeaningfulMapRegionChange } from '@/data/mapRegion';

/** Build and update identity for the temporary on-screen court diagnostic. */
function mapBundleDiag(): string {
  const iosBuild = Constants.platform?.ios?.buildNumber ?? '-';
  const created =
    Updates.createdAt instanceof Date
      ? Updates.createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z')
      : '-';
  return `b=${iosBuild} emb=${Updates.isEmbeddedLaunch ? 1 : 0} rt=${Updates.runtimeVersion ?? '-'} ch=${Updates.channel ?? '-'} upd=${Updates.updateId ?? '-'} at=${created}`;
}

export default function MapScreen() {
  const insets = useSafeAreaInsets();
  const mapRef = useRef<MapView>(null);
  const { user } = useAuth();
  const { getGamesForCourt, joinGame } = useGames();
  const [query, setQuery] = useState('');
  const [selectedCourt, setSelectedCourt] = useState<Court | null>(null);
  const [selectedUnverified, setSelectedUnverified] = useState(false);
  const [locationStatus, setLocationStatus] = useState<LocationStatus>('pending');
  const [userCoord, setUserCoord] = useState<{ latitude: number; longitude: number } | null>(
    null
  );
  const [mapReady, setMapReady] = useState(false);
  /** True after the first intentional court search has been started. */
  const [hasSearchedCourts, setHasSearchedCourts] = useState(false);
  const didCenterOnUser = useRef(false);
  /**
   * Court search via MapView region events is off until GPS centers the user,
   * or the user meaningfully pans/zooms after deny/GPS failure.
   */
  const allowRegionCourtSearchRef = useRef(false);
  /** Baseline for the first unlock after deny (Brooklyn initialRegion). */
  const lockedRegionBaselineRef = useRef<Region>(DEFAULT_REGION);
  /** Last region that started a court search. Settling callbacks are compared to this. */
  const lastSearchRegionRef = useRef<Region | null>(null);

  const {
    courts,
    discoveries,
    loading,
    discovering,
    error,
    zoomedOut,
    diag,
    retry,
    onRegionChangeComplete,
  } = useMapCourts(DEFAULT_REGION);

  // Nominatim reverse-geocode for courts missing OSM addr:* (same system as old BallOut).
  const { courtsWithAddresses } = useCourtAddresses(courts);

  const searchResults = useMemo(
    () => filterCourtsByQuery(courtsWithAddresses, query),
    [courtsWithAddresses, query]
  );
  const trimmedQuery = query.trim();
  const showSearchPanel = trimmedQuery.length > 0;
  const sheetSelection = useMemo(() => {
    if (!selectedCourt) return null;
    const verified =
      courtsWithAddresses.find((court) => court.id === selectedCourt.id) ?? null;
    const inVerified = courts.some((court) => court.id === selectedCourt.id);
    if (selectedUnverified) {
      if (inVerified) {
        return { court: verified ?? selectedCourt, unverified: false as const };
      }
      if (discoveries.some((discovery) => discovery.id === selectedCourt.id)) {
        return { court: selectedCourt, unverified: true as const };
      }
      return null;
    }
    return { court: verified ?? selectedCourt, unverified: false as const };
  }, [courts, courtsWithAddresses, discoveries, selectedCourt, selectedUnverified]);

  // Drop a stored unverified selection once it is verified or leaves the map.
  // A verified selection stays open and reads its latest address from the derivation above.
  if (selectedCourt && selectedUnverified) {
    if (courts.some((court) => court.id === selectedCourt.id)) {
      setSelectedUnverified(false);
    } else if (!discoveries.some((discovery) => discovery.id === selectedCourt.id)) {
      setSelectedCourt(null);
      setSelectedUnverified(false);
    }
  }

  const courtGames = sheetSelection ? getGamesForCourt(sheetSelection.court.id) : [];

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (cancelled) return;

        if (status !== 'granted') {
          setLocationStatus('denied');
          return;
        }

        setLocationStatus('granted');
        const position = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (cancelled) return;

        const coord = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        setUserCoord(coord);
      } catch {
        if (!cancelled) setLocationStatus('denied');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Center on user; Overpass loads via onRegionChangeComplete (prototype-style).
  useEffect(() => {
    if (!mapReady || !userCoord || didCenterOnUser.current) return;
    didCenterOnUser.current = true;
    allowRegionCourtSearchRef.current = true;
    const region: Region = {
      latitude: userCoord.latitude,
      longitude: userCoord.longitude,
      latitudeDelta: 0.04,
      longitudeDelta: 0.04,
    };
    mapRef.current?.animateToRegion(region, 450);
    lastSearchRegionRef.current = region;
    setHasSearchedCourts(true);
    onRegionChangeComplete(region);
  }, [mapReady, userCoord, onRegionChangeComplete]);

  // Denied / GPS failure: keep the banner, do not auto-search Brooklyn.
  // Meaningful pan or zoom unlocks court search for the visible area.

  const handleRegionChangeComplete = useCallback(
    (region: Region) => {
      if (locationStatus === 'pending') return;

      if (!allowRegionCourtSearchRef.current) {
        // Still locked (deny/GPS fail): ignore Brooklyn initial camera and tiny jitter.
        if (!isMeaningfulMapRegionChange(lockedRegionBaselineRef.current, region)) {
          return;
        }
        allowRegionCourtSearchRef.current = true;
      }

      // Compare with the last searched region, not the previous callback.
      // An iOS settle can change the rounded bounds key without a real pan or zoom.
      if (!shouldStartMapSearch(lastSearchRegionRef.current, region)) {
        return;
      }

      lastSearchRegionRef.current = region;
      setHasSearchedCourts(true);
      onRegionChangeComplete(region);
    },
    [locationStatus, onRegionChangeComplete]
  );

  const recenter = useCallback(() => {
    if (!userCoord) return;
    allowRegionCourtSearchRef.current = true;
    const region: Region = {
      latitude: userCoord.latitude,
      longitude: userCoord.longitude,
      latitudeDelta: 0.04,
      longitudeDelta: 0.04,
    };
    mapRef.current?.animateToRegion(region, 400);
    lastSearchRegionRef.current = region;
    setHasSearchedCourts(true);
    onRegionChangeComplete(region);
  }, [userCoord, onRegionChangeComplete]);

  const resolveCourt = useCallback(
    (court: Court): Court =>
      courtsWithAddresses.find((c) => c.id === court.id) ?? court,
    [courtsWithAddresses]
  );

  const focusCourt = (court: Court) => {
    setSelectedUnverified(false);
    setSelectedCourt(resolveCourt(court));
    mapRef.current?.animateToRegion(
      {
        latitude: court.latitude,
        longitude: court.longitude,
        latitudeDelta: 0.02,
        longitudeDelta: 0.02,
      },
      350
    );
  };

  const goCreate = (court?: Court) => {
    setSelectedCourt(null);
    setSelectedUnverified(false);
    if (!court) {
      router.push('/(tabs)/create');
      return;
    }
    const withAddress = resolveCourt(court);
    router.push({
      pathname: '/(tabs)/create',
      params: {
        courtId: withAddress.id,
        courtName: withAddress.name,
        latitude: String(withAddress.latitude),
        longitude: String(withAddress.longitude),
        address: withAddress.address,
        unverified: sheetSelection?.unverified ? '1' : '0',
      },
    });
  };

  const handleJoinGame = async (game: Game) => {
    if (!user) return;
    const result = await joinGame(game.id, user.id);
    if (!result.ok) {
      Alert.alert('Couldn’t join', result.error);
      return;
    }
    setSelectedCourt(null);
    setSelectedUnverified(false);
    Alert.alert('Joined Game', `You're in for ${game.courtName} at ${game.time}.`);
  };

  const bundleLine = mapBundleDiag();
  const emptyOnScreen = shouldShowNoCourtsNearbyHint({
    hasSearchedCourts,
    loading,
    discovering,
    error,
    zoomedOut,
    verifiedCount: courts.length,
    discoveryCount: discoveries.length,
  });
  const screenLine = `len=${courts.length} empty=${emptyOnScreen ? 1 : 0} searched=${hasSearchedCourts ? 1 : 0} load=${loading ? 1 : 0} disc=${discovering ? 1 : 0} zoom=${zoomedOut ? 1 : 0} err=${error ? 1 : 0}`;
  const showDiagnosticsOverlay = shouldShowMapDiagnosticsOverlay(
    typeof __DEV__ !== 'undefined' && __DEV__
  );
  const showCourtLoadingIndicator = shouldShowCourtLoadingIndicator({ loading, discovering });
  const showMapErrorBar = shouldShowMapErrorBar({ error, loading, discovering, zoomedOut });

  useEffect(() => {
    console.log(`[courts-diag] bundle ${bundleLine}`);
  }, [bundleLine]);

  useEffect(() => {
    console.log(`[courts-diag] screen ${screenLine}`);
  }, [screenLine]);

  return (
    <View style={styles.root}>
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        provider={PROVIDER_DEFAULT}
        initialRegion={DEFAULT_REGION}
        showsUserLocation={locationStatus === 'granted'}
        showsMyLocationButton={false}
        showsCompass={false}
        scrollEnabled
        zoomEnabled
        rotateEnabled
        pitchEnabled
        userInterfaceStyle="dark"
        onMapReady={() => setMapReady(true)}
        onRegionChangeComplete={handleRegionChangeComplete}>
        {courts.map((court) => {
          const count = getGamesForCourt(court.id).length;
          return (
            <Marker
              key={court.id}
              coordinate={{
                latitude: court.latitude,
                longitude: court.longitude,
              }}
              title={court.name}
              description={
                count > 0
                  ? `${count} active game${count === 1 ? '' : 's'}`
                  : 'No active games'
              }
              pinColor={count > 0 ? Colors.accent : Colors.textMuted}
              tracksViewChanges={false}
              onPress={() => {
                setSelectedUnverified(false);
                setSelectedCourt(resolveCourt(court));
              }}
            />
          );
        })}
        {discoveries.map((discovery) => (
          <Marker
            key={`discovery-${discovery.id}`}
            coordinate={{
              latitude: discovery.latitude,
              longitude: discovery.longitude,
            }}
            title={discovery.name}
            description="Unverified"
            pinColor={Colors.mapMarkerUnverified}
            tracksViewChanges={false}
            onPress={() => {
              setSelectedUnverified(true);
              setSelectedCourt(courtFromCredibleDiscovery(discovery));
            }}
          />
        ))}
      </MapView>

      <View style={[styles.searchWrap, { top: insets.top + Spacing.sm }]}>
        <TextInput
          style={styles.searchInput}
          placeholder="Search courts"
          placeholderTextColor={Colors.textMuted}
          value={query}
          onChangeText={setQuery}
          selectionColor={Colors.accent}
          returnKeyType="search"
          clearButtonMode="while-editing"
          autoCorrect={false}
          autoCapitalize="none"
        />
        {showSearchPanel ? (
          <View style={styles.results}>
            {searchResults.length === 0 ? (
              <View style={styles.resultRow}>
                <Text style={styles.emptyResults}>No courts found</Text>
              </View>
            ) : (
              searchResults.slice(0, 5).map((court) => (
                <Pressable
                  key={court.id}
                  style={styles.resultRow}
                  onPress={() => {
                    setQuery('');
                    focusCourt(court);
                  }}>
                  <Text style={styles.resultName}>{court.name}</Text>
                  <Text style={styles.resultMeta}>{court.address}</Text>
                </Pressable>
              ))
            )}
          </View>
        ) : null}
      </View>

      {locationStatus === 'denied' ? (
        <View style={[styles.banner, { top: insets.top + 64 }]}>
          <Text style={styles.bannerText}>
            Location is off. You can still browse the map — enable it so BallOut can find basketball
            courts near you and recenter the map.
          </Text>
        </View>
      ) : null}

      {zoomedOut ? (
        <View style={styles.hintBar}>
          <Text style={styles.hintText}>Zoom in to load basketball courts</Text>
        </View>
      ) : null}

      {showMapErrorBar ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable onPress={retry} hitSlop={8} accessibilityRole="button">
            <Text style={styles.retryText}>Retry</Text>
          </Pressable>
        </View>
      ) : null}

      {emptyOnScreen ? (
        <View style={styles.hintBar}>
          <View>
            <Text style={styles.hintText}>No courts found nearby</Text>
            <Text style={styles.hintSubtext}>Try moving the map to another area.</Text>
          </View>
        </View>
      ) : null}

      {showCourtLoadingIndicator ? (
        <View style={styles.loadingPill} pointerEvents="none">
          <ActivityIndicator color={Colors.accent} size="small" />
          <View>
            <Text style={styles.loadingText}>Loading nearby courts…</Text>
            <Text style={styles.loadingSubtext}>This may take a few seconds.</Text>
          </View>
        </View>
      ) : null}

      {showDiagnosticsOverlay ? (
        <View
          pointerEvents="none"
          style={[
            styles.diag,
            { bottom: Math.max(insets.bottom, 4), right: locationStatus === 'granted' && userCoord ? 64 : 8 },
          ]}>
          <Text style={styles.diagText}>
            {bundleLine}
            {'\n'}
            {screenLine}
            {'\n'}
            {diag || 'diag: waiting'}
          </Text>
        </View>
      ) : null}

      {locationStatus === 'granted' && userCoord ? (
        <Pressable
          accessibilityLabel="Recenter on my location"
          onPress={recenter}
          style={[styles.recenter, { bottom: Math.max(insets.bottom, Spacing.lg) + Spacing.lg }]}>
          <Text style={styles.recenterIcon}>◎</Text>
        </Pressable>
      ) : null}

      <BottomSheet
        visible={sheetSelection !== null}
        onClose={() => {
          setSelectedCourt(null);
          setSelectedUnverified(false);
        }}>
        {sheetSelection ? (
          <CourtDetailContent
            court={sheetSelection.court}
            unverified={sheetSelection.unverified}
            games={courtGames}
            currentUserId={user?.id}
            onJoinGame={handleJoinGame}
            onStartGame={() => goCreate(sheetSelection.court)}
            onStartAnother={() => goCreate(sheetSelection.court)}
          />
        ) : null}
      </BottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: Colors.background,
    flex: 1,
  },
  searchWrap: {
    left: Spacing.lg,
    position: 'absolute',
    right: Spacing.lg,
    zIndex: 10,
  },
  searchInput: {
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.lg,
    borderWidth: 1,
    color: Colors.text,
    fontSize: FontSize.md,
    fontWeight: '500',
    minHeight: 48,
    paddingHorizontal: Spacing.lg,
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 6,
  },
  results: {
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.lg,
    borderWidth: 1,
    marginTop: Spacing.sm,
    overflow: 'hidden',
  },
  resultRow: {
    borderBottomColor: Colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
  },
  resultName: {
    color: Colors.text,
    fontSize: FontSize.md,
    fontWeight: '600',
  },
  resultMeta: {
    color: Colors.textSecondary,
    fontSize: FontSize.xs,
  },
  emptyResults: {
    color: Colors.textSecondary,
    fontSize: FontSize.md,
    fontWeight: '500',
  },
  banner: {
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.md,
    borderWidth: 1,
    left: Spacing.lg,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    position: 'absolute',
    right: Spacing.lg,
    zIndex: 9,
  },
  bannerText: {
    color: Colors.textSecondary,
    fontSize: FontSize.sm,
    fontWeight: '500',
    lineHeight: 18,
  },
  hintBar: {
    alignSelf: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.full,
    borderWidth: 1,
    bottom: 120,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    position: 'absolute',
    zIndex: 8,
  },
  hintText: {
    color: Colors.textSecondary,
    fontSize: FontSize.sm,
    fontWeight: '600',
  },
  hintSubtext: {
    color: Colors.textSecondary,
    fontSize: FontSize.xs,
    marginTop: 2,
  },
  errorBar: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.lg,
    borderWidth: 1,
    bottom: 120,
    flexDirection: 'row',
    gap: Spacing.md,
    left: Spacing.lg,
    maxWidth: 420,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    position: 'absolute',
    right: Spacing.lg,
    zIndex: 8,
  },
  errorText: {
    color: Colors.textSecondary,
    flex: 1,
    fontSize: FontSize.sm,
    fontWeight: '500',
    lineHeight: 18,
  },
  retryText: {
    color: Colors.accent,
    fontSize: FontSize.sm,
    fontWeight: '700',
  },
  loadingPill: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.full,
    borderWidth: 1,
    bottom: 120,
    flexDirection: 'row',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    position: 'absolute',
    zIndex: 13,
  },
  loadingText: {
    color: Colors.text,
    fontSize: FontSize.sm,
    fontWeight: '600',
  },
  loadingSubtext: {
    color: Colors.textSecondary,
    fontSize: FontSize.xs,
  },
  recenter: {
    alignItems: 'center',
    backgroundColor: Colors.surfaceElevated,
    borderColor: Colors.border,
    borderRadius: Radius.md,
    borderWidth: 1,
    height: 48,
    justifyContent: 'center',
    position: 'absolute',
    right: Spacing.lg,
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 4,
    width: 48,
    zIndex: 10,
  },
  diag: {
    backgroundColor: 'rgba(0, 0, 0, 0.82)',
    borderRadius: Radius.sm,
    left: 8,
    maxHeight: 78,
    overflow: 'hidden',
    paddingHorizontal: 6,
    paddingVertical: 4,
    position: 'absolute',
    zIndex: 12,
  },
  diagText: {
    color: Colors.textSecondary,
    fontFamily: Fonts.mono,
    fontSize: 10,
    lineHeight: 13,
  },
  recenterIcon: {
    color: Colors.accent,
    fontSize: 22,
    fontWeight: '700',
  },
});
