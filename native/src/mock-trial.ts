/** Defines the TestFlight monthly trial, its displayed dates and its optional iPhone reminder. */
export const mockMonthlyPrice = '£1.49 per month';
const day = 24 * 60 * 60 * 1_000;
const reminderId = 'nextbranch.mock-trial-reminder';

/** Returns the first simulated billing time for a seven-day trial. */
export const mockTrialEnd = (startedAt: number) => startedAt + 7 * day;

/** Formats the first billing date in the phone’s local time zone. */
export const mockBillingDate = (endsAt: number) => new Intl.DateTimeFormat('en-GB', {
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
}).format(endsAt);

/** Asks for permission on opt-in and schedules a local alert a day before billing. */
export async function scheduleMockTrialReminder(endsAt: number) {
  const notifications = await import('expo-notifications');
  const permission = await notifications.getPermissionsAsync();
  const allowed = permission.granted || (permission.canAskAgain &&
    (await notifications.requestPermissionsAsync()).granted);
  if (!allowed) return false;
  await notifications.scheduleNotificationAsync({
    identifier: reminderId,
    content: { title: 'NextBranch trial ends tomorrow',
      body: `Your simulated Pro trial ends on ${mockBillingDate(endsAt)}. No real charges apply.` },
    trigger: { type: notifications.SchedulableTriggerInputTypes.DATE, date: endsAt - day },
  });
  return true;
}

/** Removes the pending trial reminder when a tester switches to Free or restarts setup. */
export async function cancelMockTrialReminder() {
  const notifications = await import('expo-notifications');
  await notifications.cancelScheduledNotificationAsync(reminderId);
}
