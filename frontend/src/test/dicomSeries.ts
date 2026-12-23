/** Synthetic DICOM files for the folder upload: a preamble, the marker and filler. */

/** A neutral folder name for checks that a folder's name never leaves the browser. */
export const LEAK_CHECK_FOLDER = 'leak-check-folder-7f3a';

/** A file at a folder path, set the way the upload component sets it. */
export function pathFile(path: string, body: BlobPart[], size?: number): File {
  const file = new File(body, path.split('/').pop() ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

/** A slice of 600 bytes at `path`: 128 zero bytes, `DICM`, then filler. */
export function dicomSlice(path: string, length = 600): File {
  const bytes = new Uint8Array(length).fill(7);
  bytes.fill(0, 0, 128);
  bytes.set([0x44, 0x49, 0x43, 0x4d], 128);
  return pathFile(path, [bytes]);
}

/** `count` slices in `folder`, the last third of them in a subfolder. */
export function dicomSeries(count: number, folder = 'Series'): File[] {
  const split = Math.floor((count * 2) / 3);
  return Array.from({ length: count }, (_, i) =>
    dicomSlice(i < split ? `${folder}/img${i + 1}` : `${folder}/sub/img${i + 1}`),
  );
}
