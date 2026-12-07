/** Walks riders through adding the Saved Platforms widget to their iPhone. */
import { useState, type ReactNode } from 'react';
import { AccessibilityInfo, Image, Pressable, Text, View, type ImageSourcePropType } from 'react-native';
import appIcon from '../assets/icon.png';
import homeEdit from '../assets/widget-guide/home-edit.png';
import savedWidget from '../assets/widget-guide/saved-platforms-dark.png';
import { Action, Icon, Label, usePalette } from './theme';

const emphasis = { fontWeight: '600' } as const;
const pages: ReadonlyArray<{
  title: string;
  instruction?: () => ReactNode;
  image?: ImageSourcePropType;
  visual?: 'search' | 'gallery' | 'home';
}> = [
  {
    title: 'Saved Platforms on your Home Screen',
    instruction: () => <>Add this widget to see departures without opening NextBranch.</>,
  },
  {
    title: 'Open the widget gallery',
    instruction: () => <>On your iPhone Home Screen, <Text style={emphasis}>touch and hold</Text> an empty area until the apps jiggle.
      Tap <Text style={emphasis}>Edit</Text> (the paintbrush on some iPhones) in the top-left, then tap <Text style={emphasis}>Add Widget</Text>.</>,
    image: homeEdit,
  },
  {
    title: 'Find NextBranch',
    instruction: () => <>Search for <Text style={emphasis}>NextBranch</Text> and tap the result to open Saved Platforms.</>,
    visual: 'search',
  },
  {
    title: 'Add Saved Platforms',
    visual: 'gallery',
    instruction: () => <>Swipe to <Text style={emphasis}>Medium</Text> or <Text style={emphasis}>Large</Text>.
      Tap <Text style={emphasis}>Add Widget</Text> at the bottom.</>,
  },
  {
    title: 'Finish on your Home Screen',
    visual: 'home',
    instruction: () => <>Tap the <Text style={emphasis}>checkmark</Text> or <Text style={emphasis}>Done</Text> in the top-right corner.
      Your saved departures are now on your Home Screen.</>,
  },
];

const stepCount = pages.length - 1;

/** Presents a manual step-by-step guide with a centered, dark widget example. */
export function WidgetSetupAnimation({ onDone, testID }: { onDone: () => void; testID?: string }) {
  const [index, setIndex] = useState(0);
  const page = pages[index];
  const colors = usePalette();
  const changePage = (next: number) => {
    setIndex(next);
    AccessibilityInfo.announceForAccessibility(pages[next].title);
  };
  return <View testID={testID} style={{ gap: 16, width: '100%', maxWidth: 520, alignSelf: 'center' }}>
    <View style={{ gap: 8 }}>
      {index > 0 && <Label tone="dim" size={14}>{`Step ${index} of ${stepCount}`}</Label>}
      <Label size={25} bold accessibilityRole="header">{page.title}</Label>
      {page.instruction && <Label size={17}>{page.instruction()}</Label>}
    </View>
    {page.image ? <Image testID="widget-setup-image" source={page.image} accessible={false}
      resizeMode="contain" style={{ width: '100%', height: undefined, aspectRatio: 2, alignSelf: 'center', borderRadius: 12 }} />
       : page.visual === 'search' ? <View style={{ padding: 16, gap: 16, backgroundColor: colors.bg, borderRadius: 16 }}>
        <View style={{ backgroundColor: colors.surface, borderRadius: 16, flexDirection: 'row', padding: 8, gap: 8, alignItems: 'center' }}>
          <Icon name="search" tone="dim" /><Label>NextBranch</Label>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Image source={appIcon} style={{ width: 40, height: 40, borderRadius: 8 }} /><Label bold>NextBranch</Label>
        </View>
      </View> : <View style={{ padding: page.visual ? 16 : 0, gap: 16, backgroundColor: colors.bg, borderRadius: 16 }}>
        {page.visual === 'home' && <View style={{ alignSelf: 'flex-end', backgroundColor: colors.surface, paddingVertical: 8, paddingHorizontal: 16, borderRadius: 24 }}>
          <Icon name="check" />
        </View>}
        <Image testID="widget-preview" source={savedWidget} accessible accessibilityRole="image"
          accessibilityLabel="Example Saved Platforms widget showing Camden Town departures"
          resizeMode="contain" style={{ width: '100%', maxWidth: 364, height: undefined, aspectRatio: 364 / 170, alignSelf: 'center' }} />
        {page.visual === 'gallery' && <View style={{ gap: 8, alignItems: 'center' }}>
          <Label tone="dim" size={13}>Medium  •  ○</Label>
          <View style={{ backgroundColor: colors.surface, width: '100%', padding: 8, alignItems: 'center', borderRadius: 24 }}>
            <Label tone="selected" bold>⊕ Add Widget</Label>
          </View>
        </View>}
      </View>}
    <View style={{ alignItems: 'center', gap: 8 }}>
      <Action primary fullWidth onPress={index === stepCount ? onDone : () => changePage(index + 1)}>
        {index === stepCount ? 'Done' : index === 0 ? 'Set up my widget' : 'Next'}
      </Action>
      <Pressable accessibilityRole="button" onPress={index === 0 ? onDone : () => changePage(index - 1)}
        style={{ minHeight: 48, paddingHorizontal: 16, justifyContent: 'center' }}>
        <Label size={13} tone="dim">{index === 0 ? 'I’ll set it up later' : 'Back'}</Label>
      </Pressable>
    </View>
  </View>;
}
