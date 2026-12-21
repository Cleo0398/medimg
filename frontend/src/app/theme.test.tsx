import { render, screen } from '@testing-library/react';
import { Card, ConfigProvider, Input, Table, Tag, theme as antdTheme } from 'antd';
import { afterEach, describe, expect, it } from 'vitest';
import i18n, { setLanguage } from '@/i18n';
import { contrastRatio } from '@/test/contrast';
import { AppProviders } from './AppProviders';
import indexHtml from '../../index.html?raw';
import { theme, themeFor } from './theme';

const token = theme.token ?? {};
const components = theme.components ?? {};

function injectedCss(): string {
  return Array.from(document.querySelectorAll('style'))
    .map((s) => s.textContent ?? '')
    .join('\n');
}

describe('app theme tokens', () => {
  it('sets the type scale, spacing and radius the pages rely on', () => {
    expect(token).toMatchObject({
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
    });
  });

  it('keeps the brand colours and sets the text, border and status colours', () => {
    expect(token).toMatchObject({
      colorPrimary: '#0e7c86',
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
      colorWarning: '#ad4e00',
      colorError: '#cf1322',
    });
    expect(components.Layout).toMatchObject({ siderBg: '#0b2333' });
  });

  it('styles cards, tables, tags, statistics and buttons through component tokens', () => {
    expect(components.Card).toMatchObject({
      headerFontSize: 16,
      headerHeight: 48,
      bodyPadding: 16,
      bodyPaddingSM: 12,
    });
    expect(components.Table).toMatchObject({
      headerBg: '#eef2f5',
      headerColor: '#3d4f5c',
      headerSplitColor: 'transparent',
      borderColor: '#e3e8ec',
      rowHoverBg: '#f5fafb',
      cellPaddingBlock: 12,
      cellPaddingInline: 16,
    });
    expect(components.Tag).toMatchObject({ defaultBg: '#eef2f5', defaultColor: '#3d4f5c' });
    expect(components.Statistic).toMatchObject({ titleFontSize: 14, contentFontSize: 28 });
    expect(components.Button).toMatchObject({ primaryShadow: 'none' });
  });

  it('keeps every text colour at 4.5:1 or more on the surface it sits on', () => {
    const pairs: Array<[string, string, string]> = [
      ['text on a card', '#14222e', '#ffffff'],
      ['text on the page', '#14222e', '#f3f6f8'],
      ['secondary text on a card', '#4a5b68', '#ffffff'],
      ['secondary text on the page', '#4a5b68', '#f3f6f8'],
      ['caption on a card', '#5b6b78', '#ffffff'],
      ['caption on the page', '#5b6b78', '#f3f6f8'],
      ['placeholder on a card', '#5f7080', '#ffffff'],
      ['link on a card', '#0e7c86', '#ffffff'],
      ['link on the page', '#0e7c86', '#f3f6f8'],
      ['link on hover', '#0a5f68', '#ffffff'],
      ['link pressed', '#084d55', '#ffffff'],
      ['primary button label', '#ffffff', '#0e7c86'],
      ['success tag', '#237804', '#f6ffed'],
      ['warning tag', '#ad4e00', '#fffbe6'],
      ['error tag', '#cf1322', '#fff1f0'],
      ['running tag', '#0a5f68', '#e6f4f5'],
      ['default tag', '#3d4f5c', '#eef2f5'],
      ['table header', '#3d4f5c', '#eef2f5'],
    ];
    for (const [name, fg, bg] of pairs) {
      expect(contrastRatio(fg, bg), name).toBeGreaterThanOrEqual(4.5);
    }
    // Control boundaries and icons only need 3:1.
    expect(contrastRatio('#7f8f9c', '#ffffff')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#0e7c86', '#e3f3f4')).toBeGreaterThanOrEqual(3);
  });

  it('uses the same values in the status and brand tokens the contrast pairs name', () => {
    expect(token.colorInfo).toBe('#0a5f68');
    expect(token.colorInfoBg).toBe('#e6f4f5');
    expect(token.colorSuccessBg).toBe('#f6ffed');
    expect(token.colorWarningBg).toBe('#fffbe6');
    expect(token.colorErrorBg).toBe('#fff1f0');
  });
});

describe('app theme in the page', () => {
  it('emits CSS variables under a fixed class that the page can read', () => {
    render(
      <ConfigProvider theme={theme}>
        <Card title="Card">body</Card>
      </ConfigProvider>,
    );

    const css = injectedCss();
    expect(css).toMatch(/\.app-theme\s*\{/);
    expect(css).toContain('--ant-color-text:#14222e');
    expect(css).toContain('--ant-color-text-tertiary:#5b6b78');
    expect(css).toContain('--ant-border-radius:8px');
    for (const name of ['--ant-size-unit:', '--ant-font-size-heading-4:'])
      expect(css).toContain(name);
    expect(document.querySelector('.ant-card')).toHaveClass('app-theme');
  });

  it('draws control borders at 3:1 and tags in the status tints', () => {
    render(
      <ConfigProvider theme={theme}>
        <Input placeholder="name" />
        <Table columns={[{ title: 'Name', dataIndex: 'n' }]} dataSource={[]} />
        <Tag color="success">ok</Tag>
      </ConfigProvider>,
    );

    const css = injectedCss();
    expect(css).toMatch(/\.app-theme\.ant-input-css-var\s*\{[^}]*--ant-color-border:#7f8f9c/);
    expect(css).toContain('--ant-table-header-bg:#eef2f5');
    expect(css).toContain('--ant-color-success-bg:#f6ffed');
  });

  it('puts the variables class on the body so plain page elements can read them', () => {
    const key = theme.cssVar && typeof theme.cssVar === 'object' ? theme.cssVar.key : undefined;
    expect(key).toBe('app-theme');
    expect(indexHtml).toMatch(new RegExp(`<body[^>]*class="${key}"`));
  });
});

describe('the theme per language', () => {
  const fontsOf = (language: string) => {
    const family = themeFor(language).token?.fontFamily ?? '';
    return family.split(',').map((name) => name.trim().replace(/^'|'$/g, ''));
  };

  it('keeps the font stack for Vietnamese and English', () => {
    expect(themeFor('vi').token?.fontFamily).toBe(theme.token?.fontFamily);
    expect(themeFor('en').token?.fontFamily).toBe(theme.token?.fontFamily);
    expect(themeFor('fr').token?.fontFamily).toBe(theme.token?.fontFamily);
  });

  it('adds the Japanese system fonts after the Latin ones and before the generic fallback', () => {
    const fonts = fontsOf('ja');
    expect(fonts.indexOf('Inter')).toBe(0);
    for (const name of ['Hiragino Sans', 'Yu Gothic UI', 'Meiryo', 'Noto Sans CJK JP']) {
      expect(fonts.indexOf(name), name).toBeGreaterThan(fonts.indexOf('Segoe UI'));
    }
    expect(fonts.at(-1)).toBe('sans-serif');
    expect(fonts.indexOf('Hiragino Sans')).toBeLessThan(fonts.indexOf('Noto Sans CJK JP'));
    expect(fonts).not.toContain('Malgun Gothic');
  });

  it('adds the Korean system fonts after the Latin ones and before the generic fallback', () => {
    const fonts = fontsOf('ko');
    for (const name of [
      'Apple SD Gothic Neo',
      'Malgun Gothic',
      'Noto Sans CJK KR',
      'NanumGothic',
    ]) {
      expect(fonts.indexOf(name), name).toBeGreaterThan(fonts.indexOf('Segoe UI'));
    }
    expect(fonts.at(-1)).toBe('sans-serif');
    expect(fonts).not.toContain('Meiryo');
  });

  it('differs from the base theme only in the font family', () => {
    for (const language of ['ja', 'ko']) {
      const other = themeFor(language);
      expect({ ...other.token, fontFamily: undefined }).toEqual({
        ...theme.token,
        fontFamily: undefined,
      });
      expect(other.components).toBe(theme.components);
      expect(other.cssVar).toBe(theme.cssVar);
    }
  });

  describe('in the app', () => {
    afterEach(async () => {
      await i18n.changeLanguage('en');
    });

    function FontProbe() {
      const { token } = antdTheme.useToken();
      return <output data-testid="font">{token.fontFamily}</output>;
    }

    it.each(['ja', 'ko', 'vi'])('gives the pages the %s font stack', async (language) => {
      await setLanguage(language);
      render(
        <AppProviders>
          <FontProbe />
        </AppProviders>,
      );
      expect(screen.getByTestId('font').textContent).toBe(themeFor(language).token?.fontFamily);
    });
  });
});
