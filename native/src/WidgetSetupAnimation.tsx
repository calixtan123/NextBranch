/** Shows a local, silent illustration of adding Saved Platforms to the iPhone Home Screen. */
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { Animated, AppState, View } from 'react-native';
import { TextAction } from './screen-context';
import { Action, Icon, Label, ui, usePalette, type IconName } from './theme';

/** A null value means iOS has not supplied its current Reduce Motion preference. */
export const ReducedMotion = createContext<boolean | null>(null);
ReducedMotion.displayName = 'ReducedMotion';

const scenes = [
  { id: 'hold', caption: 'Touch and hold', duration: 1100 },
  { id: 'edit', caption: 'Tap Edit', duration: 850 },
  { id: 'gallery', caption: 'Open the widget gallery', duration: 850 },
  { id: 'search', caption: 'Search for NextBranch', duration: 1100 },
  { id: 'select', caption: 'Select Saved Platforms', duration: 1000 },
  { id: 'size', caption: 'Swipe to choose a size', duration: 1400 },
  { id: 'add', caption: 'Add the widget', duration: 1000 },
  { id: 'finished', caption: 'Home Screen preview', duration: 0 },
] as const;
type Scene = typeof scenes[number]['id'];

export type WidgetSetupNavigation = {
  isFocused: () => boolean;
  addListener: (event: 'focus' | 'blur', listener: () => void) => () => void;
};

const openingRequest = Symbol('play on open');
const finalScene = scenes[scenes.length - 1];

/** Uses one cancellable timer to play the scene sequence once per request. */
export function WidgetSetupAnimation({ navigation, testID }: { navigation: WidgetSetupNavigation; testID?: string }) {
  const reducedMotion = useContext(ReducedMotion);
  const [focused, setFocused] = useState(navigation.isFocused());
  const [appState, setAppState] = useState(AppState.currentState);
  const [request, setRequest] = useState<symbol | null>(openingRequest);
  const [frame, setFrame] = useState(0);
  const colors = usePalette();
  const canPlay = reducedMotion === false && focused && appState === 'active';

  useLayoutEffect(() => {
    const focus = navigation.addListener('focus', () => setFocused(true));
    const blur = navigation.addListener('blur', () => {
      setFocused(false);
      setRequest(null);
    });
    const syncAppState = (state: typeof AppState.currentState) => {
      setAppState(state);
      if (state === 'background' || state === 'inactive') setRequest(null);
    };
    const foreground = AppState.addEventListener('change', syncAppState);
    setFocused(navigation.isFocused());
    syncAppState(AppState.currentState);
    return () => {
      focus();
      blur();
      foreground.remove();
    };
  }, [navigation]);

  useLayoutEffect(() => {
    if (reducedMotion === true) setRequest(null);
    if (!canPlay || request === null) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    // Each scene schedules the next one and the final pose needs no timer.
    const show = (index: number) => {
      setFrame(index);
      const { duration } = scenes[index];
      if (duration) timer = setTimeout(() => show(index + 1), duration);
      else setRequest(null);
    };
    show(0);
    return () => clearTimeout(timer);
  }, [canPlay, reducedMotion, request]);

  const playing = canPlay && request !== null;
  const scene = playing ? scenes[frame] : finalScene;
  return <View testID={testID} style={{ gap: 4 }}>
    <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      pointerEvents="none" style={{
        minHeight: 151, gap: 10, padding: 12, borderRadius: 12,
        borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
      }}>
      <View style={[ui.row, { gap: 6 }]}>
        {scene.id === 'finished' && <Icon name="check" size={17} tone="success" />}
        <Label bold style={ui.flex}>{scene.caption}</Label>
      </View>
      <SceneIllustration key={scene.id} scene={scene.id} request={request} />
    </View>
    {canPlay && <View style={ui.wrap}>
      <Action onPress={() => setRequest(Symbol('replay'))}>Replay animation</Action>
      {playing && <TextAction label="Stop animation" onPress={() => setRequest(null)} />}
    </View>}
  </View>;
}

/** Draws each scene as a schematic with a consistent palette and target treatment. */
function SceneIllustration({ scene, request }: { scene: Scene; request: symbol | null }) {
  const colors = usePalette();
  const gesture = (kind: 'hold' | 'tap' | 'swipe' = 'tap') =>
    <GestureMarker request={request} kind={kind} />;

  switch (scene) {
    case 'hold':
      return <View style={{ gap: 8 }}>
        <HomeTiles />
        <View style={[ui.row, { gap: 8, paddingHorizontal: 8, minHeight: 35, borderWidth: 1,
          borderStyle: 'dashed', borderColor: colors.dim, borderRadius: 6 }]}>
          {gesture('hold')}
          <Label tone="dim" size={14} style={ui.flex}>Empty area</Label>
        </View>
      </View>;
    case 'edit':
      return <View style={{ gap: 8 }}>
        <ExampleRow label="Edit" marker={gesture()} />
        <HomeTiles editing />
      </View>;
    case 'gallery':
      return <View style={{ gap: 8 }}>
        <Label size={14} tone="dim">Edit menu</Label>
        <ExampleRow label="Add Widget" icon="plus" marker={gesture()} />
      </View>;
    case 'search':
    case 'select':
      return <View style={{ gap: 8 }}>
        <ExampleRow label="NextBranch" icon="search" marker={scene === 'search' ? gesture() : undefined} />
        {scene === 'select' && <ExampleRow label="Saved Platforms" marker={gesture()} />}
      </View>;
    case 'size':
      return <View style={{ gap: 8 }}>
        <Label size={14}>Saved Platforms</Label>
        <View style={[ui.wrap, { gap: 8 }]}>
          <ExampleRow label="Medium" />
          {gesture('swipe')}
          <ExampleRow label="Large" />
        </View>
      </View>;
    case 'add':
      return <View style={{ gap: 8 }}>
        <Label size={14}>Saved Platforms · Medium</Label>
        <ExampleRow label="Add Widget" icon="plus" marker={gesture()} />
      </View>;
    case 'finished':
      return <View style={{ gap: 8 }}>
        <View style={{ paddingHorizontal: 10, paddingVertical: 7, gap: 3, borderWidth: 1,
          borderColor: colors.border, backgroundColor: colors.bg, borderRadius: 8 }}>
          <Label bold size={14}>Saved Platforms</Label>
          <View style={[ui.row, { gap: 8 }]}>
            <Label tone="dim" size={13} style={ui.flex}>Morden</Label>
            <Label tone="dim" size={13}>3 min</Label>
          </View>
        </View>
        <HomeTiles />
      </View>;
  }
}

/** Draws a row of generic app tiles to locate the gesture on the Home Screen. */
function HomeTiles({ editing = false }: { editing?: boolean }) {
  const colors = usePalette();
  return <View style={[ui.row, { gap: 10 }]}>
    {[0, 1, 2, 3].map(index => <View key={index} style={{
      width: 26, height: 26, borderRadius: 6, borderWidth: 1, borderColor: colors.border,
      backgroundColor: colors.input,
      transform: [{ rotate: editing ? (index % 2 === 0 ? '-5deg' : '5deg') : '0deg' }],
    }} />)}
  </View>;
}

/** Draws an illustrative control or result without adding an interactive element. */
function ExampleRow({ label, icon, marker }: { label: string; icon?: IconName; marker?: ReactNode }) {
  const colors = usePalette();
  return <View style={[ui.row, {
    gap: 6, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 6,
    borderWidth: 1, borderColor: marker ? colors.selected : colors.border, backgroundColor: colors.bg,
  }]}>
    {icon && <Icon name={icon} size={16} tone="dim" />}
    <Label size={14} bold={Boolean(marker)} style={{ flexShrink: 1 }}>{label}</Label>
    {marker}
  </View>;
}

/** Animates a single ring to distinguish a held touch, tap or horizontal swipe. */
function GestureMarker({ kind, request }: { kind: 'hold' | 'tap' | 'swipe'; request: symbol | null }) {
  const colors = usePalette();
  const [progress] = useState(() => new Animated.Value(0));

  useLayoutEffect(() => {
    progress.setValue(0);
    const pulse = Animated.timing(progress, {
      toValue: 1, duration: kind === 'tap' ? 250 : 630, useNativeDriver: true, isInteraction: false,
    });
    pulse.start();
    return () => pulse.stop();
  }, [kind, progress, request]);

  return <View style={{ width: kind === 'swipe' ? 44 : 21, alignItems: 'center', justifyContent: 'center', height: 22 }}>
    <Animated.View style={{
      width: 16, height: 16, borderWidth: 2, borderRadius: 8, borderColor: colors.selected,
      alignItems: 'center', justifyContent: 'center',
      transform: [
        { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [.75, 1.13] }) },
        { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: kind === 'swipe' ? [12, -12] : [0, 0] }) },
      ],
    }}>
      <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: colors.selected }} />
    </Animated.View>
  </View>;
}
