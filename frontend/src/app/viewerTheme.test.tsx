import { render, screen } from '@testing-library/react';
import { Alert, App as AntApp, ConfigProvider, Modal, Result, theme, Tooltip } from 'antd';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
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
