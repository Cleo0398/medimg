import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, RouterProvider, useLocation, type RouteObject } from 'react-router';
import { AppProviders } from '@/app/AppProviders';

export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
}

/** The cache of each signed-in user's tree, in the order the trees were made. */
const sessionClients: QueryClient[] = [];

/** Starts the list with the client of the first tree, for the providers of a test. */
export function startSessions(first: QueryClient) {
  sessionClients.length = 0;
  sessionClients.push(first);
}

/** Makes the client of a later tree, and remembers it. */
export function newSessionClient(): QueryClient {
  const client = createTestQueryClient();
  sessionClients.push(client);
  return client;
}

/** The props of `AppProviders` that let a test follow a change of user. */
export function sessionProviders(first: QueryClient) {
  startSessions(first);
  return { queryClient: first, newQueryClient: newSessionClient };
}

/**
 * The cache the signed-in user reads now: after a change of user, not the one the page began with.
 * Not for StrictMode: its second call of the client initializer would leave a spare client last.
 */
export function currentQueryClient(): QueryClient {
  const client = sessionClients.at(-1);
  if (!client) throw new Error('no session started');
  return client;
}

/** Renders the current location so tests can assert navigation. */
export function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

interface RenderOptions {
  /** Initial URL. */
  route?: string;
  /** Route pattern for `ui` (default: the pathname of `route`). */
  path?: string;
  extraRoutes?: RouteObject[];
  queryClient?: QueryClient;
}

export function renderWithProviders(ui: ReactElement, options: RenderOptions = {}) {
  const route = options.route ?? '/';
  const path = options.path ?? route.split('?')[0] ?? '/';
  const queryClient = options.queryClient ?? createTestQueryClient();
  const router = createMemoryRouter(
    [
      { path, element: ui },
      ...(options.extraRoutes ?? []),
      { path: '*', element: <LocationProbe /> },
    ],
    { initialEntries: [route] },
  );
  const result = render(
    <AppProviders {...sessionProviders(queryClient)}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...result, router, queryClient };
}
