import { theme, type ThemeConfig } from 'antd';

/** No override: a nested provider with this theme keeps the light app theme as it is. */
export const NO_OVERRIDE: ThemeConfig = {};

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

/** One dark workspace for the viewer routes: the dark algorithm plus the viewer's own palette. */
export const viewerTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  cssVar: { key: 'viewer-theme' },
  token: {
    ...viewerSeed,
    colorInfo: viewerSeed.colorPrimary,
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
      headerHeight: 48,
      bodyPadding: 16,
      bodyPaddingSM: 12,
    },
    Table: {
      headerBg: '#142231',
      headerColor: '#9fb3c2',
      headerSplitColor: 'transparent',
      borderColor: '#1d2a36',
      rowHoverBg: '#142231',
      cellPaddingBlock: 12,
      cellPaddingInline: 16,
    },
    Tag: {
      defaultBg: dark.colorFillQuaternary,
      defaultColor: viewerSeed.colorText,
    },
    Statistic: {
      titleFontSize: 14,
      contentFontSize: 24,
    },
    Button: {
      primaryShadow: 'none',
    },
    Input: { colorBorder: viewerSeed.colorBorder },
    Select: { colorBorder: viewerSeed.colorBorder },
  },
};
