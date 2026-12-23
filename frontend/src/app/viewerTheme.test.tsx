import { readFileSync } from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  ConfigProvider,
  Input,
  InputNumber,
  Modal,
  Result,
  Select,
  Slider,
  Statistic,
  Table,
  Tag,
  theme,
  Tooltip,
} from 'antd';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { theme as appTheme } from './theme';
import { viewerTheme } from './viewerTheme';
import type { ThemeConfig } from 'antd';

function Probe({ id }: { id: string }) {
  const { token } = theme.useToken();
  return (
    <span data-testid={id}>
      {token.colorBgContainer}|{token.colorText}
    </span>
  );
}

function Toast() {
  const { message } = AntApp.useApp();
  useEffect(() => {
    void message.success(<Probe id="toast" />);
  }, [message]);
  return null;
}

const DARK = '#0d1620|#d5e1ea';

describe('viewer theme', () => {
  it('reads dark tokens inside the provider and light ones outside it', () => {
    render(
      <>
        <Probe id="outside" />
        <ConfigProvider theme={viewerTheme}>
          <Probe id="inside" />
        </ConfigProvider>
      </>,
    );

    expect(screen.getByTestId('inside')).toHaveTextContent(DARK);
    expect(screen.getByTestId('outside')).toHaveTextContent('#ffffff|');
    expect(screen.getByTestId('outside')).not.toHaveTextContent('#d5e1ea');
  });

  it('keeps the dark tokens in a modal and a tooltip, which render into the page body', async () => {
    render(
      <ConfigProvider theme={viewerTheme}>
        <Modal open title="Dialog">
          <Probe id="modal" />
        </Modal>
        <Tooltip open title={<Probe id="tooltip" />}>
          <button type="button">anchor</button>
        </Tooltip>
      </ConfigProvider>,
    );

    expect(await screen.findByTestId('modal')).toHaveTextContent(DARK);
    expect(await screen.findByTestId('tooltip')).toHaveTextContent(DARK);
  });

  it('shows a toast from the nested app in the dark theme', async () => {
    render(
      <ConfigProvider theme={viewerTheme}>
        <AntApp component={false}>
          <Toast />
        </AntApp>
      </ConfigProvider>,
    );

    expect(await screen.findByTestId('toast')).toHaveTextContent(DARK);
  });

  it('keeps the not-found result and the error alert readable on the dark page', () => {
    render(
      <ConfigProvider theme={viewerTheme}>
        <Result status="404" title="Study not found" extra={<Probe id="result" />} />
        <Alert type="error" title="Forbidden" description={<Probe id="alert" />} />
      </ConfigProvider>,
    );

    expect(screen.getByText('Study not found')).toBeInTheDocument();
    expect(screen.getByTestId('result')).toHaveTextContent(DARK);
    expect(screen.getByTestId('alert')).toHaveTextContent(DARK);
    expect(screen.getByText('Forbidden')).toBeInTheDocument();
  });
});

function TokenProbe() {
  const { token } = theme.useToken();
  return (
    <span data-testid="tokens">
      {[
        token.borderRadius,
        token.borderRadiusLG,
        token.borderRadiusSM,
        token.colorSuccess,
        token.colorWarning,
        token.colorError,
        token.colorInfo,
        token.colorBgContainer,
        token.colorText,
        token.colorTextSecondary,
        token.colorTextTertiary,
        token.colorTextPlaceholder,
        token.colorBorder,
        token.colorBorderSecondary,
        token.colorLinkHover,
      ].join('|')}
    </span>
  );
}

function injectedCss(): string {
  return Array.from(document.querySelectorAll('style'))
    .map((s) => s.textContent ?? '')
    .join('\n');
}

/** The declarations of the rules whose selector mentions `scope`. */
function declarationsFor(css: string, scope: string): string {
  return (css.match(new RegExp(`[^{}]*${scope}[^{}]*\\{[^}]*\\}`, 'g')) ?? []).join('\n');
}

describe('viewer theme inside the app theme', () => {
  const renderNested = () =>
    render(
      <ConfigProvider theme={appTheme}>
        <ConfigProvider theme={viewerTheme}>
          <TokenProbe />
          <Card title="Card">body</Card>
          <Table columns={[{ title: 'Name', dataIndex: 'n' }]} dataSource={[]} />
          <Input aria-label="name" />
          <Tag>tag</Tag>
          <Tag color="success">done</Tag>
          <Button type="primary">Go</Button>
        </ConfigProvider>
      </ConfigProvider>,
    );

  it('reads the same tokens as the viewer theme on its own: nothing of the app theme shows through', () => {
    const { unmount } = render(
      <ConfigProvider theme={viewerTheme}>
        <TokenProbe />
      </ConfigProvider>,
    );
    const alone = screen.getByTestId('tokens').textContent;
    unmount();

    renderNested();
    const nested = screen.getByTestId('tokens').textContent;

    expect(nested).toBe(alone);
    const [radius, radiusLg, radiusSm] = (nested ?? '').split('|');
    expect([radius, radiusLg, radiusSm]).toEqual(['6', '8', '4']);
  });

  it('keeps the viewer palette seeds and dark text tokens', () => {
    renderNested();

    const [, , , success, warning, error, info, container, text, secondary, tertiary] = (
      screen.getByTestId('tokens').textContent ?? ''
    ).split('|');
    expect(viewerTheme.token).toMatchObject({
      colorSuccess: '#52c41a',
      colorWarning: '#f5a524',
      colorError: '#ff7a45',
    });
    for (const status of [success, warning, error, info]) {
      expect(status).not.toMatch(/^#(237804|ad4e00|cf1322|0a5f68)$/);
    }
    expect([container, text, secondary, tertiary]).toEqual([
      '#0d1620',
      '#d5e1ea',
      '#9fb3c2',
      '#8aa0b1',
    ]);
  });

  it('draws the table header, tags and card border with dark values', () => {
    renderNested();

    const css = injectedCss();
    const table = document.querySelector('.ant-table-wrapper');
    expect(table).toHaveClass('viewer-theme');
    const viewerRules = declarationsFor(css, 'viewer-theme');
    expect(viewerRules).toContain('--ant-table-header-bg:#171f29');
    expect(viewerRules).toContain('--ant-table-header-color:#d5e1ea');
    expect(viewerRules).toContain('--ant-table-border-color:#1d2a36');
    expect(viewerRules).toContain('--ant-color-border-secondary:#1d2a36');
    expect(viewerRules).toContain('--ant-color-border:#2a3a48');
    expect(declarationsFor(css, 'viewer-theme.ant-input-css-var')).not.toContain('#7f8f9c');
    // None of the light app values reaches the viewer's scope.
    for (const light of [
      '#eef2f5',
      '#3d4f5c',
      '#e3e8ec',
      '#f5fafb',
      '#237804',
      '#ad4e00',
      '#e6f4f5',
    ]) {
      expect(viewerRules, light).not.toContain(light);
    }
    expect(document.querySelector('.ant-tag:not(.ant-tag-success)')).toHaveClass('viewer-theme');
  });

  it('resolves every component to the dark theme values, whatever component tokens the app sets', () => {
    // An app theme with no component tokens of its own, and the viewer theme over the dark algorithm alone.
    const previousApp: ThemeConfig = {
      token: {
        colorPrimary: '#0e7c86',
        colorInfo: '#0e7c86',
        colorLink: '#0e7c86',
        borderRadius: 6,
        fontFamily: appTheme.token?.fontFamily,
      },
      components: { Layout: appTheme.components?.Layout, Menu: appTheme.components?.Menu },
    };
    const previousViewer: ThemeConfig = {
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
      components: { Layout: { headerBg: '#0d1620', bodyBg: '#05080b' } },
    };
    const parts = (
      <>
        <Card title="Card" size="small">
          body
        </Card>
        <Table columns={[{ title: 'Name', dataIndex: 'n' }]} dataSource={[]} />
        <Button type="primary">Go</Button>
        <Tag>tag</Tag>
        <Tag color="success">done</Tag>
        <Tag color="processing">run</Tag>
        <Statistic title="Count" value={3} />
        <Input aria-label="name" />
        <Input.TextArea aria-label="note" />
        <InputNumber aria-label="count" />
        <Select aria-label="pick" />
        <Slider defaultValue={30} />
      </>
    );
    render(
      <>
        <ConfigProvider theme={previousApp}>
          <ConfigProvider theme={{ ...previousViewer, cssVar: { key: 'viewer-before' } }}>
            {parts}
          </ConfigProvider>
        </ConfigProvider>
        <ConfigProvider theme={appTheme}>
          <ConfigProvider theme={{ ...viewerTheme, cssVar: { key: 'viewer-after' } }}>
            {parts}
          </ConfigProvider>
        </ConfigProvider>
      </>,
    );

    const css = injectedCss();
    const rulesOf = (key: string) => {
      const found = new Map<string, string>();
      for (const rule of css.match(new RegExp(`\\.${key}[^{}]*\\{[^}]*\\}`, 'g')) ?? []) {
        const [selector = '', body = ''] = rule.split('{');
        found.set(selector.replace(key, 'K'), body);
      }
      return found;
    };
    const before = rulesOf('viewer-before');
    const after = rulesOf('viewer-after');
    expect(before.size).toBeGreaterThan(5);
    // The viewer's fields differ from the dark algorithm alone in exactly these three variables.
    const focusBorder = /^--ant-(input|input-number|select)-active-border-color:(.*)$/;
    const changed = new Map<string, Set<string>>();
    for (const [selector, body] of before) {
      const got = new Set((after.get(selector) ?? '').split(';'));
      const wanted = new Set(body.split(';'));
      const lost = [...wanted].filter((d) => !got.has(d));
      const gained = [...got].filter((d) => !wanted.has(d));
      for (const d of gained) {
        const match = focusBorder.exec(d);
        if (match) {
          const values = changed.get(`${match[1]}`) ?? new Set<string>();
          values.add(`${match[2]}`);
          changed.set(`${match[1]}`, values);
        }
      }
      expect(
        lost.filter((d) => !focusBorder.test(d)),
        selector,
      ).toEqual([]);
      expect(
        gained.filter((d) => !focusBorder.test(d)),
        selector,
      ).toEqual([]);
    }
    expect(Object.fromEntries([...changed].map(([k, v]) => [k, [...v]]))).toEqual({
      input: ['#5cc8cf'],
      'input-number': ['#5cc8cf'],
      select: ['#5cc8cf'],
    });
  });

  it("gives the viewer's focused fields the ring colour and nothing else", () => {
    const globalCss = readFileSync(path.resolve(import.meta.dirname, 'global.css'), 'utf8');
    const ring = /--teal-300:\s*(#[0-9a-f]{6})/i.exec(globalCss)?.[1];
    expect(ring).toBe('#5cc8cf');
    const fields = viewerTheme.components;
    expect(fields?.Input?.activeBorderColor).toBe(ring);
    expect(fields?.InputNumber?.activeBorderColor).toBe(ring);
    expect(fields?.Select?.activeBorderColor).toBe(ring);

    render(
      <ConfigProvider theme={appTheme}>
        <ConfigProvider theme={viewerTheme}>
          <Input aria-label="name" />
          <Input.TextArea aria-label="note" />
          <InputNumber aria-label="count" />
          <Select aria-label="pick" />
        </ConfigProvider>
      </ConfigProvider>,
    );
    const css = injectedCss();
    const scope = declarationsFor(css, 'viewer-theme');
    for (const name of ['input', 'input-number', 'select']) {
      expect(scope, name).toContain(`--ant-${name}-active-border-color:#5cc8cf`);
    }

    // An error or warning field of the outlined kind, the one the viewer uses, takes its border
    // from the status colours, never from the focus one.
    const focusState = /:focus(-within)?\b|-focused/;
    const statusRules = (css.match(/[^{}]*\{[^}]*\}/g) ?? []).filter((rule) => {
      const selector = rule.split('{')[0] ?? '';
      return /-outlined.*-status-(error|warning)/.test(selector) && focusState.test(selector);
    });
    expect(statusRules.length).toBeGreaterThan(0);
    for (const rule of statusRules) {
      expect(rule).not.toContain('active-border-color');
      expect(rule).toMatch(/--ant-color-(error|warning)/);
    }
  });
});
