import { theme, type ThemeConfig } from 'antd';

/** No override: a nested provider with this theme keeps the light app theme as it is. */
export const NO_OVERRIDE: ThemeConfig = {};

/** The viewer's ring colour (`--teal-300` in `global.css`): a focused field's border is drawn in it. */
const FOCUS_BORDER = '#5cc8cf';

/** The viewer's palette: the seeds the dark algorithm derives the rest of its tokens from. */
const viewerSeed = {
  colorBgBase: '#0d1620',
  colorBgContainer: '#0d1620',
  colorBgLayout: '#05080b',
  colorBgElevated: '#142231',
  colorBorder: '#2a3a48',
  colorBorderSecondary: '#1d2a36',
  colorText: '#d5e1ea',
  colorTextSecondary: '#9fb3c2',
  colorTextTertiary: '#8aa0b1',
  colorPrimary: '#0e7c86',
  colorInfo: '#0e7c86',
  colorLink: '#5cc8cf',
  colorPrimaryText: '#5cc8cf',
  colorError: '#ff7a45',
  colorWarning: '#f5a524',
  colorSuccess: '#52c41a',
};

/**
 * Nested tokens are merged over the app's, so every token the app theme sets must be set again
 * here or its light value would show through. The dark algorithm derives the ones that are not
 * part of the palette (status tints, placeholder, link states).
 */
const dark = theme.getDesignToken({ algorithm: theme.darkAlgorithm, token: viewerSeed });

/** An `rgba(r,g,b,a)` token laid over a `#rrggbb` background, as a `#rrggbb` colour. */
function onBackground(fill: string, background: string): string {
  const [r = 0, g = 0, b = 0, a = 1] = (fill.match(/[\d.]+/g) ?? []).map(Number);
  const base = Number.parseInt(background.slice(1), 16);
  const mix = (top: number, shift: number) =>
    Math.round(top * a + ((base >> shift) & 255) * (1 - a));
  return `#${[mix(r, 16), mix(g, 8), mix(b, 0)].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

const tableTint = onBackground(dark.colorFillAlter, viewerSeed.colorBgContainer);

/** One dark workspace for the viewer routes: the dark algorithm plus the viewer's own palette. */
export const viewerTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  cssVar: { key: 'viewer-theme' },
  token: {
    ...viewerSeed,
    colorInfoBg: dark.colorInfoBg,
    colorSuccessBg: dark.colorSuccessBg,
    colorWarningBg: dark.colorWarningBg,
    colorErrorBg: dark.colorErrorBg,
    colorLinkHover: dark.colorLinkHover,
    colorLinkActive: dark.colorLinkActive,
    colorTextPlaceholder: dark.colorTextPlaceholder,
    // The viewer's corners stay as its toolbar and bar widths were measured with them.
    borderRadius: 6,
    borderRadiusLG: 8,
    borderRadiusSM: 4,
    boxShadowTertiary: dark.boxShadowTertiary,
  },
  components: {
    // The light app theme sets these two; they would otherwise stay light inside the viewer.
    Layout: {
      headerBg: '#0d1620',
      bodyBg: '#05080b',
    },
    Card: {
      headerFontSize: 16,
      headerHeight: 56,
      bodyPadding: 24,
      bodyPaddingSM: 12,
    },
    // The app's table and button tokens are set back to what the dark theme resolved to without
    // them (the table's header and hover tint is the fill over the viewer background).
    Table: {
      headerBg: tableTint,
      headerColor: dark.colorTextHeading,
      headerSplitColor: dark.colorBorderSecondary,
      borderColor: viewerSeed.colorBorderSecondary,
      rowHoverBg: tableTint,
      cellPaddingBlock: 16,
      cellPaddingInline: 16,
    },
    Tag: {
      defaultBg: onBackground(dark.colorFillTertiary, viewerSeed.colorBgContainer),
      defaultColor: viewerSeed.colorText,
    },
    Statistic: {
      titleFontSize: 14,
      contentFontSize: 24,
    },
    Button: {
      primaryShadow: `0 2px 0 ${dark.controlOutline}`,
    },
    // The focus token reaches only the focused and open border: the rest, hover, error and warning
    // borders are fed from other tokens.
    Input: { colorBorder: viewerSeed.colorBorder, activeBorderColor: FOCUS_BORDER },
    InputNumber: { activeBorderColor: FOCUS_BORDER },
    Select: { colorBorder: viewerSeed.colorBorder, activeBorderColor: FOCUS_BORDER },
  },
};
