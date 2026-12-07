import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Alert, Linking, PanResponder, Pressable, View } from 'react-native';
import { byId } from '../../src/lib/northern/stations';
import { selectionKey, type Selection } from './catalogue';
import { cancelMockTrialReminder, mockBillingDate, mockMonthlyPrice } from './mock-trial';
import type { Screen } from './navigation';
import { MockPurchase, PlanComparison } from './OnboardingOffer';
import { platformName } from './PlatformBoard';
import { savedCardLimit, type Mode, type Style } from './preferences';
import { Surface, usePreferences, useRuntime } from './screen-context';
import { Action, Icon, IconButton, Label, Result, ui, usePalette } from './theme';

const name = (selection: Selection, discovery?: ReturnType<typeof useRuntime>['discovery']) => discovery?.catalogue?.stationsByAnyId.get(selection.stationId)?.station_name ?? byId.get(selection.stationId)?.name ?? selection.stationId;
const identity = (selection: Selection, discovery?: ReturnType<typeof useRuntime>['discovery']) => name(selection, discovery) + ' · ' + platformName(selection);
const textInset = { marginHorizontal: 2, marginBottom: 14 };

async function removeTrialReminder() {
  try {
    await cancelMockTrialReminder();
  } catch {
    Alert.alert('Could not remove the trial reminder', 'If it appears, you can clear it from Notification Centre.');
  }
}

function ReorderHandle({ label, first, last, drag, move }: {
  label: string; first: boolean; last: boolean; drag: (dy: number, done: boolean, cancelled?: boolean) => void;
  move: (delta: number) => void;
}) {
  const callbacks = useRef({ drag, move });
  callbacks.current = { drag, move };
  const active = useRef(false);
  const travelled = useRef(false);
  useEffect(() => () => {
    if (active.current) {
      active.current = false;
      callbacks.current.drag(0, true, true);
    }
  }, []);
  const tap = () => {
    Alert.alert('Move ' + label, undefined, [
      ...(!first ? [{ text: 'Move up', onPress: () => callbacks.current.move(-1) }] : []),
      ...(!last ? [{ text: 'Move down', onPress: () => callbacks.current.move(1) }] : []),
      { text: 'Cancel', style: 'cancel' as const },
    ]);
  };
  const onTap = useRef(tap);
  onTap.current = tap;
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      active.current = true;
      travelled.current = false;
      callbacks.current.drag(0, false);
    },
    onPanResponderMove: (_event, gesture) => {
      if (!active.current) return;
      travelled.current ||= Math.max(Math.abs(gesture.dx), Math.abs(gesture.dy)) >= 6;
      callbacks.current.drag(gesture.dy, false);
    },
    onPanResponderRelease: (_event, gesture) => {
      if (!active.current) return;
      active.current = false;
      callbacks.current.drag(gesture.dy, true);
      if (!travelled.current && Math.max(Math.abs(gesture.dx), Math.abs(gesture.dy)) < 6) onTap.current();
    },
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderTerminate: () => {
      active.current = false;
      callbacks.current.drag(0, true, true);
    },
  })).current;
  return <View {...pan.panHandlers} style={ui.button} accessible accessibilityRole="button"
    accessibilityLabel={'Reorder ' + label} accessibilityHint="Drag or use Move up and Move down"
    accessibilityActions={[
      { name: 'activate' },
      ...(!first ? [{ name: 'moveUp', label: 'Move up' }] : []),
      ...(!last ? [{ name: 'moveDown', label: 'Move down' }] : []),
    ]}
    onAccessibilityAction={event => {
      const action = event.nativeEvent.actionName;
      if (action === 'moveUp') move(-1);
      else if (action === 'moveDown') move(1);
      else tap();
    }}>
    <Icon name="grip" tone="dim" />
  </View>;
}

/** Manages the saved order or confirms replacement of a specific slot. */
export function ManageScreen({ navigation, route }: Screen<'Manage'>) {
  const { preferences, discovery } = useRuntime();
  const { cards, removal, mockPlan, pausedCards = [] } = usePreferences();
  const hasVacancy = cards.length < savedCardLimit(mockPlan);
  const colors = usePalette();
  const undoing = route.params?.undo === true;
  const [undoIntent] = useState(() => undoing ? preferences.get().removal : null);
  const replacement = route.params?.replacement ?? (undoIntent === removal ? undoIntent?.card : undefined);
  useEffect(() => {
    if (undoIntent) return () => preferences.cancelUndo(undoIntent);
  }, [preferences, undoIntent]);
  const replacing = Boolean(route.params?.replacement || undoing);
  const [dragging, setDragging] = useState<{ from: string; to: string; dy: number }>();
  const positions = useRef(new Map<string, { y: number; height: number }>());
  const undo = () => {
    const result = preferences.undo();
    if (result === 'full') navigation.push('Manage', { undo: true });
    if (result === 'expired') AccessibilityInfo.announceForAccessibility('Undo has expired');
  };
  const confirm = (card: Selection) => {
    if (!replacement) return;
    Alert.alert('Replace this platform?', `Replace ${identity(card, discovery)} with ${identity(replacement, discovery)}?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Replace', style: 'destructive', onPress: () => {
        const key = selectionKey(card);
        const result = undoing ? Boolean(undoIntent && preferences.undo(key, undoIntent) === 'restored')
          : preferences.replace(key, replacement);
        if (result === 'saved-with-offer') {
          AccessibilityInfo.announceForAccessibility('Platform saved');
          const { routes } = navigation.getState();
          const home = routes.find(entry => entry.name === 'Home');
          const savedKey = selectionKey(replacement);
          const board = routes.find(entry => entry.name === 'Departures' && entry.params &&
            'selection' in entry.params && selectionKey(entry.params.selection) === savedKey);
          // Remove the replacement flow so every sheet exit returns to the saved board.
          navigation.reset({ index: 2, routes: [
            { name: 'Home', key: home?.key },
            { name: 'Departures', key: board?.key, params: { selection: replacement } },
            { name: 'FirstSaveOffer', params: { selection: replacement } },
          ] });
        } else if (result) navigation.popToTop();
        else Alert.alert('The saved platforms changed', 'Return to the platform board or manage your current selections.');
      } },
    ]);
  };
  const activate = (card: Selection) => {
    const key = selectionKey(card);
    const activateInSlot = (swapKey?: string) => {
      if (preferences.activatePaused(key, swapKey)) {
        AccessibilityInfo.announceForAccessibility(identity(card, discovery) + ' is active');
      } else {
        Alert.alert('The saved platforms changed', 'Choose an active slot again.');
      }
    };
    if (hasVacancy) activateInSlot();
    else Alert.alert('Swap with an active platform', identity(card, discovery), [
      ...cards.map(active => ({ text: identity(active, discovery), onPress: () => activateInSlot(selectionKey(active)) })),
      { text: 'Cancel', style: 'cancel' },
    ]);
  };
  const move = (key: string, delta: number) => {
    const current = preferences.get().cards;
    const index = current.findIndex(card => selectionKey(card) === key);
    const target = index >= 0 ? current[index + delta] : undefined;
    if (target) {
      preferences.move(key, selectionKey(target));
      AccessibilityInfo.announceForAccessibility(`Moved to position ${index + delta + 1}`);
    }
  };
  return <Surface title={replacing ? 'Replace a platform' : 'Manage platforms'} onBack={navigation.goBack}
    scrollEnabled={!dragging}>
    <Label tone="dim" style={textInset}>
      {replacement ? `Choose the saved platform to replace with ${identity(replacement, discovery)}.`
        : undoing ? 'Undo has expired.' : 'Drag the handle to reorder. Tap a card to customise its display.'}
    </Label>
    {!replacing && cards.length === 0 && <Label tone="dim" style={textInset}>No platforms saved yet.</Label>}
    <View>
      {(!replacing || replacement) && cards.map((card, index) => {
        const key = selectionKey(card);
        const detail = platformName(card);
        return <View key={key} onLayout={event => {
          const { y, height } = event.nativeEvent.layout;
          positions.current.set(key, { y, height });
        }} style={[ui.row, {
          gap: 6, marginBottom: 8, borderTopWidth: 2, borderRadius: 12,
          borderTopColor: dragging?.to === key && dragging.from !== key ? colors.selected : 'transparent',
          backgroundColor: colors.surface,
          transform: [{ translateY: dragging?.from === key ? dragging.dy : 0 }],
          zIndex: dragging?.from === key ? 1 : 0,
          ...(dragging?.from === key && { boxShadow: '0 4px 12px #00000033' }),
        }]}>
          {!replacing && <ReorderHandle label={identity(card, discovery)} first={index === 0} last={index === cards.length - 1}
            move={delta => move(key, delta)} drag={(dy, done, cancelled) => {
              if (cancelled) {
                setDragging(undefined);
                return;
              }
              const start = positions.current.get(key);
              if (!start) {
                setDragging(undefined);
                return;
              }
              const point = start.y + start.height / 2 + dy;
              let closest = key;
              let distance = Infinity;
              for (const item of cards) {
                const candidate = selectionKey(item);
                const frame = positions.current.get(candidate);
                if (!frame) continue;
                const offset = Math.abs(frame.y + frame.height / 2 - point);
                if (offset < distance) {
                  distance = offset;
                  closest = candidate;
                }
              }
              if (done) {
                setDragging(undefined);
                if (closest !== key) {
                  preferences.move(key, closest);
                  AccessibilityInfo.announceForAccessibility(`Moved to position ${cards.findIndex(item => selectionKey(item) === closest) + 1}`);
                }
              } else setDragging({ from: key, to: closest, dy });
            }} />}
          <View style={ui.flex}>
            <Result title={name(card, discovery)} detail={detail} onPress={() =>
              replacing ? confirm(card) : navigation.navigate('CardDisplay', { cardKey: key })} />
          </View>
          {!replacing && <IconButton icon="trash" label={'Remove ' + identity(card, discovery)} size={18} tone="danger"
            onPress={() => preferences.remove(key)} />}
        </View>;
      })}
    </View>
    {!replacing && pausedCards.length > 0 && <View style={{ marginTop: 12, marginBottom: 8 }}>
      <Label bold accessibilityRole="header" style={{ marginBottom: 8 }}>Paused platforms</Label>
      <Label tone="dim" style={{ marginBottom: 8 }}>Your paused cards and their display styles are saved.</Label>
      {pausedCards.map(card => <Result key={selectionKey(card)} title={name(card, discovery)}
        detail={platformName(card) + (hasVacancy ? ' · Move to an active slot' : ' · Swap with an active platform')}
        onPress={() => activate(card)} />)}
    </View>}
    <View style={ui.wrap}>
      {!replacing && removal && <Action onPress={undo}>Undo removal</Action>}
      <Action onPress={navigation.goBack} primary>{replacing ? 'Cancel' : 'Done'}</Action>
    </View>
  </Surface>;
}

/** Opens appearance and saved-card settings. */
export function SettingsScreen({ navigation }: Screen<'Settings'>) {
  const { preferences } = useRuntime();
  const { mockPlan } = usePreferences();
  return <Surface title="Settings" onBack={navigation.goBack}>
    <Label tone="dim" style={[textInset, { marginTop: 4 }]}>
      Choose how NextBranch looks and manage your saved platforms.
    </Label>
    <Result title="Appearance" detail="Card display styles" onPress={() => navigation.navigate('Appearance')} />
    <Result title="Manage cards" detail="Customise, reorder or remove platforms" onPress={() => navigation.navigate('Manage')} />
    {mockPlan && <Result title="Plans" detail="TestFlight Free and Pro" onPress={() => navigation.navigate('Plans')} />}
    {preferences.canResetOnboarding() && <Result title="Restart onboarding" detail="Clear test data and start over" onPress={() => {
      Alert.alert('Restart onboarding?', 'This clears your saved and paused platforms, recent stations, and display settings, and switches your test plan to Free.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Restart', style: 'destructive', onPress: async () => {
          const { mockTrialEndsAt } = preferences.get();
          if (await preferences.resetOnboarding()) {
            navigation.popToTop();
            if (mockTrialEndsAt !== undefined) await removeTrialReminder();
          }
        } },
      ]);
    }} />}
    <Result title="About and privacy" detail="Beta feedback, data use and coverage" onPress={() => navigation.navigate('About')} />
  </Surface>;
}

/** Switches the local TestFlight plan and optionally finishes a pending save. */
export function PlansScreen({ navigation, route }: Screen<'Plans'>) {
  const { preferences, discovery } = useRuntime();
  const { mockPlan, mockTrialEndsAt } = usePreferences();
  const pending = route.params?.pendingSave;
  const openWidgetSetup = () => navigation.navigate('WidgetSetup');
  const tryPro = () => {
    preferences.setMockPlan('pro');
    if (pending) {
      const result = preferences.save(pending);
      if (result === 'saved' || result === 'duplicate') {
        AccessibilityInfo.announceForAccessibility('Pro is active. Platform saved.');
        // Complete the pending save flow while keeping Home below optional setup.
        const home = navigation.getState().routes.find(entry => entry.name === 'Home');
        navigation.reset({ index: 1, routes: [{ name: 'Home', key: home?.key }, { name: 'WidgetSetup' }] });
        return;
      }
    }
    AccessibilityInfo.announceForAccessibility('Pro is active');
    openWidgetSetup();
  };
  return <Surface title="Plans" onBack={navigation.goBack}>
    <View style={{ gap: 12 }}>
      <Label bold>Current mock plan · {mockPlan === 'pro' ? 'Pro' : 'Free'}</Label>
      {mockTrialEndsAt !== undefined && <Label tone="dim">
        {Date.now() < mockTrialEndsAt
          ? `Simulated trial ends on ${mockBillingDate(mockTrialEndsAt)}. Then ${mockMonthlyPrice} in the simulation.`
          : `Simulated monthly Pro · ${mockMonthlyPrice}.`} No real charges.
      </Label>}
      {pending && <View style={{ gap: 8 }}>
        <Label bold accessibilityRole="header">{identity(pending, discovery)}</Label>
        <Label tone="dim">
          {mockPlan === 'free' ? 'Your Free slots are full. Replace a saved platform or try Pro to keep more active cards.'
            : 'Your Pro slots are full. Replace a saved platform to finish this save.'}
        </Label>
        <Action onPress={() => navigation.navigate('Manage', { replacement: pending })}>Replace a saved platform</Action>
      </View>}
      <PlanComparison />
      {mockPlan === 'pro' ? <>
        <Label tone="dim">Switching to Free may pause extra cards. They stay saved and can be reactivated.</Label>
        <Action onPress={async () => {
          preferences.setMockPlan('free');
          AccessibilityInfo.announceForAccessibility('Free is active');
          if (mockTrialEndsAt !== undefined) await removeTrialReminder();
        }}>{mockTrialEndsAt !== undefined ? 'Cancel and switch to Free' : 'Switch to Free'}</Action>
        <Action onPress={openWidgetSetup}>Widget setup</Action>
      </> : <MockPurchase onActivate={tryPro} />}
    </View>
  </Surface>;
}

/** Explains beta data handling, support and the reviewed coverage boundary. */
export function AboutScreen({ navigation }: Screen<'About'>) {
  const links = [
    ['Email calixtan@gmail.com', 'mailto:calixtan@gmail.com', 'Opens your email app',
      'Send an email to calixtan@gmail.com using your preferred email app or webmail.'],
    ['Read TfL data licence', 'https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service', 'Opens in your browser',
      'Try opening https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service in your browser.'],
  ] as const;
  const openLink = async (url: string, recovery: string) => {
    try {
      await Linking.openURL(url);
    } catch {
      Alert.alert('Could not open link', `${recovery} You can also send beta feedback from TestFlight.`);
    }
  };
  return <Surface title="About and privacy" onBack={navigation.goBack}>
    <Label bold accessibilityRole="header" style={{ marginHorizontal: 2, marginTop: 4, marginBottom: 8 }}>Privacy</Label>
    <Label tone="dim" style={textInset}>
      Saved platforms, recent stations and appearance preferences stay in local app storage. Station search uses the bundled catalogue.
    </Label>
    <Label tone="dim" style={textInset}>
      Live boards send station IDs to the configured NextBranch server, which requests TfL data. The server and network providers receive connection information such as your IP address. Server diagnostics record request timing and error categories. Connectivity checks may contact Google’s reachability service. Final host logging and retention review is pending.
    </Label>
    <Label bold accessibilityRole="header" style={{ marginHorizontal: 2, marginTop: 10, marginBottom: 8 }}>Beta feedback</Label>
    <Label tone="dim" style={textInset}>
      Open TestFlight, choose NextBranch, then tap Send Beta Feedback. You can include a screenshot. Leave out personal details, private journeys and credentials, and check screenshots before sharing.
    </Label>
    <Label bold accessibilityRole="header" style={{ marginHorizontal: 2, marginTop: 10, marginBottom: 8 }}>Coverage</Label>
    <Label tone="dim" style={textInset}>
      Live departures are available only for verified service and platform mappings. Wholly unverified platforms are browse-only. On shared platforms, verified lines can have departures while other lines remain unverified. National Rail live departures are unsupported. Check station displays when travelling.
    </Label>
    <Label bold accessibilityRole="header" style={{ marginHorizontal: 2, marginTop: 10, marginBottom: 8 }}>Data credits</Label>
    <Label tone="dim" style={textInset}>
      NextBranch is an unofficial app and is not endorsed by Transport for London.
    </Label>
    <Label style={textInset}>Powered by TfL Open Data</Label>
    <Label tone="dim" style={textInset}>Contains OS data © Crown copyright and database rights 2016</Label>
    <Label tone="dim" style={textInset}>Geomni UK Map data © and database rights [2019]</Label>
    {links.map(([label, url, hint, recovery]) => <Pressable key={url} accessibilityRole="link" accessibilityLabel={label}
      accessibilityHint={hint} onPress={() => openLink(url, recovery)}
      style={({ pressed }) => [ui.button, { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 10, opacity: pressed ? .55 : 1 }]}>
      <Label tone="selected" size={17}>{label}</Label>
    </Pressable>)}
  </Surface>;
}

const displayOptions = [
  ['amber', 'Amber', 'Classic dot-matrix departures'],
  ['modern', 'Modern', 'Clean, blue departure display'],
] as const satisfies readonly (readonly [Style, string, string])[];
const modes: readonly (readonly [Mode, string, string])[] = [
  ['custom', 'Custom for each card', 'Choose a style in Manage cards'],
  ...displayOptions.map(([value, title, detail]) => [value, title + ' for all', detail] as const),
];

/** Selects a global or per-card display mode. */
export function AppearanceScreen({ navigation }: Screen<'Appearance'>) {
  const { preferences } = useRuntime();
  const { mode } = usePreferences();
  return <Surface title="Appearance" onBack={navigation.goBack}>
    <Label tone="dim" size={15} accessibilityRole="header"
      style={{ marginHorizontal: 4, marginTop: 7, marginBottom: 8 }}>Card display</Label>
    <Label tone="dim" style={textInset}>Choose one style for every card, or customise each card individually.</Label>
    {modes.map(([value, title, detail]) => <Result key={value} title={title} detail={detail}
      selected={mode === value} onPress={() => preferences.setMode(value)} />)}
    {mode === 'custom' && <View style={{ marginTop: 7 }}>
      <Action onPress={() => navigation.navigate('Manage')}>Manage card styles</Action>
    </View>}
  </Surface>;
}

/** Edits the selected card’s persistent display override. */
export function CardDisplayScreen({ navigation, route }: Screen<'CardDisplay'>) {
  const { preferences, discovery } = useRuntime();
  const { cards } = usePreferences();
  const { cardKey } = route.params;
  const card = cards.find(item => selectionKey(item) === cardKey);
  return <Surface title="Card display" onBack={navigation.goBack}>
    {card ? <>
      <View style={[textInset, { marginTop: 4, gap: 4 }]}>
        <Label size={20} bold accessibilityRole="header">{name(card, discovery)}</Label>
        <Label size={15} tone="dim">{platformName(card)}</Label>
      </View>
      <Label tone="dim" style={{ marginBottom: 10 }}>
        Choose a display for this card. Selecting a style switches card display to Custom.
      </Label>
      {displayOptions.map(([value, title, detail]) => <Result key={value} title={title} detail={detail}
        selected={(card.style ?? 'amber') === value} onPress={() => preferences.setStyle(cardKey, value)} />)}
    </> : <Label tone="dim" style={{ marginBottom: 10 }}>This platform is no longer saved.</Label>}
    <View style={{ marginTop: 16 }}><Action primary onPress={navigation.goBack}>Done</Action></View>
  </Surface>;
}
