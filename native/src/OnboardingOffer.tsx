/** Presents the native mock plan comparison, first-save offer and optional widget setup. */
import { useState } from 'react';
import { AccessibilityInfo, ScrollView, useWindowDimensions, View } from 'react-native';
import { byId } from '../../src/lib/northern/stations';
import { platformBoardData } from './board-model';
import { selectionKey } from './catalogue';
import type { Screen } from './navigation';
import { PlatformPreview, platformName } from './PlatformBoard';
import { effectiveStyle, savedCardLimit } from './preferences';
import { Surface, TextAction, useBoardTime, usePreferences, useRuntime } from './screen-context';
import { Action, Label, Result, ui, usePalette } from './theme';
import { WidgetSetupAnimation, type WidgetSetupNavigation } from './WidgetSetupAnimation';

const benefits = [
  ['In-app departures', 'Included', 'Included'],
  ['Active platform cards', `Up to ${savedCardLimit('free')}`, `Up to ${savedCardLimit('pro')}`],
  ['iPhone Home Screen widget', 'Available with Pro', 'Included'],
  ['Home screen inside the app', 'With ads', 'Ad-free'],
] as const;

const prices = [
  ['Annual', '£8.99 per year'],
  ['Monthly', '£1.49 per month'],
] as const;

/** Shows the same Free and Pro entitlements wherever mock plans are offered. */
export function PlanComparison() {
  const colors = usePalette();
  const { fontScale, width } = useWindowDimensions();
  const stacked = fontScale > 1.3 || width < 340;
  const benefitColumn = { flex: 1.4, minWidth: 0 };
  const valueColumn = { flex: 1, minWidth: 0 };
  return <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: 12 }}>
    <View style={[ui.row, { gap: 8, padding: 10 }]}>
      <Label bold accessibilityRole="header" style={benefitColumn}>Compare plans</Label>
      {!stacked && <>
        <Label bold style={valueColumn}>Free</Label>
        <Label bold tone="selected" style={valueColumn}>Pro</Label>
      </>}
    </View>
    {benefits.map(([benefit, free, pro]) => <View key={benefit} style={{
      flexDirection: stacked ? 'column' : 'row', gap: stacked ? 4 : 8, padding: 10,
      borderTopWidth: 1, borderTopColor: colors.border,
    }}>
      <Label size={14} bold style={stacked ? undefined : benefitColumn}>{benefit}</Label>
      <Label size={14} tone="dim" accessibilityLabel={`Free, ${free}`}
        style={stacked ? undefined : valueColumn}>{stacked ? `Free · ${free}` : free}</Label>
      <Label size={14} accessibilityLabel={`Pro, ${pro}`}
        style={stacked ? undefined : valueColumn}>{stacked ? `Pro · ${pro}` : pro}</Label>
    </View>)}
  </View>;
}

/** Lets testers choose a sample price before activating the single local Pro entitlement. */
export function MockPurchase({ onActivate, onContinueFree }: { onActivate: () => void; onContinueFree?: () => void }) {
  const [billing, setBilling] = useState<(typeof prices)[number][0]>('Annual');
  return <View>
    <Label tone="dim" size={13} style={{ marginBottom: 8 }}>TestFlight simulation. Nothing will be charged.</Label>
    {prices.map(([term, price]) => <Result key={term} title={term} detail={price}
      titleEmphasis selected={billing === term} onPress={() => setBilling(term)} />)}
    <View style={ui.wrap}>
      <Action primary onPress={onActivate}>Simulate Pro purchase</Action>
      {onContinueFree && <Action onPress={onContinueFree}>Continue free</Action>}
    </View>
  </View>;
}

/** Offers skippable, on-device instructions for adding the real Home Screen widget. */
export function WidgetSetup({ navigation, onDone }: { navigation: WidgetSetupNavigation; onDone: () => void }) {
  const [showSteps, setShowSteps] = useState(false);
  return <View style={{ gap: 12 }}>
    {showSteps ? <>
      <Label size={25} bold accessibilityRole="header">Add the Saved Platforms widget</Label>
      <WidgetSetupAnimation navigation={navigation} testID="widget-setup-lesson" />
      <Label>1. On your iPhone Home Screen, touch and hold an empty area until the apps jiggle.</Label>
      <Label>2. Tap Edit, then Add Widget. Search for NextBranch and select Saved Platforms.</Label>
      <Label>3. Swipe to the medium or large size, then tap Add Widget.</Label>
      <Action primary onPress={onDone}>Done</Action>
    </> : <>
      <Label tone="success" bold>Pro is active</Label>
      <Label size={25} bold accessibilityRole="header">See departures on your Home Screen</Label>
      <Label>Add the Saved Platforms widget to see the boards you saved in NextBranch.</Label>
      <Action primary onPress={() => setShowSteps(true)}>Set up the widget</Action>
      <Action onPress={onDone}>Later</Action>
    </>}
  </View>;
}

/** Opens optional widget setup as a stack screen with one consistent back destination. */
export function WidgetSetupScreen({ navigation }: Screen<'WidgetSetup'>) {
  return <Surface title="Widget setup" onBack={navigation.goBack}>
    <WidgetSetup navigation={navigation} onDone={navigation.goBack} />
  </Surface>;
}

/** Offers mock Pro once over the departure board the rider just saved. */
export function FirstSaveOfferScreen({ navigation, route }: Screen<'FirstSaveOffer'>) {
  const { preferences, stations, discovery } = useRuntime();
  const { cards, mockPlan, mode, warning } = usePreferences();
  const now = useBoardTime();
  const colors = usePalette();
  const { selection } = route.params;
  const station = discovery?.catalogue?.stationsByAnyId.get(selection.stationId);
  const saved = cards.find(card => selectionKey(card) === selectionKey(selection));
  const stationName = station?.station_name ?? byId.get(selection.stationId)?.name ?? selection.stationId;
  const { rows, status, caveats } = platformBoardData(
    selection, station, stations.get(selection.stationId), now, stations.isOnline(), stations.isRateLimited(), 3,
  );
  const previewRows = status.tone === 'success' ? rows.slice(0, 2).map(row => ({
    destination: row.identity, countdown: row.countdown,
  })) : [];
  const activate = () => {
    preferences.setMockPlan('pro');
    AccessibilityInfo.announceForAccessibility('Pro is active');
  };
  // The native form sheet sizes its scroll view to the full sheet. Keep the
  // header and actions inside it so the native frame cannot cover them.
  return <ScrollView style={{ flex: 1, backgroundColor: colors.bg }}
    contentInsetAdjustmentBehavior="automatic" stickyHeaderIndices={[0]}>
    <View style={{ backgroundColor: colors.surface, borderBottomColor: colors.border, borderBottomWidth: 1 }}>
      <View style={[ui.row, { minHeight: 52, paddingHorizontal: 15, gap: 4 }]}>
        <Label size={18} bold accessibilityRole="header" style={[ui.flex, { paddingVertical: 6 }]}>NextBranch Pro</Label>
        <TextAction label="Close" onPress={navigation.goBack} />
      </View>
    </View>
    <View style={[ui.body, { gap: 12, width: '100%', maxWidth: 600, alignSelf: 'center' }]}>
      {warning && <Label tone="warning">{warning}</Label>}
      {mockPlan === 'pro' ? <WidgetSetup navigation={navigation} onDone={navigation.goBack} /> : <>
        <Label tone="success" bold>Platform saved</Label>
        <Label size={25} bold accessibilityRole="header">Your next train on your Home Screen</Label>
        <PlatformPreview label="Widget preview" station={stationName} platform={platformName(selection)}
          style={effectiveStyle(mode, saved)} rows={previewRows}
          emptyMessage={status.tone === 'success' ? undefined : status.label} />
        {caveats.length > 0 && <Label tone="dim" size={13}>{caveats.join('\n')}</Label>}
        <PlanComparison />
        <MockPurchase onActivate={activate} onContinueFree={navigation.goBack} />
      </>}
    </View>
  </ScrollView>;
}
