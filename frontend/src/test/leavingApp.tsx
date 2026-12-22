import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { expect } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { KeyImageOrderItem, ReportDto, UpdateReportRequest, UserDto } from '@/api/types';
import { AppProviders } from '@/app/AppProviders';
import { AUTH_STORAGE_KEY, useAuthStore } from '@/features/auth/authStore';
import { RequireAuth } from '@/features/auth/RequireAuth';
import AppLayout from '@/features/layout/AppLayout';
import ReportPage from '@/features/reports/ReportPage';
import { doctor, patient, report, study, tokens } from './fixtures';
import { createTestQueryClient, LocationProbe, sessionProviders } from './render';
import { API, server } from './server';

export type Answer = 'ok' | 500 | 409;

export interface Options {
  /** What each save is answered with, in order; the rest are saved. */
  answers?: Answer[];
  /** What every save after those is answered with. Use it where a refusal must not depend on how many saves come first. */
  otherwise?: Answer;
  /** Each save waits for its gate, in order, before it is answered. */
  holds?: Array<Promise<void> | undefined>;
  initial?: ReportDto;
  /** Other versions of the same report, listed beside it. */
  others?: ReportDto[];
}

export interface Seen {
  puts: Array<{ body: UpdateReportRequest; auth: string | null }>;
  /** The requests of the draft and the sign-out, in the order they reached the server. */
  events: string[];
  /** How many times the report was read again, not counting the sign-out. */
  reads: number;
}

export const TITLE = 'Your latest changes to the draft are not saved yet';
export const STAY = 'Back to the draft';
export const LEAVE = 'Log out anyway';

export function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** The report API of the page, and the sign-out. */
export function serveApp({
  answers = [],
  otherwise,
  holds = [],
  initial = report(),
  others = [],
}: Options = {}): Seen {
  let current = initial;
  const seen: Seen = { puts: [], events: [], reads: 0 };
  server.use(
    mock.get(`${API}/studies/${study.id}`, () => HttpResponse.json(study)),
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    mock.get(`${API}/studies/${study.id}/reports`, () =>
      HttpResponse.json(
        [current, ...others].map((r) => ({
          id: r.id,
          version: r.version,
          status: r.status,
          signedBy: r.signedBy,
          signedAt: r.signedAt,
          updatedAt: r.updatedAt,
        })),
      ),
    ),
    mock.get(`${API}/reports/:id`, ({ params }) => {
      seen.reads += 1;
      return HttpResponse.json(others.find((r) => r.id === params.id) ?? current);
    }),
    mock.put(`${API}/reports/:id`, async ({ request }) => {
      const body = (await request.json()) as UpdateReportRequest;
      const index = seen.puts.length;
      seen.puts.push({ body, auth: request.headers.get('Authorization') });
      seen.events.push('PUT');
      await holds[index];
      const answer = answers[index] ?? otherwise ?? 'ok';
      if (answer !== 'ok') {
        return HttpResponse.json({ status: answer, detail: 'refused' }, { status: answer });
      }
      const { rowVersion, keyImages: items, ...sections } = body;
      const keyImages = items
        ? items.map((item: KeyImageOrderItem, position) => {
            const image = current.keyImages.find((k) => k.id === item.id);
            if (!image) throw new Error(`unknown key image ${item.id}`);
            return { ...image, position, caption: item.caption ?? image.caption };
          })
        : current.keyImages;
      current = { ...current, ...sections, keyImages, rowVersion: rowVersion + 1 };
      return HttpResponse.json(current);
    }),
    mock.post(`${API}/auth/logout`, () => {
      seen.events.push('logout');
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return seen;
}

export const otherDoctor: UserDto = {
  ...doctor,
  id: '00000000-0000-4000-8000-0000000000d2',
  username: 'doctor2',
};

/** The app around the report page: the sign-in guard and the layout with both Log out controls. */
export function openApp({ earlierPage = false }: { earlierPage?: boolean } = {}) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  const router = createMemoryRouter(
    [
      {
        element: (
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        ),
        children: [
          { path: '/studies/:studyId/report', element: <ReportPage /> },
          { path: '/cases', element: <div>The cases page</div> },
          { path: '/account/password', element: <div>The password page</div> },
        ],
      },
      { path: '*', element: <LocationProbe /> },
    ],
    {
      initialEntries: earlierPage
        ? ['/cases', `/studies/${study.id}/report`]
        : [`/studies/${study.id}/report`],
      initialIndex: earlierPage ? 1 : 0,
    },
  );
  const view = render(
    <AppProviders {...sessionProviders(createTestQueryClient())}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...view, router };
}

export const logoutButton = () => screen.getByRole('button', { name: 'Log out' });

/** A link of the navigation menu. */
export const goToCases = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByText('Cases', { selector: '.ant-menu-title-content' }));

export async function logoutFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Account menu' }));
  await user.click(await screen.findByRole('menuitem', { name: /Log out/ }));
}

/**
 * The sign-in page is shown and the sign-out request has reached the server. The page changes as
 * soon as the session is cleared, before the request is answered, and a test that ends in
 * between leaves that request to the test after it.
 */
export async function signedOut(seen: Seen, times = 1) {
  await screen.findByText(/^\/login$/);
  await waitFor(() =>
    expect(seen.events.filter((e) => e === 'logout').length).toBeGreaterThanOrEqual(times),
  );
}

/** Whatever a late answer would set off has had time to happen. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** Another tab signed in as someone else: storage holds that user, this tab still holds the doctor. */
export function storeOtherUsersSession() {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({
      state: { refreshToken: 'ref-b', user: otherDoctor, pendingRefresh: null },
      version: 1,
    }),
  );
}

export const SAVE_WAIT = { timeout: 4000 };
/** The save may run for 5 s before the dialog asks. */
export const LONG = 20_000;

export async function typeImpression(text: string) {
  const impression = await screen.findByLabelText('Impression');
  fireEvent.change(impression, { target: { value: text } });
  return impression;
}
