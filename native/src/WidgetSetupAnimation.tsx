/** Teaches Saved Platforms setup with real iPhone captures and optional local playback. */
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { AccessibilityInfo, AppState, Image, Text, View, type ImageSourcePropType } from 'react-native';
import addWidget from '../assets/widget-guide/add-widget.png';
import findNextBranch from '../assets/widget-guide/find-nextbranch.png';
import finishSetup from '../assets/widget-guide/finish-setup.png';
import homeEdit from '../assets/widget-guide/home-edit.png';
import homeResult from '../assets/widget-guide/home-result.png';
import { TextAction } from './screen-context';
import { Action, Label, ui, usePalette } from './theme';

/** A null value means iOS has not supplied its current Reduce Motion preference. */
export const ReducedMotion = createContext<boolean | null>(null);
ReducedMotion.displayName = 'ReducedMotion';

export type WidgetSetupNavigation = {
  isFocused: () => boolean;
  addListener: (event: 'focus' | 'blur', listener: () => void) => () => void;
};

const emphasis = { fontWeight: '600' } as const;
const pages: ReadonlyArray<{
  title: string;
  instruction: () => ReactNode;
  image: ImageSourcePropType;
  imageRatio?: number;
  demoCaption?: string;
}> = [
  {
    title: 'Saved Platforms on your Home Screen',
    instruction: () => 'See upcoming departures from the platforms you save in NextBranch.',
    image: homeResult,
  },
  {
    title: 'Open the widget gallery',
    instruction: () => <>On your iPhone Home Screen, <Text style={emphasis}>touch and hold</Text> an empty area until the apps jiggle.
      Tap <Text style={emphasis}>Edit</Text> (the paintbrush on some iPhones) in the top-left, then tap <Text style={emphasis}>Add Widget</Text>.</>,
    image: homeEdit,
    demoCaption: 'Touch and hold an empty area. Tap Edit, then Add Widget.',
  },
  {
    title: 'Find NextBranch',
    instruction: () => <>Search for <Text style={emphasis}>NextBranch</Text> and tap the result to open Saved Platforms.</>,
    image: findNextBranch,
    demoCaption: 'Search for NextBranch and tap the result.',
  },
  {
    title: 'Add Saved Platforms',
    instruction: () => <>Swipe to <Text style={emphasis}>Medium</Text> or <Text style={emphasis}>Large</Text>.
      Tap <Text style={emphasis}>Add Widget</Text> at the bottom.</>,
    image: addWidget,
    imageRatio: 1.5,
    demoCaption: 'Swipe to choose a size, then tap Add Widget.',
  },
  {
    title: 'Finish on your Home Screen',
    instruction: () => <>Tap the <Text style={emphasis}>checkmark</Text> or <Text style={emphasis}>Done</Text> in the top-right corner.
      Your saved departures are now on your Home Screen.</>,
    image: finishSetup,
    imageRatio: 1.5,
    demoCaption: 'Tap the checkmark or Done in the top-right.',
  },
];

const stepCount = pages.length - 1;
const demoFrameDurationMs = 2400;

/** Shows one setup instruction at a time and plays the screenshots only on request. */
export function WidgetSetupAnimation({ navigation, onDone, testID }: {
  navigation: WidgetSetupNavigation; onDone: () => void; testID?: string;
}) {
  const colors = usePalette();
  const reducedMotion = useContext(ReducedMotion);
  const [pageIndex, setPageIndex] = useState(0);
  const [focused, setFocused] = useState(navigation.isFocused());
  const [appState, setAppState] = useState(AppState.currentState);
  const [demoPlaying, setDemoPlaying] = useState(false);
  const [hasPlayed, setHasPlayed] = useState(false);
  const [demoFrame, setDemoFrame] = useState(1);
  const canPlay = pageIndex === 0 && reducedMotion === false && focused && appState === 'active';

  useLayoutEffect(() => {
    const focus = navigation.addListener('focus', () => setFocused(true));
    const blur = navigation.addListener('blur', () => {
      setFocused(false);
      setDemoPlaying(false);
    });
    const syncAppState = (state: typeof AppState.currentState) => {
      setAppState(state);
      if (state !== 'active') setDemoPlaying(false);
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
    if (!demoPlaying) return;
    if (!canPlay) {
      setDemoPlaying(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    // Keep one pending frame at a time so stopping or leaving clears playback.
    const show = (index: number) => {
      setDemoFrame(index);
      timer = setTimeout(() => {
        if (index === stepCount) setDemoPlaying(false);
        else show(index + 1);
      }, demoFrameDurationMs);
    };
    show(1);
    return () => clearTimeout(timer);
  }, [canPlay, demoPlaying]);

  const playing = canPlay && demoPlaying;
  const page = pages[pageIndex];
  const picture = playing ? pages[demoFrame] : page;
  const changePage = (index: number) => {
    setDemoPlaying(false);
    setPageIndex(index);
    const prefix = index === 0 ? '' : `Step ${index} of ${stepCount}. `;
    AccessibilityInfo.announceForAccessibility(prefix + pages[index].title);
  };
  const leave = () => {
    setDemoPlaying(false);
    onDone();
  };
  const startDemo = () => {
    setDemoFrame(1);
    setHasPlayed(true);
    setDemoPlaying(true);
  };

  return <View testID={testID} style={{ gap: 16, width: '100%', maxWidth: 520, alignSelf: 'center' }}>
    <View style={{ gap: 6 }}>
      {pageIndex > 0 && <Label tone="dim" size={14} bold>{`Step ${pageIndex} of ${stepCount}`}</Label>}
      <Label size={25} bold accessibilityRole="header">{page.title}</Label>
      <Label size={17} testID="widget-setup-instruction">{page.instruction()}</Label>
    </View>

    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{
      borderRadius: 12, overflow: 'hidden', backgroundColor: colors.surface,
    }}>
      {/* The frame controls the layout because bundled images supply their own default dimensions. */}
      <View style={{ width: '100%', aspectRatio: playing ? 1.5 : page.imageRatio ?? 2 }}>
        <Image testID="widget-setup-image" source={picture.image} accessible={false}
          resizeMode="contain" style={{ width: '100%', height: '100%' }} />
      </View>
      {playing && <Label size={15} style={{ paddingHorizontal: 12, paddingVertical: 8 }}>
        {picture.demoCaption}
      </Label>}
    </View>

    <View style={[ui.wrap, { justifyContent: 'space-between' }]}>
      <View style={ui.wrap}>
        {pageIndex === 0
          ? <TextAction label="Later" onPress={leave} />
          : <TextAction label="Back" onPress={() => changePage(pageIndex - 1)} />}
        {canPlay && <TextAction label={playing ? 'Stop demo' : hasPlayed ? 'Replay demo' : 'Play demo'}
          onPress={playing ? () => setDemoPlaying(false) : startDemo} />}
      </View>
      {pageIndex === stepCount
        ? <Action primary onPress={leave}>Done</Action>
        : <Action primary onPress={() => changePage(pageIndex + 1)}>Next</Action>}
    </View>
  </View>;
}
