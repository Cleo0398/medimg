import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider } from 'antd';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '@/features/auth/authStore';
import { antdLocaleFor } from '@/i18n/loadLanguage';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { createQueryClient } from './queryClient';
import { themeFor } from './theme';

interface AppProvidersProps {
  children: ReactNode;
  /** Injected in tests. */
  queryClient?: QueryClient;
}

export function AppProviders({ children, queryClient }: AppProvidersProps) {
  const [client] = useState(() => queryClient ?? createQueryClient());
  const { i18n } = useTranslation();
  const theme = useMemo(() => themeFor(i18n.language), [i18n.language]);

  // Drop cached server data whenever the session ends (logout or failed refresh).
  useEffect(
    () =>
      useAuthStore.subscribe((state, prev) => {
        if (prev.user && !state.user) client.clear();
      }),
    [client],
  );

  return (
    <ErrorBoundary>
      <QueryClientProvider client={client}>
        <ConfigProvider locale={antdLocaleFor(i18n.language)} theme={theme}>
          <AntApp>{children}</AntApp>
        </ConfigProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
