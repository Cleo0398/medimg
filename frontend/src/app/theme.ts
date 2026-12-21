import type { ThemeConfig } from 'antd';

/**
 * Clinical, low-noise palette: deep navy chrome, teal accent. One token set for every page; the
 * status colours are the darker variants that keep their text at 4.5:1 on their tints, and the
 * control border is the one that keeps 3:1 against the page.
 */
export const theme: ThemeConfig = {
  // A fixed key gives the variables a stable class (the key itself) the page stylesheet can sit under.
  cssVar: { key: 'app-theme' },
  token: {
    colorPrimary: '#0e7c86',
    colorInfo: '#0a5f68',
    colorInfoBg: '#e6f4f5',
    colorLink: '#0e7c86',
    colorLinkHover: '#0a5f68',
    colorLinkActive: '#084d55',
    colorBgLayout: '#f3f6f8',
    colorBgContainer: '#ffffff',
    colorBorder: '#cfd8de',
    colorBorderSecondary: '#e3e8ec',
    colorText: '#14222e',
    colorTextSecondary: '#4a5b68',
    colorTextTertiary: '#5b6b78',
    colorTextPlaceholder: '#5f7080',
    colorSuccess: '#237804',
    colorSuccessBg: '#f6ffed',
    colorWarning: '#ad4e00',
    colorWarningBg: '#fffbe6',
    colorError: '#cf1322',
    colorErrorBg: '#fff1f0',
    fontFamily:
      "'Inter', 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif",
    fontSize: 14,
    fontSizeSM: 12,
    fontSizeLG: 16,
    fontSizeHeading3: 24,
    fontSizeHeading4: 20,
    fontSizeHeading5: 16,
    sizeUnit: 4,
    padding: 16,
    paddingLG: 24,
    paddingSM: 12,
    paddingXS: 8,
    borderRadius: 8,
    borderRadiusLG: 12,
    borderRadiusSM: 6,
    boxShadowTertiary: '0 1px 2px rgba(11, 35, 51, 0.06)',
  },
  components: {
    Layout: {
      siderBg: '#0b2333',
      headerBg: '#ffffff',
      bodyBg: '#f3f6f8',
    },
    Menu: {
      darkItemBg: '#0b2333',
      darkItemSelectedBg: '#0e7c86',
    },
    Card: {
      headerFontSize: 16,
      headerHeight: 48,
      bodyPadding: 16,
      bodyPaddingSM: 12,
    },
    Table: {
      headerBg: '#eef2f5',
      headerColor: '#3d4f5c',
      headerSplitColor: 'transparent',
      borderColor: '#e3e8ec',
      rowHoverBg: '#f5fafb',
      cellPaddingBlock: 12,
      cellPaddingInline: 16,
    },
    Tag: {
      defaultBg: '#eef2f5',
      defaultColor: '#3d4f5c',
    },
    Statistic: {
      titleFontSize: 14,
      contentFontSize: 28,
    },
    Button: {
      controlHeight: 32,
      primaryShadow: 'none',
    },
    Input: { colorBorder: '#7f8f9c' },
    Select: { colorBorder: '#7f8f9c' },
  },
};

/**
 * System fonts that draw each CJK language, tried after the Latin fonts so digits and Latin text
 * keep their shape. No web font: the browser picks from what the machine has.
 */
const CJK_FONTS: Readonly<Record<string, string>> = {
  ja: "'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic UI', 'Yu Gothic', Meiryo, 'Noto Sans CJK JP', 'Noto Sans JP', 'IPAexGothic', 'IPAGothic'",
  ko: "'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans CJK KR', 'Noto Sans KR', 'NanumGothic'",
};

const LATIN_FONTS = theme.token?.fontFamily ?? '';

/** The theme for a language: the same tokens, with the font stack that language needs. */
export function themeFor(language: string): ThemeConfig {
  const cjk = Object.hasOwn(CJK_FONTS, language) ? CJK_FONTS[language] : undefined;
  if (!cjk) return theme;
  // The base list ends in the generic family, which has to stay last.
  const families = LATIN_FONTS.split(', ');
  const generic = families.pop() ?? 'sans-serif';
  return {
    ...theme,
    token: { ...theme.token, fontFamily: [...families, cjk, generic].join(', ') },
  };
}
