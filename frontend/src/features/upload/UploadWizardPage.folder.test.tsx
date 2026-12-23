import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http as mock, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { InitUploadRequest, UploadDto } from '@/api/types';
import { useAuthStore } from '@/features/auth/authStore';
import { dicomSeries, dicomSlice, LEAK_CHECK_FOLDER, pathFile } from '@/test/dicomSeries';
import { ctStudy, model, patient, study, tokens } from '@/test/fixtures';
import { renderWithProviders } from '@/test/render';
import { API, server } from '@/test/server';
import { readZip } from '@/test/zipReader';
import { MAX_UPLOAD_BYTES } from './fileValidation';
import { storedZipSize } from './storedZip';
import UploadWizardPage from './UploadWizardPage';

const UPLOAD_ID = '66666666-6666-4666-8666-666666666666';
const PUT_URL = '/medimg/uploads/u1/f1/dicom-series.zip?X-Amz-Signature=sig';
const FOLDER = LEAK_CHECK_FOLDER;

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
  inputType: 'DICOM_SERIES',
};

interface Recorded {
  init: InitUploadRequest | null;
  initCalls: number;
  putBody: Uint8Array | null;
  completeCalls: number;
}

function backend(): Recorded {
  const recorded: Recorded = { init: null, initCalls: 0, putBody: null, completeCalls: 0 };
  server.use(
    mock.get(`${API}/patients/${patient.id}`, () => HttpResponse.json(patient)),
    mock.post(`${API}/uploads/init`, async ({ request }) => {
      recorded.initCalls += 1;
      recorded.init = (await request.json()) as InitUploadRequest;
      return HttpResponse.json(
        {
          uploadId: UPLOAD_ID,
          files: [
            {
              fileId: 'f1',
              name: 'dicom-series.zip',
              putUrl: PUT_URL,
              expiresAt: '2026-11-25T10:00:00Z',
            },
          ],
        },
        { status: 201 },
      );
    }),
    mock.put('*/medimg/uploads/u1/f1/dicom-series.zip', async ({ request }) => {
      recorded.putBody = new Uint8Array(await request.arrayBuffer());
      return new HttpResponse(null, { status: 200 });
    }),
    mock.post(`${API}/uploads/${UPLOAD_ID}/complete`, () => {
      recorded.completeCalls += 1;
      return HttpResponse.json<UploadDto>({ ...processing, progress: 0 }, { status: 202 });
    }),
    mock.get(`${API}/uploads/${UPLOAD_ID}`, () =>
      HttpResponse.json<UploadDto>({
        ...processing,
        status: 'DONE',
        progress: 100,
        studyId: study.id,
      }),
    ),
    mock.get(`${API}/models`, () => HttpResponse.json([model])),
    mock.get(`${API}/studies/${ctStudy.id}`, () => HttpResponse.json(ctStudy)),
  );
  return recorded;
}

async function openStep(user: ReturnType<typeof userEvent.setup>) {
  renderWithProviders(<UploadWizardPage />, {
    route: `/upload?caseId=${patient.id}`,
    path: '/upload',
  });
  const next = screen.getByRole('button', { name: 'Next' });
  await waitFor(() => expect(next).toBeEnabled());
  await user.click(next);
}

async function openFolderStep(user: ReturnType<typeof userEvent.setup>) {
  await openStep(user);
  await user.click(screen.getByText('Folder', { selector: '.ant-segmented-item-label' }));
}

const uploadButton = () => screen.getByRole('button', { name: /Upload$/ });

/** Holds every read of a file's marker (bytes 128-131) until `release` is called. */
function holdMarkerReads(files: File[]) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads = { started: 0, finished: 0 };
  for (const file of files) {
    const slice = file.slice.bind(file);
    file.slice = (start?: number, end?: number, type?: string) => {
      const piece = slice(start, end, type);
      if (start !== 128) return piece;
      const read = piece.arrayBuffer.bind(piece);
      piece.arrayBuffer = async () => {
        reads.started += 1;
        await gate;
        const bytes = await read();
        reads.finished += 1;
        return bytes;
      };
      return piece;
    };
  }
  return { release, reads };
}

describe('UploadWizardPage, folder mode', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    backend();
  });

  it('turns the drop zone into a folder picker and back', async () => {
    const user = userEvent.setup();
    await openStep(user);
    expect(screen.getByRole('radio', { name: 'File' })).toBeChecked();
    expect(fileInput()).toHaveAttribute('accept');
    expect(fileInput()).not.toHaveAttribute('webkitdirectory');
    expect(screen.getByText(/Drag an X-ray or a 3D scan here/)).toBeInTheDocument();

    await user.click(screen.getByText('Folder', { selector: '.ant-segmented-item-label' }));
    expect(fileInput()).toHaveAttribute('webkitdirectory');
    expect(fileInput().getAttribute('accept') ?? '').toBe('');
    expect(screen.getByText(/Drag a folder of DICOM files here/)).toBeInTheDocument();
    expect(screen.getByText(/up to 2,000 files and 500 MB in total/)).toBeInTheDocument();

    await user.click(screen.getByText('File', { selector: '.ant-segmented-item-label' }));
    expect(fileInput()).toHaveAttribute('accept');
    expect(fileInput()).not.toHaveAttribute('webkitdirectory');
  });

  it('names the switch for a screen reader', async () => {
    const user = userEvent.setup();
    await openStep(user);
    const group = screen.getByRole('radiogroup', { name: 'Choose what to upload' });
    expect(within(group).getByRole('radio', { name: 'Folder' })).toBeInTheDocument();
  });

  it('shows the folder, its counts and the CT and MR choice once a series is picked', async () => {
    const user = userEvent.setup();
    await openFolderStep(user);
    const files = [
      ...dicomSeries(25, FOLDER),
      pathFile(`${FOLDER}/.DS_Store`, [new Uint8Array(10)]),
      pathFile(`${FOLDER}/readme.txt`, ['notes']),
      pathFile(`${FOLDER}/cover.pdf`, ['%PDF']),
    ];
    await user.upload(fileInput(), files);

    const row = await screen.findByTestId('picked-folder');
    expect(row).toHaveTextContent(FOLDER);
    expect(row).toHaveTextContent('DICOM series (3D)');
    expect(row).toHaveTextContent('25 DICOM files');
    expect(row).toHaveTextContent('17.0 KB');
    expect(screen.getByText('Left out (not DICOM): 2')).toBeInTheDocument();
    expect(screen.queryByText('What does the ZIP contain?')).not.toBeInTheDocument();
    expect(uploadButton()).toBeEnabled();

    await user.click(screen.getByRole('combobox', { name: 'Modality' }));
    const options = within(document.body)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(expect.arrayContaining(['CT', 'MR']));
    expect(options).not.toContain('CR');
    // The steps strip names the folder whole, with no suffix cut off.
    const stepName = document.querySelector('.upload-steps__file');
    expect(stepName?.querySelector('.upload-steps__stem')).toHaveTextContent(FOLDER);
    expect(stepName?.querySelector('.upload-steps__suffix')).toBeEmptyDOMElement();
  });

  it('keeps a folder name with dots whole in the steps strip', async () => {
    const user = userEvent.setup();
    await openFolderStep(user);
    await user.upload(fileInput(), dicomSeries(25, 'CT_2024.05.12'));
    await screen.findByTestId('picked-folder');
    const stepName = document.querySelector('.upload-steps__file');
    expect(stepName?.querySelector('.upload-steps__stem')).toHaveTextContent('CT_2024.05.12');
    expect(stepName?.querySelector('.upload-steps__suffix')).toBeEmptyDOMElement();
  });

  describe('a pick that cannot be uploaded', () => {
    const bigSlice = (path: string, size: number) => {
      const bytes = new Uint8Array(140);
      bytes.set([0x44, 0x49, 0x43, 0x4d], 128);
      return pathFile(path, [bytes], size);
    };

    function oversize(count: number, over: number): File[] {
      const names = Array.from({ length: count }, (_, i) => ({
        name: `${String(i + 1).padStart(5, '0')}.dcm`,
        size: 0,
      }));
      const each = Math.ceil((MAX_UPLOAD_BYTES.volume + over - storedZipSize(names)) / count);
      return Array.from({ length: count }, (_, i) => bigSlice(`${FOLDER}/i${i}`, each));
    }

    const cases: Array<[string, () => File[], string]> = [
      [
        'a pick without folder paths',
        () => [new File([new Uint8Array(600)], 'a.dcm'), new File([new Uint8Array(600)], 'b.dcm')],
        'This browser cannot choose a folder. Make a ZIP of the series and choose it under File.',
      ],
      [
        'files that sit directly in the pick',
        () => [dicomSlice('a.dcm'), dicomSlice('b.dcm')],
        'Drop the folder that holds these files, not the files themselves, or click to choose the folder.',
      ],
      [
        'loose files dropped together with a folder',
        () => [...dicomSeries(25, FOLDER), dicomSlice('img-outside')],
        'Drop one folder at a time.',
      ],
      [
        'an empty folder',
        () => [pathFile(`${FOLDER}/.DS_Store`, [new Uint8Array(10)])],
        'This folder is empty.',
      ],
      [
        'no DICOM file',
        () => [pathFile(`${FOLDER}/a.txt`, ['text']), pathFile(`${FOLDER}/b.pdf`, ['pdf'])],
        'No DICOM files were found in this folder. Choose the folder that holds the series, or upload it as a ZIP.',
      ],
      [
        'fewer slices than a volume needs',
        () => dicomSeries(19, FOLDER),
        'DICOM files found: 19. At least 20 are needed. Choose the folder of the whole series.',
      ],
      [
        'more files than an archive may hold',
        () =>
          Array.from({ length: 2001 }, (_, i) => {
            const bytes = new Uint8Array(136);
            bytes.set([0x44, 0x49, 0x43, 0x4d], 128);
            return pathFile(`${FOLDER}/i${i}`, [bytes]);
          }),
        'This folder has 2,001 DICOM files; at most 2,000 can be uploaded at once. Choose the folder of one series.',
      ],
      [
        'an archive just over the limit',
        () => oversize(25, 40_000),
        'The DICOM files add up to 500.04 MB; at most 500 MB can be uploaded. Choose the folder of one series.',
      ],
      [
        'several folders at once',
        () => [...dicomSeries(25, FOLDER), ...dicomSeries(25, 'Other')],
        'Drop one folder at a time.',
      ],
    ];

    it.each(cases)(
      'shows %s inline, with Upload disabled and nothing sent',
      async (_n, make, text) => {
        const recorded = backend();
        const user = userEvent.setup();
        await openFolderStep(user);
        await user.upload(fileInput(), make());

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(text);
        expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
        expect(uploadButton()).toBeDisabled();
        expect(recorded.initCalls).toBe(0);
      },
    );

    it('clears the message when the mode changes', async () => {
      const user = userEvent.setup();
      await openFolderStep(user);
      await user.upload(fileInput(), [pathFile(`${FOLDER}/.DS_Store`, [new Uint8Array(10)])]);
      await screen.findByRole('alert');
      await user.click(screen.getByText('File', { selector: '.ant-segmented-item-label' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('says a file could not be read when a marker read fails, and sends nothing', async () => {
      const recorded = backend();
      const user = userEvent.setup();
      await openFolderStep(user);
      const files = dicomSeries(25, FOLDER);
      const failing = files[3] as File;
      failing.slice = () => {
        throw new DOMException('gone', 'NotReadableError');
      };
      await user.upload(fileInput(), files);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'A file in the folder could not be read. Choose the folder again.',
      );
      expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
      expect(uploadButton()).toBeDisabled();
      expect(recorded.initCalls).toBe(0);
    });

    it('links the drop zone to the message under it', async () => {
      const user = userEvent.setup();
      await openFolderStep(user);
      const button = document.querySelector('.ant-upload-btn');
      expect(button).not.toHaveAttribute('aria-describedby');
      await user.upload(fileInput(), [pathFile(`${FOLDER}/.DS_Store`, [new Uint8Array(10)])]);
      await screen.findByRole('alert');
      expect(button).toHaveAttribute('aria-describedby', 'upload-folder-notice');
      expect(document.getElementById('upload-folder-notice')).toHaveTextContent(
        'This folder is empty.',
      );
      await user.click(screen.getByText('File', { selector: '.ant-segmented-item-label' }));
      expect(document.querySelector('.ant-upload-btn')).not.toHaveAttribute('aria-describedby');
    });

    it('keeps the focus on the drop zone after a pick and after Remove', async () => {
      const user = userEvent.setup();
      await openFolderStep(user);
      const zone = document.querySelector<HTMLElement>('.ant-upload-btn');
      zone?.focus();
      // Set the files without a click, so that the focus stays where the user had it.
      fireEvent.change(fileInput(), { target: { files: dicomSeries(25, FOLDER) } });
      const row = await screen.findByTestId('picked-folder');
      expect(zone).toHaveFocus();

      await user.click(within(row).getByRole('button', { name: 'Remove' }));
      expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
      expect(document.querySelector('.ant-upload-btn')).toHaveFocus();
    });

    it('ignores a second pick while the first is being read', async () => {
      const user = userEvent.setup();
      await openFolderStep(user);
      const first = dicomSeries(25, FOLDER);
      const { release } = holdMarkerReads(first);
      await user.upload(fileInput(), first);
      await screen.findByText('Reading the folder…');
      const second = dicomSeries(30, 'Second');
      const held = holdMarkerReads(second);
      await user.upload(fileInput(), second);
      expect(held.reads.started).toBe(0);
      release();
      held.release();

      const row = await screen.findByTestId('picked-folder');
      expect(row).toHaveTextContent(FOLDER);
      expect(row).toHaveTextContent('25 DICOM files');
      expect(held.reads.started).toBe(0);
    });

    it('clears the pick when the mode changes', async () => {
      const user = userEvent.setup();
      await openFolderStep(user);
      await user.upload(fileInput(), dicomSeries(25, FOLDER));
      await screen.findByTestId('picked-folder');
      await user.click(screen.getByText('File', { selector: '.ant-segmented-item-label' }));
      expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
      expect(uploadButton()).toBeDisabled();
    });
  });

  it('drops a folder that is still being read when the mode changes', async () => {
    const recorded = backend();
    const user = userEvent.setup();
    await openFolderStep(user);
    const files = dicomSeries(25, FOLDER);
    const { release, reads } = holdMarkerReads(files);
    await user.upload(fileInput(), files);
    await screen.findByText('Reading the folder…');
    await waitFor(() => expect(reads.started).toBeGreaterThan(0));

    await user.click(screen.getByText('File', { selector: '.ant-segmented-item-label' }));
    release();
    await waitFor(() => expect(reads.finished).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(reads.finished).toBeLessThan(files.length);
    expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
    expect(screen.queryByText('Reading the folder…')).not.toBeInTheDocument();
    expect(uploadButton()).toBeDisabled();
    expect(recorded.initCalls).toBe(0);
  });

  it('sends one archive that carries neither the folder name nor a file name', async () => {
    const recorded = backend();
    const user = userEvent.setup();
    await openFolderStep(user);
    await user.upload(fileInput(), dicomSeries(25, FOLDER));
    await screen.findByTestId('picked-folder');
    await user.click(uploadButton());

    expect(
      await screen.findByText('CT volume is ready', {}, { timeout: 8000 }),
    ).toBeInTheDocument();

    const init = recorded.init;
    expect(init?.files).toHaveLength(1);
    expect(init?.files[0]?.name).toBe('dicom-series.zip');
    expect(init?.files[0]?.contentType).toBe('application/zip');
    expect(init).toMatchObject({ modalityHint: 'CT', bodyPartHint: 'ABDOMEN' });
    expect(JSON.stringify(init)).not.toContain('leak-check');
    expect(JSON.stringify(init)).not.toContain(FOLDER);

    const put = recorded.putBody;
    expect(put).not.toBeNull();
    if (!put) return;
    expect(Array.from(put.subarray(0, 4))).toEqual([0x50, 0x4b, 3, 4]);
    expect(put.length).toBe(init?.files[0]?.size);
    const archive = readZip(put);
    expect(archive.entryCount).toBe(25);
    expect(archive.entries[0]?.name).toBe('00001.dcm');
    expect(new TextDecoder('latin1').decode(put)).not.toContain('leak-check');
    expect(recorded.completeCalls).toBe(1);
    expect(screen.getByRole('button', { name: /Open viewer/ })).toBeInTheDocument();
  });

  it('stops before the session is started when Cancel is pressed while packing', async () => {
    const recorded = backend();
    const user = userEvent.setup();
    await openFolderStep(user);
    const files = dicomSeries(25, FOLDER);
    // The marker is read at once; the checksum pass waits until the test lets it go.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const file of files) {
      const slice = file.slice.bind(file);
      file.slice = (start?: number, end?: number, type?: string) => {
        const piece = slice(start, end, type);
        if (start !== 0) return piece;
        const read = piece.arrayBuffer.bind(piece);
        piece.arrayBuffer = async () => {
          await gate;
          return read();
        };
        return piece;
      };
    }
    await user.upload(fileInput(), files);
    await screen.findByTestId('picked-folder');
    await user.click(uploadButton());

    expect(await screen.findByText('Packing the folder…')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Packing progress' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel upload' }));
    release();

    expect(await screen.findByTestId('picked-folder')).toHaveTextContent(FOLDER);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(recorded.initCalls).toBe(0);
  });

  it('shows a file that cannot be read while packing and offers another folder', async () => {
    backend();
    const user = userEvent.setup();
    await openFolderStep(user);
    const files = dicomSeries(25, FOLDER);
    const broken = files[3];
    if (!broken) throw new Error('fixture');
    const slice = broken.slice.bind(broken);
    broken.slice = (start?: number, end?: number, type?: string) => {
      const piece = slice(start, end, type);
      if (start === 0) {
        piece.arrayBuffer = () => Promise.reject(new DOMException('moved', 'NotFoundError'));
      }
      return piece;
    };
    await user.upload(fileInput(), files);
    await screen.findByTestId('picked-folder');
    await user.click(uploadButton());

    expect(
      await screen.findByText('A file in the folder could not be read. Choose the folder again.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Choose another folder' }));
    expect(await screen.findByRole('radio', { name: 'Folder' })).toBeChecked();
    expect(screen.queryByTestId('picked-folder')).not.toBeInTheDocument();
  });
});

describe('UploadWizardPage, folder dropped in file mode', () => {
  beforeEach(() => {
    useAuthStore.getState().setSession(tokens('acc', 'ref'));
    backend();
  });

  it('says where to choose a folder instead of calling it the wrong type', async () => {
    backend();
    const user = userEvent.setup();
    await openStep(user);
    const zone = document.querySelector<HTMLElement>('.ant-upload-drag');
    if (!zone) throw new Error('drop zone not found');
    const folderItem = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) };
    fireEvent.drop(zone, {
      dataTransfer: { items: [folderItem], files: [new File([], 'Series')] },
    });

    expect(await screen.findByText('To upload a folder, choose Folder above.')).toBeInTheDocument();
    expect(screen.queryByText(/Only PNG\/JPG images/)).not.toBeInTheDocument();
  });

  it('clears that message when a file is picked next', async () => {
    const user = userEvent.setup();
    await openStep(user);
    const zone = document.querySelector<HTMLElement>('.ant-upload-drag');
    if (!zone) throw new Error('drop zone not found');
    const folderItem = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) };
    fireEvent.drop(zone, {
      dataTransfer: { items: [folderItem], files: [new File([], 'Series')] },
    });
    await screen.findByText('To upload a folder, choose Folder above.');

    await user.upload(
      fileInput(),
      new File([new Uint8Array(600)], 'chest.png', { type: 'image/png' }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText('To upload a folder, choose Folder above.'),
      ).not.toBeInTheDocument(),
    );
  });
});
