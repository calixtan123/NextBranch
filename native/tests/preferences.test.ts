import { expect, it, vi } from 'vitest';
import { createCatalogue } from '../src/catalogue';
import { createPreferences, selectionKey, type Selection } from '../src/preferences';

const camden = '940GZZLUCTN';
const colindale = '940GZZLUCND';
const selection = (stationId: string, platform: string): Selection =>
  ({ stationId, platform, direction: 'Southbound' });
const a = selection(camden, 'A');
const b = selection(camden, 'B');
const c = selection(colindale, 'A');
const d = selection(colindale, 'B');
const catalogue = createCatalogue({ version: 1, platforms: [a, b, c, d] });
const keys = (cards: readonly Selection[]) => cards.map(selectionKey);
const makeStorage = () => ({ getItem: vi.fn<() => Promise<string | null>>().mockResolvedValue(null), setItem: vi.fn().mockResolvedValue(undefined) });

it('atomically rejects duplicate and unreviewed saves and replaces only the confirmed slot', async () => {
  const owner = createPreferences(makeStorage(), catalogue, () => 0);
  await owner.load();
  expect(owner.get().cards).toEqual([]);
  expect(owner.save(a)).toBe('saved');
  expect(owner.save(a)).toBe('duplicate');
  expect(owner.save(b)).toBe('saved');
  expect(owner.save(c)).toBe('saved');
  expect(owner.save(d)).toBe('full');
  expect(owner.save(selection(camden, '99'))).toBe('invalid');
  expect(owner.replace(selectionKey(b), d)).toBe('saved');
  expect(owner.replace(selectionKey(b), b)).toBe(false);
  expect(keys(owner.get().cards)).toEqual(keys([a, d, c]));
});

it('Undo keeps intervening edits, requires explicit replacement when full and expires at five seconds', async () => {
  let now = 100;
  const owner = createPreferences(makeStorage(), catalogue, () => now);
  await owner.load();
  [a, b, c].forEach(owner.save);
  owner.remove(selectionKey(b));
  owner.move(selectionKey(c), selectionKey(a));
  owner.setStyle(selectionKey(a), 'modern');
  owner.save(d);
  expect(owner.undo()).toBe('full');
  expect(keys(owner.get().cards)).toEqual(keys([c, a, d]));
  expect(owner.undo(selectionKey(d))).toBe('restored');
  expect(keys(owner.get().cards)).toEqual(keys([c, a, b]));
  expect(owner.get().cards[1].style).toBe('modern');
  owner.remove(selectionKey(b));
  now += 5000;
  expect(owner.undo()).toBe('expired');
  expect(keys(owner.get().cards)).toEqual(keys([c, a]));
});

it('restores salvageable records and distinct recents with saved overrides across global changes', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue(JSON.stringify({ version: 1, cards: [a, a, { ...b, style: 'modern' }, { stationId: 'missing' }, c, d], mode: 'amber', recent: [camden, camden, 'missing', colindale] }));
  const owner = createPreferences(storage, catalogue, () => 0);
  await owner.load();
  expect(keys(owner.get().cards)).toEqual(keys([a, b, c]));
  expect(owner.get().recent).toEqual([camden, colindale]);
  owner.selectStation(colindale);
  owner.setMode('modern');
  owner.setMode('custom');
  await owner.flush();
  const restored = createPreferences({ ...storage, getItem: async () => storage.setItem.mock.lastCall![1] }, catalogue, () => 0);
  await restored.load();
  expect(restored.get()).toMatchObject({ mode: 'custom', recent: [colindale, camden] });
  expect(restored.get().cards[1].style).toBe('modern');
});

it('preserves unknown versions or unread preferences and continues in memory', async () => {
  for (const getItem of [async () => '{"version":2}', async () => { throw Error('denied'); }]) {
    const storage = { ...makeStorage(), getItem };
    const owner = createPreferences(storage, catalogue, () => 0);
    await owner.load();
    expect(owner.get().warning).toBeTruthy();
    expect(owner.save(a)).toBe('saved');
    await owner.flush();
    expect(storage.setItem).not.toHaveBeenCalled();
  }
});

it('serializes writes and surfaces failure until a later write succeeds', async () => {
  const storage = makeStorage();
  let reject!: (error: Error) => void;
  storage.setItem.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const owner = createPreferences(storage, catalogue, () => 0);
  await owner.load();
  owner.save(a);
  await Promise.resolve();
  owner.save(b);
  expect(storage.setItem).toHaveBeenCalledTimes(1);
  reject(Error('write failed'));
  await owner.flush();
  expect(JSON.parse(storage.setItem.mock.lastCall![1]).cards).toHaveLength(2);
  expect(owner.get().warning).toBeNull();
  storage.setItem.mockRejectedValueOnce(Error('denied'));
  owner.remove(selectionKey(a));
  await owner.flush();
  expect(owner.get().warning).toBeTruthy();
  expect(keys(owner.get().cards)).toEqual(keys([b]));
});

it('keeps an initiated Undo available while the user chooses a replacement, without evicting a new selection', async () => {
  let now = 100;
  const owner = createPreferences(makeStorage(), catalogue, () => now);
  await owner.load();
  [a, b, c].forEach(owner.save);
  owner.remove(selectionKey(b));
  owner.save(d);
  expect(owner.undo()).toBe('full');
  const intent = owner.get().removal!;
  now += 6000;
  owner.expireUndo();
  expect(owner.get().removal).toBe(intent);
  expect(owner.undo(selectionKey(d), intent)).toBe('restored');
  expect(keys(owner.get().cards)).toEqual(keys([a, c, b]));
  expect(owner.undo(selectionKey(c), intent)).toBe('expired');
});

it('defaults legacy and invalid interface themes to system while preserving existing preferences', async () => {
  for (const interfaceTheme of [undefined, null, 'system', 'invalid', 1]) {
    const storage = makeStorage();
    storage.getItem.mockResolvedValue(JSON.stringify({ version: 1, cards: [{ ...b, style: 'modern' }, a], mode: 'custom', recent: [colindale, camden], interfaceTheme }));
    const owner = createPreferences(storage, catalogue);
    await owner.load();
    expect(owner.get().interfaceTheme).toBeUndefined();
    expect(owner.get()).toMatchObject({ mode: 'custom', recent: [colindale, camden] });
    expect(keys(owner.get().cards)).toEqual(keys([b, a]));
    expect(owner.get().cards[0].style).toBe('modern');
  }
});

it('ignores interface choices before loading and serializes rapid choices with later card writes', async () => {
  const storage = makeStorage();
  const owner = createPreferences(storage, catalogue);
  owner.setInterfaceTheme('dark');
  expect(owner.get().interfaceTheme).toBeUndefined();
  expect(storage.setItem).not.toHaveBeenCalled();
  await owner.load();
  for (const choice of ['dark', 'light', 'dark', 'light'] as const) owner.setInterfaceTheme(choice);
  owner.save(a);
  owner.setStyle(selectionKey(a), 'modern');
  owner.selectStation(camden);
  await owner.flush();
  expect(storage.setItem.mock.calls.slice(0, 4).map(call => JSON.parse(call[1]).interfaceTheme)).toEqual(['dark', 'light', 'dark', 'light']);
  const restored = createPreferences({ ...storage, getItem: async () => storage.setItem.mock.lastCall![1] }, catalogue);
  await restored.load();
  expect(restored.get()).toMatchObject({ interfaceTheme: 'light', mode: 'custom', recent: [camden] });
  expect(restored.get().cards).toEqual([{ ...a, style: 'modern' }]);
  owner.setInterfaceTheme('dark');
  await owner.flush();
  const dark = createPreferences({ ...storage, getItem: async () => storage.setItem.mock.lastCall![1] }, catalogue);
  await dark.load();
  expect(dark.get().interfaceTheme).toBe('dark');
});

it('applies session interface choices and preserves warnings when preference storage fails', async () => {
  const storage = makeStorage();
  storage.setItem.mockRejectedValue(Error('denied'));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  owner.setInterfaceTheme('light');
  expect(owner.get().interfaceTheme).toBe('light');
  await owner.flush();
  expect(owner.get().warning).toContain('session');
  const unread = createPreferences({ ...storage, getItem: async () => { throw Error('denied'); } }, catalogue);
  await unread.load();
  unread.setInterfaceTheme('dark');
  expect(unread.get()).toMatchObject({ interfaceTheme: 'dark', warning: expect.stringContaining('session') });
});


it.each(['{broken', 'null', '[]', '42', '"text"', '{"version":1}', '{"version":0}', '{"version":"2"}', '{"version":1.5}', '{"version":-1}', '{"cards":[]}'])(
  'resets corrupt preferences %s and persists subsequent saves across relaunch', async raw => {
    const storage = makeStorage();
    storage.getItem.mockResolvedValue(raw);
    const owner = createPreferences(storage, catalogue);
    await owner.load();
    expect(owner.get()).toMatchObject({ ready: true, cards: [], mode: 'amber', recent: [], warning: expect.stringContaining('reset') });
    await owner.flush();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.setItem.mock.lastCall![1])).toEqual({ version: 1, cards: [], mode: 'amber', recent: [],
      welcomeDismissed: true, firstSaveCompleted: true });
    expect(owner.get().warning).toContain('reset');
    expect(owner.save(a)).toBe('saved');
    owner.setMode('modern');
    await owner.flush();
    expect(owner.get().warning).toBeNull();
    const restored = createPreferences({ ...storage, getItem: async () => storage.setItem.mock.lastCall![1] }, catalogue);
    await restored.load();
    expect(restored.get()).toMatchObject({ cards: [a], mode: 'modern', warning: null });
  },
);

it('salvages valid current-version fields and records while repairing corrupt fields', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue(JSON.stringify({ version: 1, cards: [null, 2, {}, { ...a, style: 'broken' }, { ...b, style: 'modern' }], mode: 'broken', recent: [camden, null, 'missing', colindale], interfaceTheme: 'dark' }));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  await owner.flush();
  expect(owner.get()).toMatchObject({ cards: [a, { ...b, style: 'modern' }], mode: 'amber', recent: [camden, colindale], interfaceTheme: 'dark', warning: expect.stringContaining('reset') });
  expect(JSON.parse(storage.setItem.mock.lastCall![1])).toEqual({ version: 1, cards: [a, { ...b, style: 'modern' }], mode: 'amber',
    recent: [camden, colindale], interfaceTheme: 'dark', welcomeDismissed: true, firstSaveCompleted: true });
});

it.each([{ cards: {}, mode: 'custom', recent: [] }, { cards: [a], mode: 'modern', recent: {} }])(
  'repairs invalid collection fields while keeping other valid preferences', async fields => {
    const storage = makeStorage();
    storage.getItem.mockResolvedValue(JSON.stringify({ version: 1, ...fields }));
    const owner = createPreferences(storage, catalogue);
    await owner.load();
    await owner.flush();
    expect(owner.get().warning).toContain('reset');
    expect(owner.get().mode).toBe(fields.mode);
    expect(owner.get().cards).toEqual(Array.isArray(fields.cards) ? fields.cards : []);
    expect(owner.get().recent).toEqual([]);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  },
);

it('preserves future-version bytes before applying current-schema validation', async () => {
  const raw = '  {"version": 7, "cards": "future representation", "mode": null}  ';
  const storage = makeStorage();
  storage.getItem.mockResolvedValue(raw);
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  expect(owner.get().warning).toContain('newer');
  expect(owner.get().warning).toContain('session');
  owner.save(a);
  owner.setMode('modern');
  await owner.flush();
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(await storage.getItem()).toBe(raw);
});

it('protects unread bytes and reports a read warning without scheduling a reset', async () => {
  const storage = makeStorage();
  storage.getItem.mockRejectedValue(new Error('denied'));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  owner.save(a);
  await owner.flush();
  expect(owner.get().warning).toContain('Could not read');
  expect(storage.setItem).not.toHaveBeenCalled();
});

it('reports a rejected reset accurately and retries through a later save that survives relaunch', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue('{broken');
  storage.setItem.mockRejectedValueOnce(new Error('denied'));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  await owner.flush();
  expect(owner.get().warning).toContain('Could not save');
  expect(owner.get().warning).toContain('session');
  owner.save(a);
  await owner.flush();
  expect(storage.setItem).toHaveBeenCalledTimes(2);
  expect(owner.get().warning).toBeNull();
  const restored = createPreferences({ ...storage, getItem: async () => storage.setItem.mock.lastCall![1] }, catalogue);
  await restored.load();
  expect(restored.get()).toMatchObject({ cards: [a], warning: null });
});

it('queues a delayed recovery snapshot before rapid saves and keeps each snapshot immutable', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue('{broken');
  let finishReset!: () => void;
  storage.setItem.mockImplementationOnce(() => new Promise<void>(resolve => { finishReset = resolve; }));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  owner.save(a);
  owner.setMode('modern');
  owner.save(b);
  expect(storage.setItem).toHaveBeenCalledTimes(1);
  finishReset();
  await owner.flush();
  expect(storage.setItem.mock.calls.map(call => JSON.parse(call[1]))).toEqual([
    { version: 1, cards: [], mode: 'amber', recent: [], welcomeDismissed: true, firstSaveCompleted: true },
    { version: 1, cards: [a], mode: 'amber', recent: [], welcomeDismissed: true, firstSaveCompleted: true },
    { version: 1, cards: [a], mode: 'modern', recent: [], welcomeDismissed: true, firstSaveCompleted: true },
    { version: 1, cards: [a, b], mode: 'modern', recent: [], welcomeDismissed: true, firstSaveCompleted: true },
  ]);
  expect(owner.get().warning).toBeNull();
});

it('loads valid legacy optional fields without a reset write or warning', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue(JSON.stringify({ version: 1, cards: [a], mode: 'amber', recent: [] }));
  const owner = createPreferences(storage, catalogue);
  await owner.load();
  await owner.flush();
  expect(owner.get()).toMatchObject({ cards: [a], warning: null });
  expect(storage.setItem).not.toHaveBeenCalled();
});

it('queues recovery before ready subscribers can save a new preference', async () => {
  const storage = makeStorage();
  storage.getItem.mockResolvedValue('{broken');
  const owner = createPreferences(storage, catalogue);
  let saved = false;
  owner.subscribe(() => {
    if (owner.get().ready && !saved) {
      saved = true;
      owner.save(a);
    }
  });
  await owner.load();
  await owner.flush();
  expect(storage.setItem.mock.calls.map(call => JSON.parse(call[1]).cards)).toEqual([[], [a]]);
  expect(owner.get().warning).toBeNull();
});

const legacyKey = 'nextbranch.preferences';
const mockKey = legacyKey + '.testflight-plans';
const mockCatalogueCards = [a, b, c, d, ...['C', 'D', 'E', 'F'].map(platform => selection(colindale, platform))];
const mockCatalogue = createCatalogue({ version: 1, platforms: mockCatalogueCards });
const mockOwner = (storage: Parameters<typeof createPreferences>[0]) =>
  createPreferences(storage, mockCatalogue, () => 0, undefined, undefined, undefined, undefined, { mockPlans: true });
const localStorage = (values: Record<string, string> = {}) => ({
  getItem: vi.fn(async (key: string) => values[key] ?? null),
  setItem: vi.fn(async (key: string, value: string) => { values[key] = value; }),
});

it('copies legacy preferences into the isolated Free namespace, preserving the third card and its style', async () => {
  const legacy = JSON.stringify({ version: 1, cards: [a, b, { ...c, style: 'modern' }], mode: 'custom',
    recent: [camden], interfaceTheme: 'dark' });
  const storage = localStorage({ [legacyKey]: legacy });
  const owner = mockOwner(storage);
  await owner.load();
  await owner.flush();
  expect(owner.get()).toMatchObject({
    mockPlan: 'free', cards: [{ platform: 'A' }, { platform: 'B' }],
    pausedCards: [{ ...c, style: 'modern' }], mode: 'custom', recent: [camden], interfaceTheme: 'dark',
  });
  expect(await storage.getItem(legacyKey)).toBe(legacy);
  expect(storage.setItem.mock.calls.map(([key]) => key)).toEqual([mockKey]);
  expect(JSON.parse((await storage.getItem(mockKey))!)).toEqual({
    ...JSON.parse(legacy), cards: [a, b], mockPlan: 'free', pausedCards: [{ ...c, style: 'modern' }],
    welcomeDismissed: true, firstSaveCompleted: true,
  });

  const standard = createPreferences(storage, mockCatalogue);
  await standard.load();
  standard.setMockPlan('pro');
  expect(standard.get().mockPlan).toBeUndefined();
  expect(keys(standard.get().cards)).toEqual(keys([a, b, c]));
  expect(standard.save(d)).toBe('full');
});

it('persists downgrade, slot swaps, paused order and styles across relaunch and upgrade', async () => {
  const storage = localStorage();
  const [first, second, ...overflow] = mockCatalogueCards.slice(0, 7);
  const owner = mockOwner(storage);
  await owner.load();
  owner.setMockPlan('pro');
  for (const card of mockCatalogueCards.slice(0, 7)) expect(owner.save(card)).toBe('saved');
  expect(owner.save(mockCatalogueCards[7])).toBe('full');
  owner.setStyle(selectionKey(first), 'modern');
  owner.setStyle(selectionKey(overflow[1]), 'modern');
  owner.setMockPlan('free');
  await owner.flush();

  const free = mockOwner(storage);
  await free.load();
  expect(free.get().mockPlan).toBe('free');
  expect(keys(free.get().cards)).toEqual(keys([first, second]));
  expect(keys(free.get().pausedCards)).toEqual(keys(overflow));
  expect(free.activatePaused(selectionKey(overflow[1]))).toBe(false);
  expect(free.activatePaused(selectionKey(overflow[1]), selectionKey(first))).toBe(true);
  expect(free.get().cards[0].style).toBe('modern');
  expect(free.get().pausedCards[1].style).toBe('modern');

  free.remove(selectionKey(second));
  await free.flush();
  const vacancy = mockOwner(storage);
  await vacancy.load();
  expect(keys(vacancy.get().cards)).toEqual(keys([overflow[1]]));
  expect(vacancy.activatePaused(selectionKey(overflow[0]))).toBe(true);
  expect(keys(vacancy.get().cards)).toEqual(keys([overflow[1], overflow[0]]));
  vacancy.setMockPlan('pro');
  await vacancy.flush();

  const pro = mockOwner(storage);
  await pro.load();
  expect(pro.get().mockPlan).toBe('pro');
  expect(pro.get().pausedCards).toEqual([]);
  expect(keys(pro.get().cards)).toEqual(keys([overflow[1], overflow[0], first, ...overflow.slice(2)]));
  expect(pro.get().cards.map(card => card.style).slice(0, 3)).toEqual(['modern', undefined, 'modern']);
  expect(storage.setItem.mock.calls.every(([key]) => key === mockKey)).toBe(true);
});

it('enforces active replacement and undo limits while leaving the paused collection alone', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  owner.setMockPlan('pro');
  for (const card of [a, b, c, d]) owner.save(card);
  owner.setStyle(selectionKey(b), 'modern');
  owner.setMockPlan('free');
  expect(owner.save(c)).toBe('duplicate');
  expect(owner.save(mockCatalogueCards[4])).toBe('full');
  expect(owner.replace(selectionKey(c), mockCatalogueCards[4])).toBe(false);
  expect(owner.replace(selectionKey(a), c)).toBe(false);
  expect(owner.replace(selectionKey(a), mockCatalogueCards[4])).toBe('saved');
  owner.remove(selectionKey(b));
  expect(owner.save(mockCatalogueCards[5])).toBe('saved');
  expect(owner.undo()).toBe('full');
  expect(owner.undo(selectionKey(c))).toBe('invalid');
  expect(owner.undo(selectionKey(mockCatalogueCards[5]))).toBe('restored');
  expect(keys(owner.get().cards)).toEqual(keys([mockCatalogueCards[4], b]));
  expect(owner.get().cards[1].style).toBe('modern');
  expect(keys(owner.get().pausedCards)).toEqual(keys([c, d]));
});

it('loads an older skipped welcome without treating setup as complete', async () => {
  const storage = localStorage({ [mockKey]: JSON.stringify({ version: 1, mockPlan: 'free', cards: [],
    pausedCards: [], mode: 'amber', recent: [], welcomeDismissed: true, firstSaveCompleted: false }) });
  const owner = mockOwner(storage);
  await owner.load();

  expect(owner.get()).toMatchObject({ ready: true, firstSaveCompleted: false, cards: [] });
  expect(owner.save(a)).toBe('saved-with-offer');
  await owner.flush();
  expect(JSON.parse((await storage.getItem(mockKey))!)).toMatchObject({ firstSaveCompleted: true, cards: [a] });
});

it('persists the mock trial with the Pro entitlement and clears it when switching to Free', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  const endsAt = Date.now() + 7 * 24 * 60 * 60 * 1_000;

  expect(owner.startMockTrial(endsAt)).toBe(false);
  owner.save(a);
  expect(owner.startMockTrial(Number.NaN)).toBe(false);
  expect(owner.startMockTrial(endsAt)).toBe(true);
  expect(owner.startMockTrial(endsAt + 1_000)).toBe(false);
  await owner.flush();

  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get()).toMatchObject({ mockPlan: 'pro', mockTrialEndsAt: endsAt, cards: [a] });
  resumed.setMockPlan('free');
  expect(resumed.get()).toMatchObject({ mockPlan: 'free', mockTrialEndsAt: undefined, cards: [a] });
  await resumed.flush();
  const cancelled = mockOwner(storage);
  await cancelled.load();
  expect(cancelled.get().mockTrialEndsAt).toBeUndefined();
});

it('consumes the offer once despite a stale double save, plan switches and removal of all cards', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();

  expect(owner.save(selection(camden, '99'))).toBe('invalid');
  expect(owner.get().firstSaveCompleted).toBe(false);
  expect(owner.save(a)).toBe('saved-with-offer');
  expect(owner.save(a)).toBe('duplicate');
  expect(owner.save(b)).toBe('saved');
  expect(owner.save(c)).toBe('full');
  owner.setMockPlan('pro');
  owner.setMockPlan('free');
  owner.remove(selectionKey(a));
  owner.remove(selectionKey(b));
  await owner.flush();

  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true, cards: [] });
  expect(resumed.save(c)).toBe('saved');
});

it('clears active and paused cards and replays the first-save offer after relaunch', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  owner.setMockPlan('pro');
  for (const card of [a, b, c]) owner.save(card);
  owner.setStyle(selectionKey(c), 'modern');
  owner.setMockPlan('free');

  expect(await owner.resetOnboarding()).toBe(true);
  const resumed = mockOwner(storage);
  await resumed.load();

  expect(resumed.get()).toMatchObject({ mockPlan: 'free', cards: [], pausedCards: [],
    welcomeDismissed: false, firstSaveCompleted: false });
  expect(resumed.save(selection(camden, '99'))).toBe('invalid');
  expect(resumed.save(c)).toBe('saved-with-offer');
  expect(resumed.save(c)).toBe('duplicate');
  expect(resumed.save(d)).toBe('saved');
});

it('reserves the rearmed Free offer for older reset snapshots with cards still at capacity', async () => {
  const storage = localStorage({ [mockKey]: JSON.stringify({ version: 1, mockPlan: 'free', cards: [a, b],
    pausedCards: [c], mode: 'amber', recent: [], welcomeDismissed: false, firstSaveCompleted: false }) });
  const owner = mockOwner(storage);
  await owner.load();
  owner.remove(selectionKey(a));
  expect(owner.undo()).toBe('restored');
  expect(owner.activatePaused(selectionKey(c), selectionKey(a))).toBe(true);

  expect(owner.replace(selectionKey(a), d)).toBe(false);
  expect(owner.replace(selectionKey(c), selection(camden, '99'))).toBe(false);
  expect(owner.replace(selectionKey(c), a)).toBe(false);
  expect(owner.save(d)).toBe('full');
  expect(owner.get()).toMatchObject({ cards: [c, b], pausedCards: [a], firstSaveCompleted: false });

  expect(owner.replace(selectionKey(c), d)).toBe('saved-with-offer');
  await owner.flush();
  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get()).toMatchObject({ cards: [d, b], pausedCards: [a], firstSaveCompleted: true });
  expect(resumed.replace(selectionKey(d), c)).toBe('saved');
});

it('restores first-launch plan and appearance and clears recents and Undo', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  const firstLaunch = owner.get();
  owner.setMockPlan('pro');
  owner.save(a);
  owner.save(b);
  owner.setStyle(selectionKey(a), 'modern');
  owner.setInterfaceTheme('dark');
  owner.selectStation(camden);
  owner.remove(selectionKey(b));

  expect(await owner.resetOnboarding()).toBe(true);

  expect(owner.get()).toEqual(firstLaunch);
  expect(owner.undo()).toBe('expired');
  await owner.flush();
  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get()).toMatchObject(firstLaunch);
  expect(resumed.get().interfaceTheme).toBeUndefined();
  expect(resumed.save(c)).toBe('saved-with-offer');
});

it('allows onboarding reset only after loading an isolated mock-plan session', async () => {
  const storage = localStorage();
  const standard = createPreferences(storage, mockCatalogue);
  await standard.load();
  standard.save(a);
  await standard.flush();
  const legacy = await storage.getItem(legacyKey);
  storage.setItem.mockClear();

  expect(await standard.resetOnboarding()).toBe(false);
  await standard.flush();

  expect(standard.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true });
  expect(await storage.getItem(legacyKey)).toBe(legacy);
  const mock = mockOwner(storage);
  expect(await mock.resetOnboarding()).toBe(false);
  await mock.flush();
  expect(storage.setItem).not.toHaveBeenCalled();
});

it('keeps the current session and allows retry when writing an onboarding reset fails', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  owner.save(a);
  await owner.flush();
  storage.setItem.mockRejectedValueOnce(new Error('denied'));

  expect(await owner.resetOnboarding()).toBe(false);

  expect(owner.get()).toMatchObject({ cards: [a], welcomeDismissed: true, firstSaveCompleted: true,
    warning: expect.stringContaining('Could not restart onboarding') });
  expect(JSON.parse((await storage.getItem(mockKey))!)).toMatchObject({ cards: [a], firstSaveCompleted: true });
  expect(await owner.resetOnboarding()).toBe(true);
  expect(owner.get().warning).toBeNull();
  expect(JSON.parse((await storage.getItem(mockKey))!)).toMatchObject({ welcomeDismissed: false, firstSaveCompleted: false });
});

it('discards queued changes from the old session after a durable reset', async () => {
  const storage = localStorage();
  const owner = mockOwner(storage);
  await owner.load();
  owner.save(a);
  await owner.flush();
  const gate = Promise.withResolvers<void>();
  const setItem = storage.setItem.getMockImplementation()!;
  storage.setItem.mockImplementationOnce(async (key, value) => {
    await gate.promise;
    await setItem(key, value);
  });

  const reset = owner.resetOnboarding();
  owner.selectStation(camden);
  expect(owner.get().cards).toEqual([a]);
  gate.resolve();
  expect(await reset).toBe(true);
  await owner.flush();

  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get()).toMatchObject({ cards: [], recent: [], welcomeDismissed: false });
});

it('keeps first save consumed after switching from Pro to Free', async () => {
  const owner = mockOwner(localStorage());
  await owner.load();
  owner.setMockPlan('pro');

  expect(owner.save(a)).toBe('saved');
  expect(owner.get().firstSaveCompleted).toBe(true);
  owner.setMockPlan('free');
  expect(owner.save(b)).toBe('saved');
});

it('keeps a first standard save consumed when the empty device later enables mock plans', async () => {
  const storage = localStorage();
  const standard = createPreferences(storage, mockCatalogue);
  await standard.load();

  expect(standard.save(a)).toBe('saved');
  expect(standard.get().firstSaveCompleted).toBe(true);
  standard.remove(selectionKey(a));
  await standard.flush();

  const enabled = mockOwner(storage);
  await enabled.load();
  expect(enabled.save(b)).toBe('saved');
});

it('bypasses prompts for a returning device with a paused-only legacy snapshot', async () => {
  const storage = localStorage({ [mockKey]: JSON.stringify({ version: 1, mode: 'custom', recent: [],
    cards: [], mockPlan: 'free', pausedCards: [{ ...a, style: 'modern' }] }) });
  const owner = mockOwner(storage);
  await owner.load();

  expect(owner.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true, cards: [],
    pausedCards: [{ ...a, style: 'modern' }] });
  expect(owner.save(b)).toBe('saved');
  await owner.flush();
  const resumed = mockOwner(storage);
  await resumed.load();
  expect(resumed.get().pausedCards).toEqual([{ ...a, style: 'modern' }]);
});

it('bypasses first run for seeded inventory and preserves an explicit reset on relaunch', async () => {
  const storage = localStorage();
  const seededOwner = () => createPreferences(storage, mockCatalogue, () => 0, undefined, [a, b, c],
    undefined, undefined, { mockPlans: true });
  const owner = seededOwner();
  await owner.load();

  expect(owner.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true, cards: [a, b], pausedCards: [c] });
  owner.remove(selectionKey(a));
  expect(owner.save(d)).toBe('saved');
  expect(await owner.resetOnboarding()).toBe(true);

  const resumed = seededOwner();
  await resumed.load();
  expect(resumed.get()).toMatchObject({ welcomeDismissed: false, firstSaveCompleted: false, cards: [], pausedCards: [] });
});

it.each([
  () => Promise.resolve('{"version":7}'),
  () => Promise.reject(new Error('denied')),
])('bypasses onboarding when persisted inventory cannot be read safely', async getItem => {
  const storage = { ...localStorage(), getItem };
  const owner = mockOwner(storage);

  await owner.load();
  expect(owner.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true });
  expect(await owner.resetOnboarding()).toBe(false);
  expect(owner.get()).toMatchObject({ welcomeDismissed: true, firstSaveCompleted: true });
  expect(owner.save(a)).toBe('saved');
  await owner.flush();
  expect(storage.setItem).not.toHaveBeenCalled();
});
