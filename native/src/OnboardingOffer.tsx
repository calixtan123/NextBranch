/** Presents the native mock plan comparison, first-save offer and optional widget setup. */
import { useRef, useState } from 'react';
import { AccessibilityInfo, ScrollView, Switch, useWindowDimensions, View } from 'react-native';
import { cancelMockTrialReminder, mockBillingDate, mockMonthlyPrice, mockTrialEnd, scheduleMockTrialReminder } from './mock-trial';
import type { Screen } from './navigation';
import { savedCardLimit } from './preferences';
import { Surface, TextAction, usePreferences, useRuntime } from './screen-context';
import { Action, Icon, Label, Result, ui, usePalette } from './theme';
import { WidgetSetupAnimation } from './WidgetSetupAnimation';

const benefits = [
  ['In-app departures', 'Included', 'Included'],
  ['Active platform cards', `Up to ${savedCardLimit('free')}`, `Up to ${savedCardLimit('pro')}`],
  ['iPhone Home Screen widget', 'Available with Pro', 'Included'],
  ['Home screen inside the app', 'With ads', 'Ad-free'],
] as const;

const prices = [
  ['Annual', '£8.99 per year'],
  ['Monthly', mockMonthlyPrice],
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
export function MockPurchase({ onActivate }: { onActivate: () => void }) {
  const [billing, setBilling] = useState<(typeof prices)[number][0]>('Annual');
  return <View>
    <Label tone="dim" size={13} style={{ marginBottom: 8 }}>TestFlight simulation. Nothing will be charged.</Label>
    {prices.map(([term, price]) => <Result key={term} title={term} detail={price}
      titleEmphasis selected={billing === term} onPress={() => setBilling(term)} />)}
    <Action primary onPress={onActivate}>Simulate Pro purchase</Action>
  </View>;
}

/** Offers skippable, on-device instructions for adding the real Home Screen widget. */
export function WidgetSetup({ onDone }: { onDone: () => void }) {
  return <WidgetSetupAnimation onDone={onDone} testID="widget-setup-lesson" />;
}

/** Opens optional widget setup as a stack screen with one consistent back destination. */
export function WidgetSetupScreen({ navigation }: Screen<'WidgetSetup'>) {
  return <Surface guided title="Widget setup" onBack={navigation.goBack}>
    <WidgetSetup onDone={navigation.goBack} />
  </Surface>;
}

/** Explains the simulated monthly trial after the rider saves their first platform. */
export function FirstSaveOfferScreen({ navigation }: Screen<'FirstSaveOffer'>) {
  const { preferences } = useRuntime();
  const { mockPlan, warning } = usePreferences();
  const colors = usePalette();
  const [remind, setRemind] = useState(false);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState('');
  const busy = useRef(false);
  const [offeredDate, setOfferedDate] = useState(() => mockBillingDate(mockTrialEnd(Date.now())));
  const finish = () => { if (!busy.current) navigation.popToTop(); };
  const start = async () => {
    if (busy.current) return;
    const endsAt = mockTrialEnd(Date.now());
    const billingDate = mockBillingDate(endsAt);
    if (billingDate !== offeredDate) {
      setOfferedDate(billingDate);
      setMessage('The billing date has changed. Review it before starting.');
      return;
    }
    busy.current = true;
    setStarting(true);
    setMessage('');
    try {
      if (!preferences.startMockTrial(endsAt)) {
        setMessage('Could not start the simulated trial. Try again or continue with Free.');
        return;
      }
      if (remind) {
        try {
          const scheduled = await scheduleMockTrialReminder(endsAt);
          if (!scheduled) setMessage('Reminder off. You can allow notifications in iPhone Settings.');
          else if (preferences.get().mockTrialEndsAt !== endsAt) await cancelMockTrialReminder();
          else setMessage('Reminder set for one day before the trial ends.');
        } catch {
          setMessage('The trial is active. The reminder could not be scheduled.');
        }
      }
      AccessibilityInfo.announceForAccessibility('Your simulated Pro trial is active');
    } finally {
      busy.current = false;
      setStarting(false);
    }
  };
  return <ScrollView style={{ flex: 1, backgroundColor: colors.surface }}
    contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ flexGrow: 1 }} stickyHeaderIndices={[0]}>
    <View style={{ backgroundColor: colors.surface, borderBottomColor: colors.border, borderBottomWidth: 1 }}>
      <View style={[ui.row, { minHeight: 56, paddingHorizontal: 16, gap: 8 }]}>
        <Label size={18} bold accessibilityRole="header" style={[ui.flex, { paddingVertical: 8 }]}>NextBranch Pro</Label>
        {mockPlan !== 'pro' && <View style={{ maxWidth: '60%' }}>
          <TextAction label="Continue with Free" disabled={starting} onPress={finish} />
        </View>}
      </View>
    </View>
    <View style={[ui.body, { gap: 16, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 16, width: '100%', maxWidth: 600, alignSelf: 'center' }]}>
      {warning && <Label tone="warning">{warning}</Label>}
      {mockPlan === 'pro' ? <>
        <Label tone="success" bold>Simulated trial active</Label>
        {message !== '' && <Label accessibilityRole="alert">{message}</Label>}
        <WidgetSetup onDone={finish} />
      </> : <>
        <Label tone="success" bold>Platform saved</Label>
        <Label size={32} bold accessibilityRole="header" style={{ fontWeight: '800', letterSpacing: -1 }}>Try all of Pro free for 7 days.</Label>
        <View style={{ gap: 8 }}>
          {[
            'See departures on your Home Screen.',
            'Keep up to seven platforms handy.',
            'Browse without ads.',
          ].map(benefit =>
            <View key={benefit} style={[ui.row, { gap: 8 }]}>
              <Icon name="check" tone="selected" size={16} />
              <Label style={ui.flex}>{benefit}</Label>
            </View>)}
        </View>
        <View style={{ padding: 16, gap: 16, borderWidth: 1, borderColor: colors.border, borderRadius: 12, backgroundColor: colors.bg }}>
          <View style={{ gap: 8 }}>
            <Label bold>Today · Start 7 days free</Label>
          </View>
          <View style={{ gap: 8 }}>
            <Label bold>{offeredDate}</Label>
            <Label size={14} tone="dim">{`First payment: ${mockMonthlyPrice}. Renews monthly until cancelled.`}</Label>
          </View>
        </View>
        <View style={[ui.row, { minHeight: 48, gap: 8 }]}>
          <Label style={ui.flex}>Remind me one day before</Label>
          <Switch accessibilityLabel="Remind me one day before" accessibilityRole="switch"
            value={remind} onValueChange={setRemind} disabled={starting} />
        </View>
        <Label size={13} tone="dim">TestFlight simulation. No real charges. To cancel, switch to Free in Settings → Plans.</Label>
        {message !== '' && <Label tone="warning" accessibilityRole="alert">{message}</Label>}
        <Action primary fullWidth disabled={starting} onPress={start}>Start my free Pro trial</Action>
      </>}
    </View>
  </ScrollView>;
}
