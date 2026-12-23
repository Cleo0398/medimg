import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InitUploadRequest, UploadDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { RequirePermission } from '@/features/auth/RequirePermission';
import i18n from '@/i18n';
import { LocationProbe, renderWithProviders } from '@/test/render';
import { ctStudy, model, patient, researcher, segModel, study, tokens } from '@/test/fixtures';
import { API, server } from '@/test/server';
import UploadWizardPage from './UploadWizardPage';
import { MAX_UPLOAD_BYTES } from './fileValidation';
import { UPLOAD_POLL_MS, UPLOAD_PROCESSING_TIMEOUT_MS } from './useUploadFlow';

const UPLOAD_ID = '66666666-6666-4666-8666-666666666666';
const PUT_URL = '/medimg/uploads/u1/f1/chest.png?X-Amz-Signature=sig';

function pngFile(name = 'chest.png'): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], name, {
    type: 'image/png',
  });
}

function fileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('file input not found');
  return input;
}

const processing: UploadDto = {
  uploadId: UPLOAD_ID,
  status: 'PROCESSING',
  error: null,
  studyId: null,
  progress: 30,
  inputType: 'IMAGE_2D',
};

/** Case lookup, init and PUT succeed; `complete` and the status poll are up to the test. */
function uploadHandlers({
  complete = () => HttpResponse.json(processing, { status: 202 }),
  poll,
}: {
  complete?: () => Response;
  poll: () => UploadDto;
}) {
  return [
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    mock.post(`${API}/uploads/init`, () =>
      HttpResponse.json(
        {
          uploadId: UPLOAD_ID,
          files: [
            { fileId: 'f1', name: 'chest.png', putUrl: PUT_URL, expiresAt: '2026-11-25T10:00:00Z' },
          ],
        },
        { status: 201 },
      ),
    ),
    mock.put('*/medimg/uploads/u1/f1/chest.png', () => new HttpResponse(null, { status: 200 })),
    mock.post(`${API}/uploads/${UPLOAD_ID}/complete`, complete),
    mock.get(`${API}/uploads/${UPLOAD_ID}`, () => HttpResponse.json(poll())),
  ];
}

/** Opens the wizard on a preselected case, picks a PNG and starts the upload. */
async function startUpload(user: ReturnType<typeof userEvent.setup>) {
  renderWithProviders(<UploadWizardPage />, {
    route: `/upload?caseId=${patient.id}`,
    path: '/upload',
  });
  const next = screen.getByRole('button', { name: 'Next' });
  await waitFor(() => expect(next).toBeEnabled());
  await user.click(next);
  await user.upload(fileInput(), pngFile());
  await user.click(await screen.findByRole('button', { name: /Upload/ }));
}

describe('UploadWizardPage', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('happy path: pick case → drop PNG → init → PUT → complete → poll → open viewer', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup();

    let initBody: InitUploadRequest | null = null;
    let putHeaders: Headers | null = null;
    let putBytes = 0;
    let completeCalls = 0;
    let pollCalls = 0;

    server.use(
      mock.get(`${API}/patients`, () =>
        HttpResponse.json({
          content: [patient],
          page: 0,
          size: 20,
          totalElements: 1,
          totalPages: 1,
        }),
      ),
      mock.post(`${API}/uploads/init`, async ({ request }) => {
        initBody = (await request.json()) as InitUploadRequest;
        return HttpResponse.json(
          {
            uploadId: UPLOAD_ID,
            files: [
              {
                fileId: 'f1',
                name: 'chest.png',
                putUrl: PUT_URL,
                expiresAt: '2026-11-25T10:00:00Z',
              },
            ],
          },
          { status: 201 },
        );
      }),
      mock.put('*/medimg/uploads/u1/f1/chest.png', async ({ request }) => {
        putHeaders = request.headers;
        putBytes = (await request.arrayBuffer()).byteLength;
        return new HttpResponse(null, { status: 200 });
      }),
      mock.post(`${API}/uploads/${UPLOAD_ID}/complete`, () => {
        completeCalls += 1;
        return HttpResponse.json<UploadDto>(
          { ...processing, progress: 0, inputType: null },
          { status: 202 },
        );
      }),
      mock.get(`${API}/uploads/${UPLOAD_ID}`, () => {
        pollCalls += 1;
        return HttpResponse.json<UploadDto>(
          pollCalls < 2
            ? processing
            : { ...processing, status: 'DONE', progress: 100, studyId: study.id },
        );
      }),
      mock.get(`${API}/models`, () => HttpResponse.json([model])),
    );

    renderWithProviders(<UploadWizardPage />, {
      route: '/upload',
      extraRoutes: [{ path: '/studies/:studyId', element: <LocationProbe /> }],
    });

    // Step 1: pick the case from the searchable select.
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    await user.click(screen.getByRole('combobox', { name: 'Search case code…' }));
    await user.click(await screen.findByText('CASE-000001 · follow-up'));
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);

    // Step 2: drop one PNG, defaults CR / CHEST.
    await user.upload(fileInput(), pngFile());
    expect(await screen.findByTestId('picked-file')).toHaveTextContent('chest.png');
    await user.click(screen.getByRole('button', { name: /Upload/ }));

    // Step 3: processing → done.
    // Server-side processing progress comes from `UploadDto.progress`: 0 from `complete`, then 30
    // from the first poll, so wait for the poll instead of reading the bar once.
    const serverProgress = await screen.findByRole('progressbar', {
      name: 'Server processing progress',
    });
    await waitFor(() => expect(serverProgress).toHaveAttribute('aria-valuenow', '30'));
    expect(await screen.findByText('Image is ready', {}, { timeout: 5000 })).toBeInTheDocument();

    expect(initBody).toEqual({
      patientId: patient.id,
      files: [{ name: 'chest.png', size: 8, contentType: 'image/png' }],
      modalityHint: 'CR',
      bodyPartHint: 'CHEST',
    });
    const headers = putHeaders as Headers | null;
    expect(headers?.get('content-type')).toBe('image/png');
    expect(headers?.get('authorization')).toBeNull(); // never send the JWT to S3
    expect(putBytes).toBe(8);
    expect(completeCalls).toBe(1);
    expect(pollCalls).toBeGreaterThanOrEqual(2);

    await user.click(screen.getByRole('button', { name: /Open viewer/ }));
    expect(await screen.findByTestId('location')).toHaveTextContent(`/studies/${study.id}`);
  });

  it('rejects unsupported files and images larger than 50 MB', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup({ applyAccept: false });
    server.use(mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)));

    renderWithProviders(<UploadWizardPage />, {
      route: `/upload?caseId=${patient.id}`,
      path: '/upload',
    });

    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);

    await user.upload(fileInput(), new File(['x'], 'scan.nrrd', { type: '' }));
    expect(
      await screen.findByText(
        'Only PNG/JPG images, DICOM X-rays (.dcm), NIfTI (.nii, .nii.gz) or a ZIP file are accepted',
      ),
    ).toBeInTheDocument();

    const big = pngFile('big.png');
    Object.defineProperty(big, 'size', { value: MAX_UPLOAD_BYTES.image + 1 });
    await user.upload(fileInput(), big);
    expect(await screen.findByText('The image exceeds 50 MB')).toBeInTheDocument();

    expect(screen.queryByTestId('picked-file')).not.toBeInTheDocument();
    const steps = document.querySelector('.ant-steps');
    expect(steps).not.toBeNull();
    expect(steps?.textContent ?? '').not.toContain('big.png');
  });

  it('stops polling after the processing timeout and offers retry / back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let polls = 0;
    server.use(
      ...uploadHandlers({
        poll: () => {
          polls += 1;
          return processing;
        },
      }),
    );

    await startUpload(user);
    expect(
      await screen.findByText(
        'Server is processing the image (format check, normalisation, thumbnail)…',
      ),
    ).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(UPLOAD_PROCESSING_TIMEOUT_MS.image));

    expect(await screen.findByText('Upload failed')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The server is taking too long to process the image. Please upload it again.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();

    const settled = polls;
    expect(settled).toBeGreaterThan(1);
    await act(() => vi.advanceTimersByTimeAsync(UPLOAD_POLL_MS * 5));
    expect(polls).toBe(settled);
  });

  it('shows why the server rejected the image while processing it', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup();
    server.use(
      ...uploadHandlers({
        poll: () => ({
          ...processing,
          status: 'FAILED',
          error: 'Image is larger than 50 megapixels',
        }),
      }),
    );

    await startUpload(user);

    expect(await screen.findByText('Upload failed')).toBeInTheDocument();
    expect(screen.getByText('The server could not process the file')).toBeInTheDocument();
    expect(screen.getByText('Image is larger than 50 megapixels')).toHaveAttribute('lang', 'en');
    expect(screen.getByText(i18n.t('errors.detail'))).toBeInTheDocument();
  });

  describe('when core says why the file was refused', () => {
    const refused = (error: string, errorReason: UploadDto['errorReason']) => ({
      ...processing,
      status: 'FAILED' as const,
      error,
      errorReason,
    });

    it('says it in the language of the page, with the English sentence below where it helps', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      server.use(
        ...uploadHandlers({
          poll: () =>
            refused('The ZIP file is protected by a password', {
              code: 'ZIP_NOT_ACCEPTED',
              numbers: {},
            }),
        }),
      );

      await startUpload(user);

      expect(await screen.findByText('Upload failed')).toBeInTheDocument();
      expect(
        screen.getByText(
          'This ZIP file cannot be used. Make a plain ZIP with only the images: no password, no ZIP inside it.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('The server could not process the file')).not.toBeInTheDocument();
      expect(screen.getByText('The ZIP file is protected by a password')).toHaveAttribute(
        'lang',
        'en',
      );
    });

    it('shows no sentence below for a code whose text says it all', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      server.use(
        ...uploadHandlers({
          poll: () =>
            refused('The ZIP file holds 8 slices, 20 are needed', {
              code: 'TOO_FEW_SLICES',
              numbers: { slices: 8, minSlices: 20 },
            }),
        }),
      );

      await startUpload(user);

      expect(
        await screen.findByText(
          'Slices found: 8. At least 20 are needed. Upload the whole series, or one with more slices.',
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByText('The ZIP file holds 8 slices, 20 are needed'),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(i18n.t('errors.detail'))).not.toBeInTheDocument();
    });

    it('offers only the choice of another file, after the text, and it leads back to the file', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      server.use(
        ...uploadHandlers({
          poll: () => refused('x', { code: 'NO_IMAGES', numbers: {} }),
        }),
      );

      await startUpload(user);

      const choose = await screen.findByRole('button', { name: 'Choose another file' });
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
      const text = screen.getByText(
        'No DICOM, PNG or JPG images were found in the file. Choose a file that has them.',
      );
      expect(text.compareDocumentPosition(choose) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      await user.click(choose);

      await waitFor(() => expect(screen.queryByText('Upload failed')).not.toBeInTheDocument());
      expect(fileInput()).toBeInTheDocument();
      // The case stays chosen, and the keyboard starts at the drop zone.
      expect(screen.getByText(patient.code)).toBeInTheDocument();
      await waitFor(() =>
        expect(document.activeElement?.closest('.ant-upload-drag')).toBeInTheDocument(),
      );
    });

    it("keeps today's page for an unknown code", async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      server.use(
        ...uploadHandlers({
          poll: () =>
            refused('Something new went wrong', {
              code: 'SOMETHING_NEW',
              numbers: {},
            } as unknown as UploadDto['errorReason']),
        }),
      );

      await startUpload(user);

      expect(await screen.findByText('The server could not process the file')).toBeInTheDocument();
      expect(screen.getByText('Something new went wrong')).toHaveAttribute('lang', 'en');
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Choose another file' })).not.toBeInTheDocument();
    });
  });

  it('shows a ProblemDetail returned when completing the upload', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup();
    server.use(
      ...uploadHandlers({
        complete: () =>
          HttpResponse.json(
            {
              title: 'Unprocessable Entity',
              status: 422,
              detail: 'Image is larger than 50 megapixels',
            },
            { status: 422 },
          ),
        poll: () => processing,
      }),
    );

    await startUpload(user);

    expect(await screen.findByText('Upload failed')).toBeInTheDocument();
    expect(screen.getByText('Image is larger than 50 megapixels')).toHaveAttribute('lang', 'en');
  });

  it('says in the language of the page when the stored file cannot be reached', async () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    const user = userEvent.setup();
    server.use(
      mock.put('*/medimg/uploads/u1/f1/chest.png', () => new HttpResponse(null, { status: 403 })),
      ...uploadHandlers({ poll: () => processing }),
    );

    await startUpload(user);

    expect(await screen.findByText('Upload failed')).toBeInTheDocument();
    expect(screen.getByText(i18n.t('errors.storage', { status: 403 }))).toBeInTheDocument();
  });

  describe('Run AI after the upload', () => {
    const otherDoctor = {
      id: '00000000-0000-4000-8000-0000000000d2',
      username: 'doctor2',
      fullName: 'Dr. Other',
      roles: ['DOCTOR' as const],
    };

    /** The upload is done and Run AI is clicked while the server holds the study read or the run. */
    async function runWithHold(held: 'study' | 'run' = 'study') {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const seen = {
        studyRead: 0,
        studyAnswered: 0,
        runs: [] as Array<string | null>,
        runAnswered: 0,
      };
      server.use(
        ...uploadHandlers({
          poll: () => ({
            ...processing,
            status: 'DONE',
            progress: 100,
            studyId: study.id,
            inputType: 'IMAGE_2D',
          }),
        }),
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}`, async () => {
          seen.studyRead += 1;
          if (held === 'study') await gate;
          seen.studyAnswered += 1;
          return HttpResponse.json(study);
        }),
        mock.post(`${API}/predictions`, async ({ request }) => {
          seen.runs.push(request.headers.get('Authorization'));
          if (held === 'run') await gate;
          seen.runAnswered += 1;
          return HttpResponse.json(
            { jobId: 'job-1', status: 'QUEUED', queuePosition: 0 },
            { status: 202 },
          );
        }),
      );

      await startUpload(user);
      const runAi = await screen.findByRole('button', { name: /Run AI/ });
      await waitFor(() => expect(runAi).toBeEnabled());
      await user.click(runAi);
      await waitFor(() => expect(runAi).toHaveClass('ant-btn-loading'));
      await waitFor(() => expect(held === 'study' ? seen.studyRead : seen.runs.length).toBe(1));
      return { seen, release };
    }

    it('says there is no image to run on when the study has no series', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup();
      server.use(
        ...uploadHandlers({
          poll: () => ({
            ...processing,
            status: 'DONE',
            progress: 100,
            studyId: study.id,
            inputType: 'IMAGE_2D',
          }),
        }),
        mock.get(`${API}/models`, () => HttpResponse.json([model])),
        mock.get(`${API}/studies/${study.id}`, () => HttpResponse.json({ ...study, series: [] })),
      );

      await startUpload(user);
      const runAi = await screen.findByRole('button', { name: /Run AI/ });
      await waitFor(() => expect(runAi).toBeEnabled());
      await user.click(runAi);

      expect(await screen.findByText(i18n.t('viewer.noSeries'))).toBeInTheDocument();
      expect(screen.queryByText(i18n.t('common.unexpectedError'))).not.toBeInTheDocument();
      expect(runAi).toBeEnabled();
    });

    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 300)));

    it.each([
      [
        'another user signs in',
        () => useAuthStore.getState().setSession(tokens('b', 'b-ref', otherDoctor)),
      ],
      ['the user signs out', () => useAuthStore.getState().clear()],
    ])(
      'creates no run and changes no page when %s while the study is read',
      async (_how, change) => {
        const { seen, release } = await runWithHold();

        act(change);
        release();
        await waitFor(() => expect(seen.studyAnswered).toBe(1));
        await settle();

        expect(seen.runs).toEqual([]);
        expect(screen.queryByTestId('location')).not.toBeInTheDocument();
        expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
      },
    );

    it('opens no page for the new user when the user changes while the run is created', async () => {
      const { seen, release } = await runWithHold('run');

      act(() => useAuthStore.getState().setSession(tokens('b', 'b-ref', otherDoctor)));
      release();
      await waitFor(() => expect(seen.runAnswered).toBe(1));
      await settle();

      expect(screen.queryByTestId('location')).not.toBeInTheDocument();
      expect(document.querySelectorAll('.ant-message-notice')).toHaveLength(0);
    });

    it('creates the run once, and opens the study, when the same user gets new tokens', async () => {
      const { seen, release } = await runWithHold();

      act(() => useAuthStore.getState().setSession(tokens('acc-2', 'ref-2')));
      release();

      expect(await screen.findByTestId('location')).toHaveTextContent(
        `/studies/${study.id}?job=job-1`,
      );
      expect(seen.runs).toEqual(['Bearer acc-2']);
    });
  });

  it('is not available to a read-only researcher', () => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', researcher));

    renderWithProviders(
      <RequirePermission permission="upload">
        <UploadWizardPage />
      </RequirePermission>,
      { route: '/upload' },
    );

    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  });

  describe('CT volume', () => {
    const VOLUME_PUT = '/medimg/uploads/u1/f1/ct.nii.gz?X-Amz-Signature=sig';
    const volumeProcessing: UploadDto = { ...processing, progress: 0, inputType: null };

    function niftiFile(): File {
      return new File([new Uint8Array(16)], 'ct.nii.gz', { type: '' });
    }

    function volumeHandlers({
      complete = () => HttpResponse.json(volumeProcessing, { status: 202 }),
      poll,
      onInit,
      onPut,
    }: {
      complete?: () => Response;
      poll: () => UploadDto;
      onInit?: (body: InitUploadRequest) => void;
      onPut?: (headers: Headers) => void;
    }) {
      return [
        mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
        mock.post(`${API}/uploads/init`, async ({ request }) => {
          onInit?.((await request.json()) as InitUploadRequest);
          return HttpResponse.json(
            {
              uploadId: UPLOAD_ID,
              files: [
                {
                  fileId: 'f1',
                  name: 'ct.nii.gz',
                  putUrl: VOLUME_PUT,
                  expiresAt: '2026-11-25T10:00:00Z',
                },
              ],
            },
            { status: 201 },
          );
        }),
        mock.put('*/medimg/uploads/u1/f1/ct.nii.gz', ({ request }) => {
          onPut?.(request.headers);
          return new HttpResponse(null, { status: 200 });
        }),
        mock.post(`${API}/uploads/${UPLOAD_ID}/complete`, complete),
        mock.get(`${API}/uploads/${UPLOAD_ID}`, () => HttpResponse.json(poll())),
        mock.get(`${API}/models`, ({ request }) =>
          HttpResponse.json(
            new URL(request.url).searchParams.get('inputType') === 'NIFTI' ? [segModel] : [model],
          ),
        ),
      ];
    }

    async function startVolumeUpload(user: ReturnType<typeof userEvent.setup>) {
      renderWithProviders(<UploadWizardPage />, {
        route: `/upload?caseId=${patient.id}`,
        path: '/upload',
      });
      const next = screen.getByRole('button', { name: 'Next' });
      await waitFor(() => expect(next).toBeEnabled());
      await user.click(next);
      await user.upload(fileInput(), niftiFile());
      expect(await screen.findByTestId('picked-file')).toHaveTextContent('CT volume');
      await user.click(screen.getByRole('button', { name: /Upload/ }));
    }

    it('uploads a NIfTI volume and shows the server processing progress', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup({ applyAccept: false });
      let init: InitUploadRequest | null = null;
      let putType: string | null = null;
      let polls = 0;
      server.use(
        ...volumeHandlers({
          onInit: (body) => {
            init = body;
          },
          onPut: (headers) => {
            putType = headers.get('content-type');
          },
          poll: () => {
            polls += 1;
            if (polls === 1) return { ...volumeProcessing, progress: 40, inputType: 'NIFTI' };
            // An automatic ingest retry goes back to UPLOADED at 0 % before processing again.
            if (polls === 2) return { ...volumeProcessing, status: 'UPLOADED', progress: 0 };
            if (polls === 3) return { ...volumeProcessing, progress: 70, inputType: 'NIFTI' };
            return {
              ...volumeProcessing,
              status: 'DONE',
              progress: 100,
              inputType: 'NIFTI',
              studyId: ctStudy.id,
            };
          },
        }),
      );

      await startVolumeUpload(user);

      expect(await screen.findByText(/Server is processing the CT/)).toBeInTheDocument();
      await waitFor(() =>
        expect(
          screen.getByRole('progressbar', { name: 'Server processing progress' }),
        ).toHaveAttribute('aria-valuenow', '40'),
      );
      expect(
        await screen.findByText('CT volume is ready', {}, { timeout: 8000 }),
      ).toBeInTheDocument();

      expect(init).toEqual({
        patientId: patient.id,
        files: [{ name: 'ct.nii.gz', size: 16, contentType: 'application/gzip' }],
        modalityHint: 'CT',
        bodyPartHint: 'ABDOMEN',
      });
      expect(putType).toBe('application/gzip');
      // The run button offers the models of the new study's input type.
      expect(await screen.findByText('CT organ segmentation')).toBeInTheDocument();
    }, 20_000);

    it('waits up to 10 minutes for a volume before giving up', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime, applyAccept: false });
      server.use(...volumeHandlers({ poll: () => ({ ...volumeProcessing, progress: 50 }) }));

      await startVolumeUpload(user);
      await screen.findByRole('progressbar', { name: 'Server processing progress' });

      await act(() => vi.advanceTimersByTimeAsync(UPLOAD_PROCESSING_TIMEOUT_MS.image + 1000));
      expect(screen.queryByText('Upload failed')).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(UPLOAD_PROCESSING_TIMEOUT_MS.volume));
      expect(await screen.findByText('Upload failed')).toBeInTheDocument();
      expect(
        screen.getByText(
          'The server took more than 10 minutes to process the CT. Please upload it again.',
        ),
      ).toBeInTheDocument();
    });

    it('shows why the server rejected the file right at completion', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup({ applyAccept: false });
      const rejected: UploadDto = {
        ...volumeProcessing,
        status: 'FAILED',
        error: 'The file is not a NIfTI volume',
      };
      server.use(
        ...volumeHandlers({
          complete: () => HttpResponse.json(rejected, { status: 202 }),
          poll: () => rejected,
        }),
      );

      await startVolumeUpload(user);

      expect(await screen.findByText('Upload failed')).toBeInTheDocument();
      expect(screen.getByText('The file is not a NIfTI volume')).toBeInTheDocument();
    });

    it('rejects a volume larger than 500 MB', async () => {
      useAuthStore.getState().setSession(tokens('acc', 'ref'));
      const user = userEvent.setup({ applyAccept: false });
      server.use(mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)));
      renderWithProviders(<UploadWizardPage />, {
        route: `/upload?caseId=${patient.id}`,
        path: '/upload',
      });
      const next = screen.getByRole('button', { name: 'Next' });
      await waitFor(() => expect(next).toBeEnabled());
      await user.click(next);

      const big = niftiFile();
      Object.defineProperty(big, 'size', { value: MAX_UPLOAD_BYTES.volume + 1 });
      await user.upload(fileInput(), big);
      expect(await screen.findByText('The 3D scan exceeds 500 MB')).toBeInTheDocument();
      expect(screen.queryByTestId('picked-file')).not.toBeInTheDocument();
    });

    describe('while the import queue is paused', () => {
      const NOTE =
        'Image import is paused by an administrator. Your upload will be processed when it is resumed.';
      const waiting: UploadDto = {
        uploadId: UPLOAD_ID,
        status: 'UPLOADED',
        error: null,
        studyId: null,
        progress: 0,
        inputType: null,
      };

      /** `GET /workers/state` with a flag the test flips, and a count of the requests. */
      function pauseState(initial: boolean) {
        const state = { ingestPaused: initial, calls: 0 };
        server.use(
          mock.get(`${API}/workers/state`, () => {
            state.calls += 1;
            return HttpResponse.json({ aiPaused: false, ingestPaused: state.ingestPaused });
          }),
        );
        return state;
      }

      it('explains the wait and does not give up on a volume that waits for the queue', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        useAuthStore.getState().setSession(tokens('acc', 'ref'));
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime, applyAccept: false });
        pauseState(true);
        server.use(
          ...volumeHandlers({
            complete: () => HttpResponse.json(waiting, { status: 202 }),
            poll: () => waiting,
          }),
        );

        await startVolumeUpload(user);
        expect(await screen.findByText(NOTE)).toBeInTheDocument();

        // Well past the give-up time of a volume.
        await act(() => vi.advanceTimersByTimeAsync(UPLOAD_PROCESSING_TIMEOUT_MS.volume + 60_000));
        expect(screen.queryByText('Upload failed')).not.toBeInTheDocument();
        expect(screen.getByText(NOTE)).toBeInTheDocument();
      }, 60_000);

      it('removes the note on resume and gives up only a full timeout after the resume', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        useAuthStore.getState().setSession(tokens('acc', 'ref'));
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime, applyAccept: false });
        const state = pauseState(true);
        server.use(
          ...volumeHandlers({
            complete: () => HttpResponse.json(waiting, { status: 202 }),
            poll: () => waiting,
          }),
        );

        await startVolumeUpload(user);
        expect(await screen.findByText(NOTE)).toBeInTheDocument();
        await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));

        state.ingestPaused = false;
        // The state is asked again every 15 s.
        await act(() => vi.advanceTimersByTimeAsync(16_000));
        await waitFor(() => expect(screen.queryByText(NOTE)).not.toBeInTheDocument());

        // The 10 minutes count from the resume, not from the upload.
        await act(() => vi.advanceTimersByTimeAsync(UPLOAD_PROCESSING_TIMEOUT_MS.volume - 60_000));
        expect(screen.queryByText('Upload failed')).not.toBeInTheDocument();
        await act(() => vi.advanceTimersByTimeAsync(61_000));
        expect(await screen.findByText('Upload failed')).toBeInTheDocument();
      }, 90_000);

      it('shows no note for a PNG, which does not use the import queue', async () => {
        useAuthStore.getState().setSession(tokens('acc', 'ref'));
        const user = userEvent.setup();
        const state = pauseState(true);
        server.use(
          ...uploadHandlers({
            complete: () => HttpResponse.json(waiting, { status: 202 }),
            poll: () => waiting,
          }),
        );

        await startUpload(user);
        expect(await screen.findByTestId('process-step')).toBeInTheDocument();
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
        expect(state.calls).toBe(0);
      });
    });
  });
});

/** Answers the media queries as a window `width` px wide would. */
function stubWindowWidth(width: number) {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => {
      const min = /\(min-width:\s*(\d+(?:\.\d+)?)px\)/.exec(query);
      const max = /\(max-width:\s*(\d+(?:\.\d+)?)px\)/.exec(query);
      const matches = (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
      return {
        matches,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      };
    },
  });
  return () => {
    if (original) Object.defineProperty(window, 'matchMedia', original);
  };
}

describe('the steps of the upload wizard', () => {
  let restore: () => void = () => undefined;
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
  });
  afterEach(() => {
    restore();
    restore = () => undefined;
  });

  function openWizard(code = patient.code) {
    server.use(
      mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json({ ...patient, code })),
      mock.get(`${API}/patients`, () =>
        HttpResponse.json({ content: [], page: 0, size: 20, totalElements: 0, totalPages: 0 }),
      ),
    );
    return renderWithProviders(<UploadWizardPage />, {
      route: `/upload?caseId=${patient.id}`,
      path: '/upload',
    });
  }

  it.each([
    [900, 'ant-steps-vertical'],
    [1000, 'ant-steps-horizontal'],
  ])('at %s px the steps are %s', async (width, expected) => {
    restore = stubWindowWidth(width);
    openWizard();
    await screen.findByRole('button', { name: 'Next' });
    const steps = document.querySelector('.ant-steps');
    expect(steps).toHaveClass(expected);
  });

  it('names the case and the file in full, with the suffix apart', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const code = 'SAMPLE-CXR-00000045_000';
    const name = 'chest-radiograph-posteroanterior-view-000000000000.nii.gz';
    openWizard(code);
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);
    await user.upload(fileInput(), new File([new Uint8Array([1, 2, 3])], name));
    await screen.findByTestId('picked-file');

    const caseText = document.querySelector<HTMLElement>('.upload-steps__code');
    expect(caseText?.textContent).toBe(code);
    expect(caseText).toHaveAttribute('title', code);
    // A line may break after each hyphen, and nowhere else.
    expect(caseText?.querySelectorAll('wbr')).toHaveLength(2);
    expect(caseText?.innerHTML).toContain('SAMPLE-<wbr>CXR-<wbr>00000045_000');

    const fileText = document.querySelector<HTMLElement>('.upload-steps__file');
    expect(fileText?.textContent).toBe(name);
    expect(fileText).toHaveAttribute('title', name);
    expect(fileText?.querySelector('.upload-steps__suffix')?.textContent).toBe('.nii.gz');
  });
});
