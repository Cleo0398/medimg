import { theme, type ThemeConfig } from 'antd';

/** No override: a nested provider with this theme keeps the light app theme as it is. */
export const NO_OVERRIDE: ThemeConfig = {};

/** One dark workspace for the viewer routes: the dark algorithm plus the viewer's own palette. */
export const viewerTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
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
  },
  components: {
    // The light app theme sets these two; they would otherwise stay light inside the viewer.
    Layout: {
      headerBg: '#0d1620',
      bodyBg: '#05080b',
    },
  },
};
