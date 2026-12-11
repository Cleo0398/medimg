import { render, screen } from '@testing-library/react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  ConfigProvider,
  Input,
  Modal,
  Result,
  Table,
  Tag,
  theme,
  Tooltip,
} from 'antd';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { theme as appTheme } from './theme';
import { viewerTheme } from './viewerTheme';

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
    expect(viewerRules).toContain('--ant-table-header-bg:#142231');
    expect(viewerRules).toContain('--ant-table-header-color:#9fb3c2');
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
});
