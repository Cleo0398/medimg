import { formatBytes, formatNumber } from '@/shared/lib/format';
import { MAX_UPLOAD_BYTES } from './fileValidation';
import { blobCrc32, storedZip, storedZipSize } from './storedZip';

/** The ingest worker reads at most this many entries from one archive. */
export const MAX_FOLDER_FILES = 2000;
/** A volume needs at least this many slices. */
export const MIN_FOLDER_SLICES = 20;
/** The name of the archive sent to the server; a folder's own name never leaves the browser. */
export const FOLDER_ARCHIVE_NAME = 'dicom-series.zip';

export type FolderProblem =
  | 'noFolderPath'
  | 'looseFiles'
  | 'empty'
  | 'noDicom'
  | 'tooFewSlices'
  | 'tooMany'
  | 'tooLarge'
  | 'severalFolders';

export interface DicomFolder {
  /** The name of the picked folder, for the page only. */
  name: string;
  /** The files with the DICOM marker, in natural order of their path in the folder. */
  dicom: File[];
  /** Regular files left out because they have no DICOM marker. */
  other: number;
  /** Size of the archive that would be sent. */
  zipBytes: number;
}

export type FolderRead =
  | { ok: true; folder: DicomFolder }
  | { ok: false; problem: FolderProblem; count?: number; bytes?: number };

const collator = new Intl.Collator('en', { numeric: true });

function relativePath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
}

/** Hidden files and the folder macOS adds to archives are not part of a series. */
function isClutter(path: string): boolean {
  return path.split('/').some((segment) => segment.startsWith('.') || segment === '__MACOSX');
}

function entryName(index: number): string {
  return `${String(index + 1).padStart(5, '0')}.dcm`;
}

async function hasDicomMarker(file: File): Promise<boolean> {
  if (file.size < 132) return false;
  const head = new Uint8Array(await file.slice(128, 132).arrayBuffer());
  return head[0] === 0x44 && head[1] === 0x49 && head[2] === 0x43 && head[3] === 0x4d;
}

/**
 * Sorts picked files into DICOM and other: clutter is dropped, the rest is judged by `DICM` at
 * byte 128. The limits of the server and the ingest worker are checked here, before anything is
 * sent. An aborted signal stops the reading between files and throws its reason.
 */
export async function readDicomFolder(
  files: readonly File[],
  signal?: AbortSignal,
): Promise<FolderRead> {
  // No path at all: the browser cannot pick folders. Paths without a folder in them: the files
  // themselves were dropped, not the folder that holds them.
  if (files.length > 0 && files.every((f) => relativePath(f) === '')) {
    return { ok: false, problem: 'noFolderPath' };
  }
  if (files.length > 0 && files.every((f) => !relativePath(f).includes('/'))) {
    return { ok: false, problem: 'looseFiles' };
  }
  const kept = files.filter((f) => !isClutter(relativePath(f)));
  if (kept.length === 0) return { ok: false, problem: 'empty' };
  const tops = new Set(kept.map((f) => relativePath(f).split('/')[0] ?? ''));
  if (tops.size > 1) return { ok: false, problem: 'severalFolders' };

  const dicom: File[] = [];
  let other = 0;
  for (const file of kept) {
    signal?.throwIfAborted();
    if (await hasDicomMarker(file)) dicom.push(file);
    else other += 1;
  }
  if (dicom.length === 0) return { ok: false, problem: 'noDicom' };
  if (dicom.length < MIN_FOLDER_SLICES) {
    return { ok: false, problem: 'tooFewSlices', count: dicom.length };
  }
  if (dicom.length > MAX_FOLDER_FILES) {
    return { ok: false, problem: 'tooMany', count: dicom.length };
  }
  signal?.throwIfAborted();
  dicom.sort((a, b) => collator.compare(relativePath(a), relativePath(b)));
  const zipBytes = storedZipSize(dicom.map((f, i) => ({ name: entryName(i), size: f.size })));
  if (zipBytes > MAX_UPLOAD_BYTES.volume)
    return { ok: false, problem: 'tooLarge', bytes: zipBytes };
  return { ok: true, folder: { name: [...tops][0] ?? '', dicom, other, zipBytes } };
}

/**
 * The archive to upload: `dicom-series.zip` with the entries `00001.dcm`, … and their CRC-32. The
 * entries refer to the picked files; each file is read once, in chunks, for its checksum.
 */
export async function packDicomFolder(
  folder: DicomFolder,
  onFile: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<File> {
  const entries = [];
  for (const [index, file] of folder.dicom.entries()) {
    signal.throwIfAborted();
    entries.push({ name: entryName(index), data: file, crc32: await blobCrc32(file, signal) });
    onFile(index + 1, folder.dicom.length);
  }
  signal.throwIfAborted();
  return new File([storedZip(entries)], FOLDER_ARCHIVE_NAME, { type: 'application/zip' });
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * The size that was compared with the limit, as text. When it would read the same as the limit,
 * it gets decimals until the two differ, so a message never says "500 MB; at most 500 MB".
 */
export function sizeComparedWith(bytes: number, limit: number, language: string): string {
  const text = formatBytes(bytes, language);
  if (text !== formatBytes(limit, language)) return text;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const scaled = limit / 1024 ** unit;
  for (let digits = 1; digits <= 6; digits += 1) {
    if (Number(value.toFixed(digits)) !== Number(scaled.toFixed(digits))) {
      return `${formatNumber(value, language, digits, digits)} ${UNITS[unit]}`;
    }
  }
  return text;
}
