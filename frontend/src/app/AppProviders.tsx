import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider } from 'antd';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '@/features/auth/authStore';
import { antdLocaleFor } from '@/i18n/loadLanguage';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { createQueryClient } from './queryClient';
import { themeFor } from './theme';

interface AppProvidersProps {
  children: ReactNode;
  /** Injected in tests: the client of the first session. */
  queryClient?: QueryClient;
  /** Makes the client of every later session. Injected in tests. */
  newQueryClient?: () => QueryClient;
}

/**
 * Everything the pages keep for the signed-in user (the cache, the messages, an error screen) lives
 * in a tree of its own for each user. When the user changes, even to nobody, the tree is dropped:
 * a request answered late for the last user then writes into a cache and a message area that
 * nobody shows any more.
 */
export function AppProviders({ children, queryClient, newQueryClient }: AppProvidersProps) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const injected = useRef(queryClient);
  const claim = () => {
    const client = injected.current;
    injected.current = undefined;
    return client;
  };
  return (
    <SessionProviders key={userId ?? ''} claim={claim} newQueryClient={newQueryClient}>
      {children}
    </SessionProviders>
  );
}

interface SessionProvidersProps {
  children: ReactNode;
  claim: () => QueryClient | undefined;
  newQueryClient: (() => QueryClient) | undefined;
}

function SessionProviders({ children, claim, newQueryClient }: SessionProvidersProps) {
  // The first tree takes the injected client; every later one starts with an empty cache.
  const [client] = useState(() => claim() ?? (newQueryClient ?? createQueryClient)());
  const { i18n } = useTranslation();
  const theme = useMemo(() => themeFor(i18n.language), [i18n.language]);

  // Drop the cached server data when this tree's user goes: a logout, a failed refresh, or
  // another user. Anything still waiting in the cache's queues is dropped with it.
  useEffect(() => {
    const id = useAuthStore.getState().user?.id ?? null;
    return useAuthStore.subscribe((state) => {
      if (id !== null && (state.user?.id ?? null) !== id) client.clear();
    });
  }, [client]);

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
