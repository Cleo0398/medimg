import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateReportRequest,
  FinalizeReportRequest,
  KeyImageOrderItem,
  RefillReportRequest,
  ReportDto,
  UpdateReportRequest,
  UserDto,
} from '@/api/types';
import { queryKeys } from '@/api/queryKeys';
import { useAuthStore } from '@/features/auth/authStore';
import { RequireAuth } from '@/features/auth/RequireAuth';
import i18n, { setLanguage } from '@/i18n';
import { BUNDLES } from '@/test/bundles';
import {
  aiFinding,
  doctor,
  finalReport,
  patient,
  report,
  researcher,
  study,
  technician,
  tokens,
} from '@/test/fixtures';
import { currentQueryClient, renderWithProviders } from '@/test/render';
import {
  changeUser as changeToUser,
  recordRequests,
  releaseAfterChange,
  renewTokens,
} from '@/test/userChange';
import { API, server } from '@/test/server';
import { hasBlockingWork, saveUnsavedWork } from '@/features/auth/unsavedWork';
import ReportPage from './ReportPage';
import { findModal } from '@/test/modal';

interface Calls {
  created: CreateReportRequest[];
  updated: UpdateReportRequest[];
  finalized: FinalizeReportRequest[];
  refilled: RefillReportRequest[];
  /** The Authorization header of every save, in order. */
  updateAuth: Array<string | null>;
  /** Saves the server has answered. */
  updateAnswered: number;
  amended: string[];
  details: number;
  previews: Array<string | null>;
  /** Previews the server has answered. */
  previewAnswered: number;
  /** Links to the signed PDF the server has answered. */
  pdfAnswered: number;
  /** Signings and refills the server has answered. */
  confirmedAnswered: number;
}

/** What the server writes into Technique and Findings on a refill. */
const REFILLED = {
  technique: 'Chest radiograph, modality CR; image 300 × 300 px.',
  findingsText: '- Cardiomegaly (AI, score 0.87)\n- Effusion (AI, score 0.31)',
};

/** In-memory report API: `reports` is the study's list, newest first. */
interface ServeOptions {
  conflictOnSave?: boolean;
  conflictOnRefill?: boolean;
  /** The first save is answered once this promise settles. */
  holdFirstSave?: Promise<void>;
  /** The held save is answered with a server error instead of the saved report. */
  failHeldSave?: boolean;
  /** The preview PDF is answered once this promise settles. */
  holdPreview?: Promise<void>;
  /** The link to the signed PDF is answered once this promise settles. */
  holdPdfLink?: Promise<void>;
  /** The held link is refused instead of given. */
  failPdfLink?: boolean;
  /** The signing or the refill is answered once this promise settles. */
  holdConfirmed?: Promise<void>;
  /** The held signing or refill is refused as out of date. */
  refuseConfirmed?: boolean;
}

function serve(
  initial: ReportDto[],
  {
    conflictOnSave = false,
    conflictOnRefill = false,
    holdFirstSave,
    failHeldSave,
    holdPreview,
    holdPdfLink,
    failPdfLink,
    holdConfirmed,
    refuseConfirmed = false,
  }: ServeOptions = {},
) {
  let reports = initial;
  const calls: Calls = {
    created: [],
    updated: [],
    finalized: [],
    refilled: [],
    updateAuth: [],
    updateAnswered: 0,
    amended: [],
    details: 0,
    previews: [],
    previewAnswered: 0,
    pdfAnswered: 0,
    confirmedAnswered: 0,
  };
  const put = (r: ReportDto) => {
    reports = reports.some((x) => x.id === r.id)
      ? reports.map((x) => (x.id === r.id ? r : x))
      : [r, ...reports];
    return r;
  };
  const find = (id: unknown) => reports.find((r) => r.id === id) ?? report();
  server.use(
    mock.get(`${API}/studies/${study.id}`, () => HttpResponse.json(study)),
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    // The list carries summaries only: the page must read the selected version in full.
    mock.get(`${API}/studies/${study.id}/reports`, () =>
      HttpResponse.json(
        reports.map(({ id, version, status, signedBy, signedAt, updatedAt }) => ({
          id,
          version,
          status,
          signedBy,
          signedAt,
          updatedAt,
        })),
      ),
    ),
    mock.get(`${API}/reports/:id`, ({ params }) => {
      calls.details += 1;
      return HttpResponse.json(find(params.id));
    }),
    mock.post(`${API}/studies/${study.id}/reports`, async ({ request }) => {
      const body = (await request.json()) as CreateReportRequest;
      calls.created.push(body);
      return HttpResponse.json(put(report({ language: body.language })), { status: 201 });
    }),
    mock.put(`${API}/reports/:id`, async ({ params, request }) => {
      const body = (await request.json()) as UpdateReportRequest;
      calls.updated.push(body);
      calls.updateAuth.push(request.headers.get('Authorization'));
      if (calls.updated.length === 1 && holdFirstSave) {
        await holdFirstSave;
        calls.updateAnswered += 1;
        if (failHeldSave) return HttpResponse.json({ status: 500 }, { status: 500 });
      } else {
        calls.updateAnswered += 1;
      }
      const current = find(params.id);
      if (conflictOnSave || body.rowVersion !== current.rowVersion) {
        return HttpResponse.json({ status: 409, detail: 'Stale row version' }, { status: 409 });
      }
      const { rowVersion, keyImages: items, ...sections } = body;
      const keyImages = items
        ? items.map((item: KeyImageOrderItem, position) => {
            const image = current.keyImages.find((k) => k.id === item.id);
            if (!image) throw new Error(`unknown key image ${item.id}`);
            return { ...image, position, caption: item.caption ?? image.caption };
          })
        : current.keyImages;
      return HttpResponse.json(
        put({ ...current, ...sections, keyImages, rowVersion: rowVersion + 1 }),
      );
    }),
    mock.post(`${API}/reports/:id/finalize`, async ({ params, request }) => {
      const body = (await request.json()) as FinalizeReportRequest;
      calls.finalized.push(body);
      await holdConfirmed;
      calls.confirmedAnswered += 1;
      if (refuseConfirmed) return HttpResponse.json({ status: 409 }, { status: 409 });
      const current = find(params.id);
      return HttpResponse.json(
        put({
          ...current,
          status: 'FINAL',
          signedBy: { id: doctor.id, fullName: doctor.fullName },
          signedAt: '2026-11-25T11:00:00Z',
          rowVersion: current.rowVersion + 1,
        }),
      );
    }),
    mock.post(`${API}/reports/:id/refill`, async ({ params, request }) => {
      const body = (await request.json()) as RefillReportRequest;
      calls.refilled.push(body);
      await holdConfirmed;
      calls.confirmedAnswered += 1;
      const current = find(params.id);
      if (conflictOnRefill || refuseConfirmed || body.rowVersion !== current.rowVersion) {
        return HttpResponse.json({ status: 409, detail: 'Stale row version' }, { status: 409 });
      }
      return HttpResponse.json(
        put({
          ...current,
          ...REFILLED,
          updatedAt: '2026-11-25T12:00:00Z',
          rowVersion: current.rowVersion + 1,
        }),
      );
    }),
    mock.post(`${API}/reports/:id/amend`, ({ params }) => {
      calls.amended.push(String(params.id));
      const current = find(params.id);
      return HttpResponse.json(
        put({
          ...current,
          id: 'rep-2',
          version: current.version + 1,
          status: 'DRAFT',
          signedBy: null,
          signedAt: null,
          amendsReportId: current.id,
          rowVersion: 0,
        }),
        { status: 201 },
      );
    }),
    mock.get(`${API}/reports/:id/preview.pdf`, async ({ request }) => {
      calls.previews.push(request.headers.get('Authorization'));
      await holdPreview;
      calls.previewAnswered += 1;
      return new HttpResponse(new Blob(['%PDF-1.7'], { type: 'application/pdf' }), {
        headers: { 'Content-Type': 'application/pdf' },
      });
    }),
    mock.get(`${API}/reports/:id/pdf`, async () => {
      await holdPdfLink;
      calls.pdfAnswered += 1;
      if (failPdfLink) return HttpResponse.json({ status: 500 }, { status: 500 });
      return HttpResponse.json({ url: '/medimg/reports/rep-1/report.pdf?sig=1', expiresAt: 'x' });
    }),
  );
  return calls;
}

function open(user: UserDto = doctor) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', user));
  return renderWithProviders(<ReportPage />, {
    route: `/studies/${study.id}/report`,
    path: '/studies/:studyId/report',
  });
}

/** The page behind the sign-in guard, as in the app: a sign-out closes it. */
function openGuarded(user: UserDto = doctor) {
  useAuthStore.getState().setSession(tokens('acc', 'ref', user));
  return renderWithProviders(
    <RequireAuth>
      <ReportPage />
    </RequireAuth>,
    { route: `/studies/${study.id}/report`, path: '/studies/:studyId/report' },
  );
}

const otherDoctor: UserDto = {
  ...doctor,
  id: '00000000-0000-4000-8000-0000000000d2',
  username: 'doctor2',
};

/** The page is already gone: A signs out, then B signs in. */
function changeUserWithoutPage() {
  act(() => {
    useAuthStore.getState().clear();
  });
  act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
}

/** A signs out, the page closes, then B signs in. */
async function changeUser() {
  act(() => useAuthStore.getState().clear());
  await screen.findByText(/^\/login$/);
  act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
}

/** A held request answers; whatever it would set off has had time to be sent. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** A promise the test settles when it chooses. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const SAVE_WAIT = { timeout: 4000 };

describe('ReportPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('as a doctor', () => {
    beforeEach(() => {
      useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    });

    it('creates a draft from the template matching the study, in the chosen language', async () => {
      const user = userEvent.setup();
      const calls = serve([]);
      open();

      expect(await screen.findByText('New report')).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: 'Template' })).toBeInTheDocument();
      expect(screen.getByText('Chest X-ray')).toBeInTheDocument();
      await user.click(screen.getByText('Vietnamese'));
      await user.click(screen.getByRole('button', { name: /Create report/ }));

      await waitFor(() => expect(calls.created).toEqual([{ template: 'CXR', language: 'vi' }]));
      expect(await screen.findByText('Draft, version 1')).toBeInTheDocument();
      expect(screen.getByLabelText('Findings')).toHaveValue('- Cardiomegaly (AI, 87%), accepted.');
      expect(screen.getByRole('link', { name: 'Case CASE-000001' })).toHaveAttribute(
        'href',
        `/cases/${patient.id}`,
      );
    });

    it('saves edits after a pause, with the row version of the last save', async () => {
      const user = userEvent.setup();
      const calls = serve([report()]);
      open();

      const impression = await screen.findByLabelText('Impression');
      expect(screen.getByTestId('save-state')).toHaveTextContent('All changes saved');
      await user.type(impression, 'Cardiomegaly.');
      expect(screen.getByTestId('save-state')).toHaveTextContent('Unsaved changes…');
      await waitFor(() => expect(calls.updated).toHaveLength(1), SAVE_WAIT);
      expect(calls.updated[0]).toEqual({
        clinicalInfo: 'Cough for two weeks.',
        technique: 'Chest X-ray, PA view.',
        findingsText: '- Cardiomegaly (AI, 87%), accepted.',
        impression: 'Cardiomegaly.',
        rowVersion: 0,
      });
      await waitFor(() =>
        expect(screen.getByTestId('save-state')).toHaveTextContent('All changes saved'),
      );

      await user.type(screen.getByLabelText('Technique'), ' Erect.');
      await waitFor(() => expect(calls.updated).toHaveLength(2), SAVE_WAIT);
      expect(calls.updated[1]?.rowVersion).toBe(1);
      expect(calls.updated[1]?.technique).toBe('Chest X-ray, PA view. Erect.');
    });

    it('stops saving on a conflict and reloads the server version on request', async () => {
      const user = userEvent.setup();
      const calls = serve([report()], { conflictOnSave: true });
      open();

      await user.type(await screen.findByLabelText('Impression'), 'Mine');
      expect(
        await screen.findByText('This draft was changed elsewhere', undefined, SAVE_WAIT),
      ).toBeInTheDocument();
      expect(screen.getByTestId('save-state')).toHaveTextContent('Not saved: changed elsewhere');
      expect(screen.getByRole('button', { name: /Sign and finalize/ })).toBeDisabled();

      // No more saves while in conflict.
      await user.type(screen.getByLabelText('Impression'), ' more');
      await new Promise((r) => setTimeout(r, 1300));
      expect(calls.updated).toHaveLength(1);

      await user.click(screen.getByRole('button', { name: /Reload the draft/ }));
      await waitFor(() => expect(screen.getByLabelText('Impression')).toHaveValue(''));
      expect(screen.getByTestId('save-state')).toHaveTextContent('All changes saved');
      expect(screen.queryByText('This draft was changed elsewhere')).not.toBeInTheDocument();
    });

    it('asks before the tab is closed while a conflict holds unsaved text, until it is reloaded', async () => {
      const user = userEvent.setup();
      serve([report()], { conflictOnSave: true });
      open();
      const closing = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };

      await user.type(await screen.findByLabelText('Impression'), 'Mine');
      await screen.findByText('This draft was changed elsewhere', undefined, SAVE_WAIT);
      expect(closing()).toBe(true);

      await user.click(screen.getByRole('button', { name: /Reload the draft/ }));
      await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('saved'));
      expect(closing()).toBe(false);
    });

    it('signs after saving and confirming, then shows the signed report read-only', async () => {
      const user = userEvent.setup();
      const calls = serve([report()]);
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      open();

      const sign = await screen.findByRole('button', { name: /Sign and finalize/ });
      expect(sign).toBeDisabled(); // no impression yet
      await user.type(screen.getByLabelText('Impression'), 'Cardiomegaly.');
      await user.click(sign);

      const dialog = await findModal('Sign and finalize this report?');
      expect(calls.updated).toHaveLength(1); // saved before asking
      await user.click(within(dialog).getByRole('button', { name: 'Sign' }));
      await waitFor(() => expect(calls.finalized).toEqual([{ rowVersion: 1 }]));

      expect(await screen.findByText('Signed report, version 1')).toBeInTheDocument();
      expect(screen.queryByLabelText('Impression')).not.toBeInTheDocument();
      expect(screen.getByText('Cardiomegaly.')).toBeInTheDocument();
      expect(screen.getAllByTestId('report-status')[0]).toHaveTextContent('Signed v1');

      await user.click(screen.getByRole('button', { name: /Download PDF/ }));
      await waitFor(() => expect(click).toHaveBeenCalled());
      const anchor = click.mock.contexts[0] as HTMLAnchorElement;
      expect(anchor.getAttribute('href')).toBe('/medimg/reports/rep-1/report.pdf?sig=1');
      expect(anchor.download).toBe(`report-${study.id.slice(0, 8)}-v1.pdf`);
    });

    it('refills Technique and Findings after saving and confirming, keeping the other sections', async () => {
      const user = userEvent.setup();
      const calls = serve([report()]);
      open();

      await user.type(await screen.findByLabelText('Impression'), 'Cardiomegaly.');
      await user.click(screen.getByRole('button', { name: /Refill from reviewed findings/ }));

      const dialog = await findModal('Replace Technique and Findings?');
      expect(calls.updated).toHaveLength(1); // saved before asking
      expect(dialog).toHaveTextContent(
        'The Findings and Technique sections will be replaced with text written from the accepted and edited findings and the annotations as they are now',
      );
      await user.click(within(dialog).getByRole('button', { name: 'Refill' }));

      await waitFor(() => expect(calls.refilled).toEqual([{ rowVersion: 1 }]));
      await waitFor(() =>
        expect(screen.getByLabelText('Findings')).toHaveValue(REFILLED.findingsText),
      );
      expect(screen.getByLabelText('Technique')).toHaveValue(REFILLED.technique);
      expect(screen.getByLabelText('Impression')).toHaveValue('Cardiomegaly.');
      expect(screen.getByLabelText('Clinical information')).toHaveValue('Cough for two weeks.');
      expect(await screen.findByText('Technique and Findings refilled')).toBeInTheDocument();
      expect(screen.getByTestId('save-state')).toHaveTextContent('All changes saved');

      // Later edits are saved on the row version returned by the refill.
      await user.type(screen.getByLabelText('Impression'), ' Small.');
      await waitFor(() => expect(calls.updated).toHaveLength(2), SAVE_WAIT);
      expect(calls.updated[1]).toMatchObject({ ...REFILLED, rowVersion: 2 });
    });

    it('leaves the draft as it is when the refill is cancelled', async () => {
      const user = userEvent.setup();
      const calls = serve([report()]);
      open();

      await user.click(
        await screen.findByRole('button', { name: /Refill from reviewed findings/ }),
      );
      const dialog = await findModal('Replace Technique and Findings?');
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      await new Promise((r) => setTimeout(r, 300));
      expect(calls.refilled).toEqual([]);
      expect(screen.getByLabelText('Findings')).toHaveValue('- Cardiomegaly (AI, 87%), accepted.');
    });

    it('reloads the draft when it was changed elsewhere before the refill', async () => {
      const user = userEvent.setup();
      const calls = serve([report()], { conflictOnRefill: true });
      open();

      await user.click(
        await screen.findByRole('button', { name: /Refill from reviewed findings/ }),
      );
      const dialog = await findModal('Replace Technique and Findings?');
      const readsBefore = calls.details;
      await user.click(within(dialog).getByRole('button', { name: 'Refill' }));

      expect(
        await screen.findByText(
          'This draft was changed elsewhere, so it was reloaded. Refill it again if needed.',
        ),
      ).toBeInTheDocument();
      await waitFor(() => expect(calls.details).toBeGreaterThan(readsBefore));
      expect(screen.getByLabelText('Findings')).toHaveValue('- Cardiomegaly (AI, 87%), accepted.');
      expect(screen.getByTestId('save-state')).toHaveTextContent('All changes saved');
    });

    it('hints at a refill when findings were reviewed after the draft was last saved', async () => {
      const user = userEvent.setup();
      serve([report({ updatedAt: '2026-11-25T09:30:00Z' })]);
      server.use(
        mock.get(`${API}/studies/${study.id}/findings`, () =>
          HttpResponse.json([
            aiFinding({
              id: 'f2',
              label: 'Effusion',
              reviewStatus: 'ACCEPTED',
              review: {
                status: 'ACCEPTED',
                label: null,
                note: null,
                reviewedBy: { id: doctor.id, fullName: doctor.fullName },
                reviewedAt: '2026-11-25T10:00:00Z',
              },
            }),
          ]),
        ),
      );
      open();

      expect(
        await screen.findByText('Findings were reviewed after this draft was last saved'),
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: /Refill from reviewed findings/ }));
      const dialog = await findModal('Replace Technique and Findings?');
      await user.click(within(dialog).getByRole('button', { name: 'Refill' }));

      await waitFor(() =>
        expect(
          screen.queryByText('Findings were reviewed after this draft was last saved'),
        ).not.toBeInTheDocument(),
      );
    });

    it('creates an amendment of a signed report', async () => {
      const user = userEvent.setup();
      const calls = serve([finalReport()]);
      open();

      await user.click(await screen.findByRole('button', { name: /Create amendment/ }));
      await waitFor(() => expect(calls.amended).toEqual(['rep-1']));
      expect(await screen.findByText('Draft, version 2')).toBeInTheDocument();
      expect(screen.getByText('Amendment to the signed report v1.')).toBeInTheDocument();
      expect(screen.getByLabelText('Impression')).toHaveValue('Cardiomegaly.');

      const versions = screen.getByRole('list', { name: 'Versions' });
      expect(
        within(versions)
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual([expect.stringContaining('Draft v2'), expect.stringContaining('Signed v1')]);
      // The signed version stays readable.
      await user.click(within(versions).getByRole('button', { name: /Signed v1/ }));
      expect(await screen.findByText('Signed report, version 1')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Create amendment/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Refill/ })).not.toBeInTheDocument();
    });

    it('opens the draft PDF preview, fetched with the access token, in a new tab', async () => {
      const user = userEvent.setup();
      const calls = serve([report()]);
      const openTab = vi.spyOn(window, 'open').mockReturnValue({} as Window);
      open();

      await user.click(await screen.findByRole('button', { name: /Preview PDF/ }));
      await waitFor(() => expect(openTab).toHaveBeenCalledTimes(1));
      expect(openTab.mock.calls[0]?.[0]).toMatch(/^blob:/);
      expect(calls.previews).toEqual(['Bearer acc']);
    });

    it('reorders key images and saves captions', async () => {
      const user = userEvent.setup();
      const calls = serve([
        report({
          keyImages: [
            { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
            { id: 'k2', caption: 'Heatmap', position: 1, uploaded: true, url: '/medimg/k2.png' },
          ],
        }),
      ]);
      open();

      expect(await screen.findByText('2 / 6')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Move key image 1 up' })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: 'Move key image 1 down' }));
      await waitFor(() => expect(calls.updated).toHaveLength(1));
      expect(calls.updated[0]?.keyImages).toEqual([
        { id: 'k2', caption: null },
        { id: 'k1', caption: null },
      ]);
      expect(calls.updated[0]?.rowVersion).toBe(0);
      await waitFor(() =>
        expect(screen.getByLabelText('Caption of key image 1')).toHaveValue('Heatmap'),
      );

      const caption = screen.getByLabelText('Caption of key image 2');
      await user.clear(caption);
      await user.type(caption, 'PA view, cardiomegaly{Enter}');
      await waitFor(() => expect(calls.updated).toHaveLength(2));
      expect(calls.updated[1]).toMatchObject({
        keyImages: [
          { id: 'k2', caption: null },
          { id: 'k1', caption: 'PA view, cardiomegaly' },
        ],
        rowVersion: 1,
      });
    });

    it('sends a caption committed again while the first is being saved', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const calls = serve(
        [
          report({
            keyImages: [
              { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
            ],
          }),
        ],
        { holdFirstSave: hold.opened },
      );
      try {
        open();
        const caption = await screen.findByLabelText('Caption of key image 1');
        await user.clear(caption);
        await user.type(caption, 'A{Enter}');
        await waitFor(() => expect(calls.updated).toHaveLength(1));

        const again = screen.getByLabelText('Caption of key image 1');
        await user.type(again, 'B{Enter}');
        hold.open();

        await waitFor(() => expect(calls.updated).toHaveLength(2));
        expect(calls.updated[1]?.keyImages).toEqual([{ id: 'k1', caption: 'AB' }]);
      } finally {
        hold.open();
      }
    });

    it('sends a caption once when it is committed and saved by a page change together', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const calls = serve(
        [
          report({
            keyImages: [
              { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
            ],
          }),
        ],
        { holdFirstSave: hold.opened },
      );
      try {
        open();
        const caption = await screen.findByLabelText('Caption of key image 1');
        await user.clear(caption);
        await user.type(caption, 'Once{Enter}');
        await waitFor(() => expect(calls.updated).toHaveLength(1));
        const saving = saveUnsavedWork();
        hold.open();
        await saving;

        await waitFor(() => expect(calls.updateAnswered).toBe(1));
        expect(calls.updated).toHaveLength(1);
      } finally {
        hold.open();
      }
    });

    it('keeps a caption whose save was refused, and counts it as unsaved, after the re-read', async () => {
      const user = userEvent.setup();
      const kept = report({
        keyImages: [
          { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
        ],
      });
      serve([kept]);
      const view = open();
      const caption = await screen.findByLabelText('Caption of key image 1');
      let rereads = 0;
      server.use(
        mock.put(`${API}/reports/:id`, () => HttpResponse.json({ status: 500 }, { status: 500 })),
        mock.get(`${API}/reports/:id`, () => {
          rereads += 1;
          return HttpResponse.json(kept);
        }),
      );
      await user.clear(caption);
      await user.type(caption, 'Refused caption{Enter}');

      await waitFor(() => expect(rereads).toBeGreaterThan(0));
      await waitFor(() =>
        expect(view.queryClient.getQueryState(queryKeys.reports.detail('rep-1'))?.fetchStatus).toBe(
          'idle',
        ),
      );
      // The cache tells React about a change from a timer, so one timer tick must pass.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(screen.getByLabelText('Caption of key image 1')).toHaveValue('Refused caption');
      expect(hasBlockingWork()).toBe(true);
    });

    it('keeps the focus in the caption field after Enter', async () => {
      const user = userEvent.setup();
      const calls = serve([
        report({
          keyImages: [
            { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
          ],
        }),
      ]);
      open();
      const caption = await screen.findByLabelText('Caption of key image 1');
      await user.clear(caption);
      await user.type(caption, 'Saved with Enter{Enter}');

      await waitFor(() => expect(calls.updateAnswered).toBe(1));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByLabelText('Caption of key image 1')).toHaveFocus();
    });

    it('keeps the typed text when a refused key image change is followed by a refused re-read', async () => {
      const user = userEvent.setup();
      serve([
        report({
          keyImages: [
            { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/medimg/k1.png' },
            { id: 'k2', caption: 'Heatmap', position: 1, uploaded: true, url: '/medimg/k2.png' },
          ],
        }),
      ]);
      const view = open();
      const impression = await screen.findByLabelText('Impression');
      server.use(
        mock.put(`${API}/reports/:id`, () => HttpResponse.json({ status: 500 }, { status: 500 })),
        mock.get(`${API}/reports/:id`, () => HttpResponse.json({ status: 500 }, { status: 500 })),
      );
      await user.type(impression, 'Words that cannot be saved.');
      await user.click(screen.getByRole('button', { name: 'Move key image 1 down' }));

      await waitFor(() =>
        expect(view.queryClient.getQueryState(queryKeys.reports.detail('rep-1'))?.status).toBe(
          'error',
        ),
      );
      expect(screen.getByLabelText('Impression')).toHaveValue('Words that cannot be saved.');
    });
  });

  it('shows a researcher only signed versions, read-only', async () => {
    serve([report({ id: 'rep-2', version: 2 }), finalReport()]);
    open(researcher);

    expect(await screen.findByText('Signed report, version 1')).toBeInTheDocument();
    const versions = screen.getByRole('list', { name: 'Versions' });
    expect(within(versions).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText(/Draft/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create amendment/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download PDF/ })).toBeInTheDocument();
  });

  it('tells a researcher when nothing is signed yet, without offering to write one', async () => {
    serve([report()]);
    open(researcher);
    expect(await screen.findByText('This study has no signed report yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create report/ })).not.toBeInTheDocument();
  });

  describe('opening the PDF in a new tab', () => {
    /** A browser's `window.open`: `null` when blocked or when `noopener` is asked, else a tab. */
    function browserOpen(blocked = false) {
      const tab = { opener: {} as unknown } as Window;
      const spy = vi.spyOn(window, 'open').mockImplementation((_url, _target, features) => {
        if (blocked || features?.includes('noopener')) return null;
        return tab;
      });
      return { spy, tab };
    }

    it('opens one tab, saves no file and cuts the tab off from the page', async () => {
      const user = userEvent.setup();
      serve([finalReport()]);
      const { spy, tab } = browserOpen();
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      openGuarded();

      await user.click(await screen.findByRole('button', { name: /Open PDF/ }));
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      await settle();

      expect(spy.mock.calls[0]?.[0]).toBe('/medimg/reports/rep-1/report.pdf?sig=1');
      expect(download).not.toHaveBeenCalled();
      expect(tab.opener).toBeNull();
    });

    it('saves the report once, under its file name, when the browser blocks the tab', async () => {
      const user = userEvent.setup();
      serve([finalReport()]);
      const { spy } = browserOpen(true);
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      openGuarded();

      await user.click(await screen.findByRole('button', { name: /Open PDF/ }));
      await waitFor(() => expect(download).toHaveBeenCalledTimes(1));

      expect(spy).toHaveBeenCalledTimes(1);
      const anchor = download.mock.contexts[0] as HTMLAnchorElement;
      expect(anchor.download).toBe(`report-${study.id.slice(0, 8)}-v1.pdf`);
    });

    it('saves the draft preview once, and says so, when the browser blocks the tab', async () => {
      const user = userEvent.setup();
      serve([report()]);
      const { spy } = browserOpen(true);
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      openGuarded();

      await user.click(await screen.findByRole('button', { name: /Preview PDF/ }));

      expect(
        await screen.findByText('The browser blocked the new tab, so the preview was downloaded.'),
      ).toBeInTheDocument();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(1);
      const anchor = download.mock.contexts[0] as HTMLAnchorElement;
      expect(anchor.download).toBe(`report-${study.id.slice(0, 8)}-v1-draft.pdf`);
    });
  });

  it('cuts the draft preview tab off from the page', async () => {
    const user = userEvent.setup();
    serve([report()]);
    const tab = { opener: {} as unknown } as Window;
    const spy = vi.spyOn(window, 'open').mockReturnValue(tab);
    open();

    await user.click(await screen.findByRole('button', { name: /Preview PDF/ }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    expect(tab.opener).toBeNull();
  });

  describe('when the user of the tab changes', () => {
    /** Types a first text and waits until its save is held by the server. */
    async function typeAndHoldSave(hold: ReturnType<typeof gate>, options: ServeOptions = {}) {
      const user = userEvent.setup();
      const calls = serve([report()], { holdFirstSave: hold.opened, ...options });
      const view = openGuarded();
      const impression = await screen.findByLabelText('Impression');
      fireEvent.change(impression, { target: { value: 'First.' } });
      await waitFor(() => expect(calls.updated).toHaveLength(1), SAVE_WAIT);
      await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('Saving'));
      return { user, calls, impression, view };
    }

    it('sends no last save of the editor as the new user', async () => {
      const hold = gate();
      const { user, calls, impression } = await typeAndHoldSave(hold);
      await user.type(impression, ' More.');
      expect(screen.getByTestId('save-state')).toHaveTextContent('Unsaved changes');

      await changeUser();
      hold.open();
      await waitFor(() => expect(calls.updateAnswered).toBe(1));
      await settle();

      expect(calls.updated).toHaveLength(1);
      expect(calls.updateAuth).toEqual(['Bearer acc']);
    });

    it('stores no report for the new user from a save that was answered late', async () => {
      const hold = gate();
      const { calls } = await typeAndHoldSave(hold);

      await changeUser();
      expect(currentQueryClient().getQueryData(queryKeys.reports.detail('rep-1'))).toBeUndefined();
      hold.open();
      await waitFor(() => expect(calls.updateAnswered).toBe(1));
      await settle();

      expect(currentQueryClient().getQueryData(queryKeys.reports.detail('rep-1'))).toBeUndefined();
    });

    it('reads no report for the new user after a save that failed late', async () => {
      const user = userEvent.setup();
      const hold = gate();
      const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
      const calls = serve([report({ keyImages: [image, { ...image, id: 'k2', position: 1 }] })], {
        holdFirstSave: hold.opened,
        failHeldSave: true,
      });
      openGuarded();
      await user.click(await screen.findByRole('button', { name: 'Move key image 1 down' }));
      await waitFor(() => expect(calls.updated).toHaveLength(1));

      await changeUser();
      const readsBefore = calls.details;
      hold.open();
      await waitFor(() => expect(calls.updateAnswered).toBe(1));
      await settle();

      expect(calls.details).toBe(readsBefore);
      expect(currentQueryClient().getQueryData(queryKeys.reports.detail('rep-1'))).toBeUndefined();
    });

    it('goes on with the rest of the text, with the new token, when the same user gets new tokens', async () => {
      const hold = gate();
      const { user, calls, impression } = await typeAndHoldSave(hold);
      await user.type(impression, ' More.');

      act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', doctor)));
      hold.open();

      await waitFor(() => expect(calls.updated).toHaveLength(2), SAVE_WAIT);
      expect(calls.updated[1]?.impression).toBe('First. More.');
      expect(calls.updateAuth).toEqual(['Bearer acc', 'Bearer acc-2']);
    });

    it('sends no last save of a page that was left, when the user changes before the held save is answered', async () => {
      const hold = gate();
      const { user, calls, impression, view } = await typeAndHoldSave(hold);
      await user.type(impression, ' More.');

      view.unmount();
      changeUserWithoutPage();
      hold.open();
      await waitFor(() => expect(calls.updateAnswered).toBe(1));
      await settle();

      expect(calls.updated).toHaveLength(1);
      expect(calls.updateAuth).toEqual(['Bearer acc']);
    });

    describe.each([
      {
        action: 'sign',
        button: /Sign and finalize/,
        title: 'Sign and finalize this report?',
        ok: 'Sign',
        notSaved: 'The draft could not be saved, so it was not signed.',
      },
      {
        action: 'refill',
        button: /Refill from reviewed findings/,
        title: 'Replace Technique and Findings?',
        ok: 'Refill',
        notSaved: 'The draft could not be saved, so it was not refilled.',
      },
    ])('the $action dialog', ({ action, button, title, ok, notSaved }) => {
      const sent = (calls: Calls) => (action === 'sign' ? calls.finalized : calls.refilled);
      /** Whether the confirm dialog is on screen: a dialog on its way out does not count. */
      const shown = () =>
        screen
          .queryAllByText(title, { selector: '.ant-modal-confirm-title' })
          .some((heading) => !heading.closest('.ant-modal')?.classList.contains('ant-zoom-leave'));

      /** The draft has text and the dialog is open. */
      async function openDialog(options: ServeOptions = {}) {
        const user = userEvent.setup();
        const calls = serve([report({ impression: 'Cardiomegaly.' })], options);
        openGuarded();
        await user.click(await screen.findByRole('button', { name: button }));
        const dialog = await findModal(title);
        return { user, calls, dialog };
      }

      it.each([
        ['signs out', () => useAuthStore.getState().clear()],
        [
          'is replaced by another sign-in',
          () => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)),
        ],
      ])('closes when the user %s, and nothing is sent', async (_how, change) => {
        const { calls, dialog } = await openDialog();

        act(change);

        await waitFor(() => expect(shown()).toBe(false));
        // The dialog is still in the page while it fades out: its button does nothing.
        fireEvent.click(within(dialog).getByRole('button', { name: ok }));
        await settle();
        expect(sent(calls)).toEqual([]);
      });

      it('stays, and works, when the same user gets new tokens', async () => {
        const { user, calls, dialog } = await openDialog();

        act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', doctor)));
        await settle();
        expect(shown()).toBe(true);
        expect(dialog).toBeInTheDocument();
        await user.click(within(dialog).getByRole('button', { name: ok }));

        await waitFor(() => expect(sent(calls)).toHaveLength(1));
      });

      it.each([
        ['answered', false],
        ['refused', true],
      ])(
        'shows and stores nothing for the next user when the confirmed request is %s late',
        async (_how, refuseConfirmed) => {
          const hold = gate();
          const { user, calls, dialog } = await openDialog({
            holdConfirmed: hold.opened,
            refuseConfirmed,
          });
          await user.click(within(dialog).getByRole('button', { name: ok }));
          await waitFor(() => expect(sent(calls)).toHaveLength(1));

          await changeUser();
          const readsBefore = calls.details;
          hold.open();
          await waitFor(() => expect(calls.confirmedAnswered).toBe(1));
          await settle();

          expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
          expect(calls.details).toBe(readsBefore);
          expect(
            currentQueryClient().getQueryData(queryKeys.reports.detail('rep-1')),
          ).toBeUndefined();
          expect(sent(calls)).toHaveLength(1);
        },
      );

      it('does not open when the page was left and the user changed while the draft is saved', async () => {
        const user = userEvent.setup();
        const hold = gate();
        const calls = serve([report({ impression: 'Cardiomegaly.' })], {
          holdFirstSave: hold.opened,
        });
        const view = openGuarded();
        const impression = await screen.findByLabelText('Impression');
        fireEvent.change(impression, { target: { value: 'Cardiomegaly. First.' } });
        await waitFor(() => expect(calls.updated).toHaveLength(1), SAVE_WAIT);
        await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('Saving'));
        await user.click(screen.getByRole('button', { name: button }));

        view.unmount();
        changeUserWithoutPage();
        hold.open();
        await waitFor(() => expect(calls.updateAnswered).toBe(1));
        await settle();

        expect(shown()).toBe(false);
        expect(sent(calls)).toEqual([]);
      });

      it('does not open for the new user when the user changes while the draft is saved', async () => {
        const user = userEvent.setup();
        const hold = gate();
        const calls = serve([report({ impression: 'Cardiomegaly.' })], {
          holdFirstSave: hold.opened,
        });
        openGuarded();
        const impression = await screen.findByLabelText('Impression');
        await user.type(impression, ' First.');
        await waitFor(() => expect(calls.updated).toHaveLength(1), SAVE_WAIT);
        await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('Saving'));
        await user.type(impression, ' Second.');
        await user.click(screen.getByRole('button', { name: button }));
        expect(calls.updated).toHaveLength(1);

        await changeUser();
        hold.open();
        await waitFor(() => expect(calls.updateAnswered).toBe(1));
        await settle();

        expect(calls.updated).toHaveLength(1);
        expect(shown()).toBe(false);
        expect(screen.queryByText(notSaved)).not.toBeInTheDocument();
        expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
        expect(sent(calls)).toEqual([]);
      });
    });

    describe.each([
      { view: 'draft editor', as: doctor },
      { view: 'read view', as: technician },
    ])('the preview from the $view', ({ as }) => {
      /** The preview is requested and its answer is held. */
      async function requestPreview() {
        const user = userEvent.setup();
        const hold = gate();
        const calls = serve([report()], { holdPreview: hold.opened });
        const openTab = vi.spyOn(window, 'open').mockReturnValue({} as Window);
        const download = vi
          .spyOn(HTMLAnchorElement.prototype, 'click')
          .mockImplementation(() => {});
        openGuarded(as);
        const button = await screen.findByRole('button', { name: /Preview PDF/ });
        await user.click(button);
        await waitFor(() => expect(calls.previews).toHaveLength(1));
        await waitFor(() => expect(button).toHaveClass('ant-btn-loading'));
        return { calls, hold, openTab, download };
      }

      it('opens nothing and shows no message once the user signed out', async () => {
        const { calls, hold, openTab, download } = await requestPreview();

        act(() => useAuthStore.getState().clear());
        await screen.findByText(/^\/login$/);
        hold.open();
        await waitFor(() => expect(calls.previewAnswered).toBe(1));
        await settle();

        expect(openTab).not.toHaveBeenCalled();
        expect(download).not.toHaveBeenCalled();
        expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
      });

      it('opens nothing once another user is taken up', async () => {
        const { calls, hold, openTab } = await requestPreview();

        act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
        hold.open();
        await waitFor(() => expect(calls.previewAnswered).toBe(1));
        await settle();

        expect(openTab).not.toHaveBeenCalled();
      });

      it('still opens when the same user gets new tokens', async () => {
        const { hold, openTab } = await requestPreview();

        act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', as)));
        hold.open();

        await waitFor(() => expect(openTab).toHaveBeenCalledTimes(1));
      });
    });

    describe.each([
      { button: 'Download PDF', opens: 'download' },
      { button: 'Open PDF', opens: 'tab' },
    ])('the $button button of a signed report', ({ button, opens }) => {
      /** The link to the PDF is requested and its answer is held. */
      async function requestLink(options: ServeOptions = {}) {
        const user = userEvent.setup();
        const hold = gate();
        const calls = serve([finalReport()], { holdPdfLink: hold.opened, ...options });
        const openTab = vi.spyOn(window, 'open').mockReturnValue({} as Window);
        const download = vi
          .spyOn(HTMLAnchorElement.prototype, 'click')
          .mockImplementation(() => {});
        openGuarded();
        const pdfButton = await screen.findByRole('button', { name: new RegExp(button) });
        await user.click(pdfButton);
        await waitFor(() => expect(pdfButton).toHaveClass('ant-btn-loading'));
        const shown = () => (opens === 'tab' ? openTab : download);
        return { calls, hold, shown, opened: () => shown().mock.calls.length };
      }

      it.each([
        ['the user signs out', () => useAuthStore.getState().clear(), false],
        [
          'another user is taken up',
          () => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)),
          false,
        ],
        ['the user signs out and the link is refused', () => useAuthStore.getState().clear(), true],
      ])('opens nothing and shows no message when %s', async (_how, change, refused) => {
        const { calls, hold, opened } = await requestLink({ failPdfLink: refused });

        act(change);
        hold.open();
        await waitFor(() => expect(calls.pdfAnswered).toBe(1));
        await settle();

        expect(opened()).toBe(0);
        expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
      });

      it('still works when the same user gets new tokens', async () => {
        const { hold, opened } = await requestLink();

        act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2', doctor)));
        hold.open();

        await waitFor(() => expect(opened()).toBe(1));
      });

      it('shows the refusal to the user who asked', async () => {
        const { hold } = await requestLink({ failPdfLink: true });

        hold.open();

        await waitFor(() =>
          expect(document.querySelectorAll('.ant-message-notice').length).toBeGreaterThan(0),
        );
      });
    });

    it('saves nothing as the new user when another user is taken up in the open editor', async () => {
      const calls = serve([report()]);
      openGuarded();
      fireEvent.change(await screen.findByLabelText('Impression'), { target: { value: 'Typed.' } });
      expect(screen.getByTestId('save-state')).toHaveTextContent('Unsaved changes');

      act(() => useAuthStore.getState().setSession(tokens('acc-b', 'ref-b', otherDoctor)));
      await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));

      expect(calls.updated).toEqual([]);
    });

    it('sends the text typed during a save once when the page is left and the save is answered', async () => {
      const hold = gate();
      const { user, calls, impression, view } = await typeAndHoldSave(hold);
      await user.type(impression, ' More.');

      view.unmount();
      hold.open();
      await waitFor(() => expect(calls.updated).toHaveLength(2), SAVE_WAIT);
      await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));

      expect(calls.updated).toHaveLength(2);
      expect(calls.updated[1]?.impression).toBe('First. More.');
    });

    it('saves what is left when the same user leaves the page', async () => {
      const calls = serve([report()]);
      const view = openGuarded();
      fireEvent.change(await screen.findByLabelText('Impression'), {
        target: { value: 'Unsaved.' },
      });
      expect(calls.updated).toHaveLength(0);

      view.unmount();

      await waitFor(() => expect(calls.updated).toHaveLength(1));
      expect(calls.updated[0]?.impression).toBe('Unsaved.');
      expect(calls.updateAuth).toEqual(['Bearer acc']);
    });
  });

  it('shows a technician the draft read-only, with its preview', async () => {
    serve([report()]);
    open(technician);
    expect(await screen.findByText('Draft: not signed yet, may still change.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Impression')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign and finalize/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Refill/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Preview PDF/ })).toBeInTheDocument();
  });
});

describe('the report language of a new report', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each(['vi', 'en', 'ja', 'ko'] as const)(
    'describes the report language choice by its note in %s',
    async (ui) => {
      useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
      serve([]);
      await setLanguage(ui);
      const messages = BUNDLES[ui];
      open();

      const note = await screen.findByText(messages.reports.languageNote);
      const group = screen.getAllByRole('radio')[0]?.closest('[aria-describedby]');
      expect(group?.getAttribute('aria-describedby')?.split(' ')).toContain(note.id);
      expect(note.id).not.toBe('');
    },
  );

  it.each([
    ['vi', 'vi'],
    ['en', 'en'],
    ['ja', 'en'],
    ['ko', 'en'],
  ] as const)('in %s the draft is made in %s unless another is chosen', async (ui, chosen) => {
    const user = userEvent.setup();
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    const calls = serve([]);
    await setLanguage(ui);
    const messages = BUNDLES[ui];
    open();

    expect(await screen.findByText(messages.reports.create.title)).toBeInTheDocument();
    expect(screen.getByText(messages.reports.languageNote)).toBeInTheDocument();
    const checked = screen
      .getAllByRole('radio')
      .filter((radio) => (radio as HTMLInputElement).checked)
      .map((radio) => radio.getAttribute('value'));
    expect(checked).toEqual([chosen]);
    await user.click(
      screen.getByRole('button', { name: new RegExp(messages.reports.create.submit) }),
    );

    await waitFor(() => expect(calls.created).toEqual([{ template: 'CXR', language: chosen }]));
  });

  it.each(['vi', 'en', 'ja', 'ko'] as const)(
    'offers Vietnamese and English only, named as the %s file names them',
    async (ui) => {
      useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
      serve([]);
      await setLanguage(ui);
      const messages = BUNDLES[ui];
      open();

      expect(await screen.findByText(messages.reports.create.title)).toBeInTheDocument();
      expect(screen.getAllByRole('radio').map((radio) => radio.getAttribute('value'))).toEqual([
        'vi',
        'en',
      ]);
      expect(screen.getByText(messages.reports.languages.vi)).toBeInTheDocument();
      expect(screen.getByText(messages.reports.languages.en)).toBeInTheDocument();
    },
  );
});

describe('a report call answered with a conflict', () => {
  const conflict = (detail: string) =>
    HttpResponse.json({ status: 409, title: 'Conflict', detail }, { status: 409 });

  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  });

  it('says the study already has a report when creating one', async () => {
    const user = userEvent.setup();
    serve([]);
    server.use(
      mock.post(`${API}/studies/${study.id}/reports`, () =>
        conflict('The study already has a report in progress'),
      ),
    );
    open();

    await user.click(await screen.findByRole('button', { name: /Create report/ }));

    expect(await screen.findByText(i18n.t('reports.create.exists'))).toBeInTheDocument();
    expect(
      screen.queryByText('The study already has a report in progress'),
    ).not.toBeInTheDocument();
  });

  it('says the report already has a draft when amending it', async () => {
    const user = userEvent.setup();
    serve([finalReport()]);
    server.use(
      mock.post(`${API}/reports/:id/amend`, () => conflict('The report already has a draft')),
    );
    open();

    await user.click(await screen.findByRole('button', { name: /Create amendment/ }));

    expect(await screen.findByText(i18n.t('reports.amend.exists'))).toBeInTheDocument();
  });

  it('says the draft changed when discarding it', async () => {
    const user = userEvent.setup();
    serve([report()]);
    server.use(
      mock.delete(`${API}/reports/:id`, () => conflict('A final report cannot be deleted')),
    );
    open();

    await user.click(await screen.findByRole('button', { name: /Discard draft/ }));
    const confirm = await screen.findAllByRole('button', { name: 'Discard draft' });
    await user.click(confirm[confirm.length - 1] as HTMLElement);

    expect(await screen.findByText(i18n.t('reports.discard.changed'))).toBeInTheDocument();
  });

  it('keeps the three possible causes of a refused signature below one line that claims none', async () => {
    const user = userEvent.setup();
    serve([report()]);
    server.use(mock.post(`${API}/reports/:id/finalize`, () => conflict('Stale row version')));
    open();

    await user.type(await screen.findByLabelText('Impression'), 'Cardiomegaly.');
    await user.click(screen.getByRole('button', { name: /Sign and finalize/ }));
    const dialog = await findModal('Sign and finalize this report?');
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }));

    expect(await screen.findByText(i18n.t('reports.sign.conflict'))).toBeInTheDocument();
    expect(screen.getByText('Stale row version')).toHaveAttribute('lang', 'en');
    expect(i18n.t('reports.sign.conflict')).not.toMatch(/not signed|sign again/i);
  });
});

describe('ReportPage when the user changes while a write is on its way', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
  });

  /** Everything of the new draft that the next user's cache must not hold. */
  function expectNoDraft(id: string) {
    const cache = currentQueryClient();
    expect(cache.getQueryData(queryKeys.reports.detail(id))).toBeUndefined();
    const listed = cache.getQueryData<Array<{ id: string }>>(queryKeys.studies.reports(study.id));
    expect((listed ?? []).map((r) => r.id)).not.toContain(id);
  }

  it('stores no draft for the next user when the creation is answered after the change', async () => {
    const user = userEvent.setup();
    const hold = gate();
    serve([]);
    server.use(
      mock.post(`${API}/studies/${study.id}/reports`, async () => {
        await hold.opened;
        return HttpResponse.json(report({ id: 'rep-new' }), { status: 201 });
      }),
    );
    const rec = recordRequests();
    open();
    await user.click(await screen.findByRole('button', { name: /Create report/ }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    changeToUser(otherDoctor);
    const late = await releaseAfterChange(rec, hold.open);
    rec.stop();

    expectNoDraft('rep-new');
    expect(late).toEqual([]);
  });

  it('reads the report again for no one when a key image is removed after the change', async () => {
    const user = userEvent.setup();
    const hold = gate();
    const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
    serve([report({ keyImages: [image] })]);
    server.use(
      mock.delete(`${API}/reports/:id/key-images/:imageId`, async () => {
        await hold.opened;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const rec = recordRequests();
    open();
    await user.click(await screen.findByRole('button', { name: 'Remove key image 1' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'DELETE')).toBe(true));

    changeToUser(otherDoctor);
    const late = await releaseAfterChange(rec, hold.open);
    rec.stop();

    expect(late).toEqual([]);
    expect(document.querySelector('.ant-message-notice')).toBeNull();
  });

  it('reads the report again after a key image is removed when the same user gets new tokens', async () => {
    const user = userEvent.setup();
    const hold = gate();
    const image = { id: 'k1', caption: 'PA view', position: 0, uploaded: true, url: '/k1.png' };
    const calls = serve([report({ keyImages: [image] })]);
    server.use(
      mock.delete(`${API}/reports/:id/key-images/:imageId`, async () => {
        await hold.opened;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    open();
    await user.click(await screen.findByRole('button', { name: 'Remove key image 1' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    const readsBefore = calls.details;

    renewTokens(doctor);
    hold.open();

    await waitFor(() => expect(calls.details).toBeGreaterThan(readsBefore));
  });

  it('stores no amendment for the next user when it is answered after the change', async () => {
    const user = userEvent.setup();
    const hold = gate();
    serve([finalReport()]);
    server.use(
      mock.post(`${API}/reports/:id/amend`, async () => {
        await hold.opened;
        return HttpResponse.json(report({ id: 'rep-2', version: 2 }), { status: 201 });
      }),
    );
    const rec = recordRequests();
    open();
    await user.click(await screen.findByRole('button', { name: /Create amendment/ }));
    await waitFor(() => expect(rec.all.some((r) => r.method === 'POST')).toBe(true));

    changeToUser(otherDoctor);
    const late = await releaseAfterChange(rec, hold.open);
    rec.stop();

    expectNoDraft('rep-2');
    expect(late).toEqual([]);
  });
});

describe('ReportPage when the same user gets new tokens while a write is on its way', () => {
  it('stores the draft that was created meanwhile', async () => {
    const user = userEvent.setup();
    const hold = gate();
    serve([]);
    server.use(
      mock.post(`${API}/studies/${study.id}/reports`, async () => {
        await hold.opened;
        return HttpResponse.json(report({ id: 'rep-new' }), { status: 201 });
      }),
    );
    useAuthStore.getState().setSession(tokens('acc', 'ref', doctor));
    open();
    await user.click(await screen.findByRole('button', { name: /Create report/ }));

    renewTokens(doctor);
    hold.open();

    await waitFor(() =>
      expect(currentQueryClient().getQueryData(queryKeys.reports.detail('rep-new'))).toBeDefined(),
    );
  });

  it('stores the draft when only the page was left before the answer', async () => {
    const user = userEvent.setup();
    const hold = gate();
    serve([]);
    server.use(
      mock.post(`${API}/studies/${study.id}/reports`, async () => {
        await hold.opened;
        return HttpResponse.json(report({ id: 'rep-new' }), { status: 201 });
      }),
    );
    const view = open();
    await user.click(await screen.findByRole('button', { name: /Create report/ }));

    view.unmount();
    hold.open();

    await waitFor(() =>
      expect(currentQueryClient().getQueryData(queryKeys.reports.detail('rep-new'))).toBeDefined(),
    );
  });
});
