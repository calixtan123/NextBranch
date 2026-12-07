/** Checks the settings available in the dark-only interface. */
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { SettingsScreen } from '../src/ManageScreens';
import { createPreferences } from '../src/preferences';
import { createCatalogue } from '../src/catalogue';
import type { Screen } from '../src/navigation';

const boundary = vi.hoisted(() => ({ runtime: vi.fn(), snapshot: vi.fn(), light: false }));
vi.mock('react-native', () => ({ Switch: 'Switch', View: 'View', AccessibilityInfo: {}, Alert: {}, PanResponder: {} }));
vi.mock('../src/screen-context', () => ({ Surface: 'Surface', useRuntime: boundary.runtime, usePreferences: boundary.snapshot }));
vi.mock('../src/PlatformBoard', () => ({ platformName: vi.fn() }));
vi.mock('../src/theme', () => ({
  Action: 'Action', Icon: 'Icon', IconButton: 'IconButton', Label: 'Label', Result: 'Result', ui: { row: {} },
  paletteFor: (light: boolean) => ({ bg: light ? 'paper' : 'charcoal' }),
  usePalette: () => ({ bg: boundary.light ? 'paper' : 'charcoal', surface: 'surface', selected: 'blue' }),
}));

/** Finds native controls while preserving their actual callbacks. */
function elements(node: ReactNode): ReactElement<Record<string, any>>[] {
  return Children.toArray(node).flatMap(child => isValidElement<Record<string, any>>(child)
    ? [child, ...elements(child.props.children)] : []);
}

it('offers card appearance settings without a light-mode toggle', async () => {
  const preferences = createPreferences({ getItem: async () => null, setItem: async () => undefined }, createCatalogue({ version: 1, platforms: [] }));
  await preferences.load();
  boundary.runtime.mockReturnValue({ preferences });
  boundary.snapshot.mockImplementation(preferences.get);
  const controls = elements(SettingsScreen({ navigation: { goBack: vi.fn(), navigate: vi.fn() } } as unknown as Screen<'Settings'>));
  expect(controls.some(node => node.props.title === 'Appearance')).toBe(true);
  expect(controls.some(node => node.type === 'Switch')).toBe(false);
});
