import { useEffect, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Appearance, AppState, Linking, Platform, StatusBar } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { DarkTheme, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { DeparturesScreen, HomeScreen } from './LiveScreens';
import { AboutScreen, AppearanceScreen, CardDisplayScreen, ManageScreen, PlansScreen, SettingsScreen } from './ManageScreens';
import { navigationRef, plansLinking, type Routes } from './navigation';
import { FirstSaveOfferScreen, WidgetSetupScreen } from './OnboardingOffer';
import { createRuntime } from './runtime';
import { Runtime } from './screen-context';
import { PickerScreen, PlatformDetailsScreen, SearchScreen } from './SearchScreens';
import { paletteFor, Theme } from './theme';

const Stack = createNativeStackNavigator<Routes>();

/** Root native stack, preference session and visible-station ownership. */
export function App() {
  const [runtime] = useState(createRuntime);
  const [reducedMotion, setReducedMotion] = useState<boolean | null>(null);
  const { preferences, stations, catalogue, synthetic } = runtime;
  const { mockPlan } = useSyncExternalStore(preferences.subscribe, preferences.get);
  const [linking] = useState(() => ({
    ...plansLinking,
    filter: (url: string) => preferences.get().firstSaveCompleted && plansLinking.filter?.(url) === true,
    getInitialURL: async () => {
      await preferences.load();
      return Linking.getInitialURL();
    },
  }));
  const palette = paletteFor(false);
  const syncVisible = () => {
    if (!navigationRef.isReady()) return;
    const screen = navigationRef.getCurrentRoute();
    if (screen?.name === 'Home') {
      stations.own(preferences.get().cards.filter(catalogue.has).map(card => card.stationId));
    } else if ((screen?.name === 'Departures' && !(screen.params as Routes['Departures']).guided) || screen?.name === 'FirstSaveOffer') {
      const selection = (screen.params as Routes['Departures']).selection;
      stations.own(catalogue.has(selection) ? [selection.stationId] : []);
    } else {
      stations.own([]);
    }
  };
  useEffect(() => {
    let current = true;
    let undoTimer: ReturnType<typeof setTimeout> | undefined;
    const subscription = preferences.subscribe(() => {
      syncVisible();
      clearTimeout(undoTimer);
      const removal = preferences.get().removal;
      if (removal) undoTimer = setTimeout(preferences.expireUndo, Math.max(0, removal.expiresAt - Date.now()));
    });
    void preferences.load();
    if (AppState.currentState) stations.setActive(AppState.currentState === 'active');
    const foreground = AppState.addEventListener('change', state => {
      preferences.expireUndo();
      stations.setActive(state === 'active');
    });
    // API results establish endpoint availability, so disable unused fallback HTTP probes.
    if (!synthetic) NetInfo.configure({ reachabilityShouldRun: () => false });
    const network = synthetic ? undefined : NetInfo.addEventListener(state => {
      stations.setOnline(state.isConnected !== false);
    });
    let motionChanged = false;
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', enabled => {
      motionChanged = true;
      if (current) setReducedMotion(enabled);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(
      enabled => { if (current && !motionChanged) setReducedMotion(enabled); },
      () => { /* Keep optional motion disabled while the preference is unknown. */ },
    );
    return () => {
      current = false;
      clearTimeout(undoTimer);
      subscription();
      foreground.remove();
      network?.();
      motion.remove();
      stations.dispose();
    };
  }, [catalogue, preferences, stations, synthetic]);

  useEffect(() => {
    Appearance.setColorScheme('dark');
  }, []);

  useEffect(() => {
    const widgetEnabled = (process.env.EXPO_PUBLIC_NEXTBRANCH_WIDGET_PROTOTYPE === '1' && __DEV__)
      || (process.env.EXPO_PUBLIC_NEXTBRANCH_TESTFLIGHT_WIDGET === '1' && !__DEV__);
    if (widgetEnabled && Platform.OS === 'ios') {
      try {
        const { connectSavedPlatformWidgets } = require('./widget-publisher') as typeof import('./widget-publisher');
        return connectSavedPlatformWidgets(runtime);
      } catch (error) {
        console.warn('Could not start the saved-platform widgets', error);
      }
    }
  }, [runtime]);

  return <SafeAreaProvider>
    <Theme.Provider value={palette}>
      <Runtime.Provider value={runtime}>
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.surface }}>
          <StatusBar barStyle="light-content" />
            <NavigationContainer ref={navigationRef} linking={mockPlan ? linking : undefined}
              onReady={syncVisible} onStateChange={syncVisible}
              theme={{ ...DarkTheme, colors: { ...DarkTheme.colors, background: palette.bg, card: palette.surface,
                text: palette.fg, border: palette.border } }}>
              <Stack.Navigator initialRouteName="Home" screenOptions={{
                headerShown: false,
                animation: reducedMotion ? 'none' : 'default',
                contentStyle: { backgroundColor: palette.bg },
              }}>
                <Stack.Screen name="Home" component={HomeScreen} />
                <Stack.Screen name="Search" component={SearchScreen} />
                <Stack.Screen name="Picker" component={PickerScreen} />
                <Stack.Screen name="PlatformDetails" component={PlatformDetailsScreen} />
                <Stack.Screen name="Departures" component={DeparturesScreen} />
                <Stack.Screen name="Manage" component={ManageScreen} />
                <Stack.Screen name="Settings" component={SettingsScreen} />
                {mockPlan && <Stack.Screen name="Plans" component={PlansScreen} />}
                {mockPlan && <Stack.Screen name="WidgetSetup" component={WidgetSetupScreen} />}
                {mockPlan && <Stack.Screen name="FirstSaveOffer" component={FirstSaveOfferScreen}
                  options={{ presentation: 'formSheet', sheetAllowedDetents: [0.94], gestureEnabled: false }} />}
                <Stack.Screen name="About" component={AboutScreen} />
                <Stack.Screen name="Appearance" component={AppearanceScreen} />
                <Stack.Screen name="CardDisplay" component={CardDisplayScreen} />
              </Stack.Navigator>
            </NavigationContainer>
        </SafeAreaView>
      </Runtime.Provider>
    </Theme.Provider>
  </SafeAreaProvider>;
}
