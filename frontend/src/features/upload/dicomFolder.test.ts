import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { dicomSlice as slice, LEAK_CHECK_FOLDER, pathFile as at } from '@/test/dicomSeries';
import { readZipBlob } from '@/test/zipReader';
import {
  FOLDER_ARCHIVE_NAME,
  packDicomFolder,
  readDicomFolder,
  sizeComparedWith,
} from './dicomFolder';
import { MAX_UPLOAD_BYTES } from './fileValidation';
import { storedZipSize } from './storedZip';

function series(count: number, folder = 'Series'): File[] {
  return Array.from({ length: count }, (_, i) => slice(`${folder}/img${i + 1}`));
}

const paths = (files: File[]) =>
  files.map((f) => (f as File & { webkitRelativePath: string }).webkitRelativePath);

describe('readDicomFolder', () => {
  it('takes slices from the folder and its subfolders in natural order of their path', async () => {
    const files = [
      ...series(10).slice(0, 9),
      slice('Series/img10'),
      slice('Series/sub/img2'),
      slice('Series/sub/img10'),
      ...Array.from({ length: 12 }, (_, i) => slice(`Series/sub/deep/s${i}`)),
    ];
    const read = await readDicomFolder([...files].reverse());
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.folder.name).toBe('Series');
    expect(read.folder.other).toBe(0);
    const order = paths(read.folder.dicom);
    expect(order.indexOf('Series/img2')).toBeLessThan(order.indexOf('Series/img10'));
    expect(order.indexOf('Series/sub/img2')).toBeLessThan(order.indexOf('Series/sub/img10'));
    expect(order).toHaveLength(files.length);
  });

  it('drops clutter silently and counts the other files that are left out', async () => {
    const read = await readDicomFolder([
      ...series(25),
      at('Series/.DS_Store', [new Uint8Array(900)]),
      at('Series/__MACOSX/._img1', [new Uint8Array(900)]),
      at('Series/readme.txt', ['plain text, long enough to pass the preamble '.repeat(10)]),
      at('Series/short', [new Uint8Array(100)]),
    ]);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.folder.dicom).toHaveLength(25);
    expect(read.folder.other).toBe(2);
  });

  it('leaves out a file with a marker that is not at byte 128', async () => {
    const marker = new Uint8Array(600);
    marker.set([0x44, 0x49, 0x43, 0x4d], 127);
    const read = await readDicomFolder([...series(25), at('Series/odd', [marker])]);
    expect(read.ok && read.folder.other).toBe(1);
  });

  describe('stopping', () => {
    it('throws the reason of an aborted signal between two files', async () => {
      const abort = new AbortController();
      const files = series(25);
      let reads = 0;
      for (const file of files) {
        const original = file.slice.bind(file);
        file.slice = (start?: number, end?: number, type?: string) => {
          reads += 1;
          if (reads === 3) abort.abort();
          return original(start, end, type);
        };
      }
      await expect(readDicomFolder(files, abort.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(reads).toBe(3);
    });
  });

  describe('problems', () => {
    it('reports a pick without folder paths', async () => {
      const loose = [
        new File([new Uint8Array(600)], 'a.dcm'),
        new File([new Uint8Array(600)], 'b'),
      ];
      expect(await readDicomFolder(loose)).toEqual({ ok: false, problem: 'noFolderPath' });
    });

    it('reports files that sit directly in the pick, with no folder around them', async () => {
      const flat = [slice('a.dcm'), slice('b.dcm')];
      expect(await readDicomFolder(flat)).toEqual({ ok: false, problem: 'looseFiles' });
    });

    it('reports loose files next to a folder as several folders', async () => {
      const mixed = [...series(25), slice('img-outside')];
      expect(await readDicomFolder(mixed)).toEqual({ ok: false, problem: 'severalFolders' });
    });

    it('reports an empty folder, also when only clutter is in it', async () => {
      expect(await readDicomFolder([])).toEqual({ ok: false, problem: 'empty' });
      const clutter = [at('Series/.DS_Store', [new Uint8Array(10)])];
      expect(await readDicomFolder(clutter)).toEqual({ ok: false, problem: 'empty' });
    });

    it('reports a folder without a DICOM file', async () => {
      const text = [at('Series/a.txt', [new Uint8Array(600)]), at('Series/b.pdf', ['x'])];
      expect(await readDicomFolder(text)).toEqual({ ok: false, problem: 'noDicom' });
    });

    it('reports fewer slices than a volume needs, and accepts exactly enough', async () => {
      expect(await readDicomFolder(series(19))).toEqual({
        ok: false,
        problem: 'tooFewSlices',
        count: 19,
      });
      expect((await readDicomFolder(series(20))).ok).toBe(true);
    });

    it('reports more files than the archive may hold, and accepts exactly the limit', async () => {
      const small = (n: number) =>
        Array.from({ length: n }, (_, i) => {
          const bytes = new Uint8Array(136);
          bytes.set([0x44, 0x49, 0x43, 0x4d], 128);
          return at(`Series/i${i}`, [bytes]);
        });
      expect(await readDicomFolder(small(2001))).toEqual({
        ok: false,
        problem: 'tooMany',
        count: 2001,
      });
      expect((await readDicomFolder(small(2000))).ok).toBe(true);
    });

    it('reports an archive over the limit with the size that was compared', async () => {
      const overshoot = 40_000;
      const count = 25;
      const names = Array.from({ length: count }, (_, i) => ({
        name: `${String(i + 1).padStart(5, '0')}.dcm`,
        size: 0,
      }));
      const each = Math.ceil((MAX_UPLOAD_BYTES.volume + overshoot - storedZipSize(names)) / count);
      const big = Array.from({ length: count }, (_, i) => {
        const bytes = new Uint8Array(140);
        bytes.set([0x44, 0x49, 0x43, 0x4d], 128);
        return at(`Series/i${i}`, [bytes], each);
      });
      const read = await readDicomFolder(big);
      expect(read.ok).toBe(false);
      if (read.ok || read.problem !== 'tooLarge') throw new Error('expected tooLarge');
      expect(read.bytes).toBe(storedZipSize(names.map((n) => ({ ...n, size: each }))));
      expect(read.bytes).toBeGreaterThan(MAX_UPLOAD_BYTES.volume);
    });

    it('reports several folders at once', async () => {
      const read = await readDicomFolder([...series(25), ...series(25, 'Other')]);
      expect(read).toEqual({ ok: false, problem: 'severalFolders' });
    });
  });
});

describe('packDicomFolder', () => {
  it('names the archive without the folder name, and keeps file names out of it', async () => {
    const read = await readDicomFolder(series(25, LEAK_CHECK_FOLDER));
    if (!read.ok) throw new Error('expected a folder');
    const file = await packDicomFolder(read.folder, () => undefined, new AbortController().signal);

    expect(file.name).toBe(FOLDER_ARCHIVE_NAME);
    expect(file.name).toBe('dicom-series.zip');
    expect(file.type).toBe('application/zip');
    expect(file.size).toBe(read.folder.zipBytes);

    const archive = await readZipBlob(file);
    expect(archive.entries.map((e) => e.name)).toEqual(
      Array.from({ length: 25 }, (_, i) => `${String(i + 1).padStart(5, '0')}.dcm`),
    );
    archive.entries.forEach((e, i) => {
      const body = e.body;
      expect(body.length).toBe(600);
      expect(e.crc32).toBe(nodeCrc32(body));
      expect(e.method).toBe(0);
      expect(read.folder.dicom[i]?.size).toBe(600);
    });
    const raw = new TextDecoder('latin1').decode(await file.arrayBuffer());
    expect(raw).not.toContain(LEAK_CHECK_FOLDER);
    expect(raw).not.toContain('leak-check');
    expect(raw).not.toContain('img1');
  });

  it('does not send a long folder name either', async () => {
    const read = await readDicomFolder(series(25, 'N'.repeat(300)));
    if (!read.ok) throw new Error('expected a folder');
    const file = await packDicomFolder(read.folder, () => undefined, new AbortController().signal);
    expect(read.folder.name).toHaveLength(300);
    expect(file.name).toBe('dicom-series.zip');
  });

  it('reports the progress per file', async () => {
    const read = await readDicomFolder(series(22));
    if (!read.ok) throw new Error('expected a folder');
    const seen: Array<[number, number]> = [];
    await packDicomFolder(
      read.folder,
      (done, total) => seen.push([done, total]),
      new AbortController().signal,
    );
    expect(seen).toHaveLength(22);
    expect(seen[0]).toEqual([1, 22]);
    expect(seen.at(-1)).toEqual([22, 22]);
  });

  it('stops with an AbortError when it is aborted between files', async () => {
    const read = await readDicomFolder(series(25));
    if (!read.ok) throw new Error('expected a folder');
    const abort = new AbortController();
    const packing = packDicomFolder(
      read.folder,
      (done) => {
        if (done === 3) abort.abort();
      },
      abort.signal,
    );
    await expect(packing).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('sizeComparedWith', () => {
  const limit = MAX_UPLOAD_BYTES.volume;

  it('writes a size that differs from the limit as the page does', () => {
    expect(sizeComparedWith(limit * 1.2, limit, 'en')).toBe('600 MB');
  });

  it('adds decimals when the size would read like the limit', () => {
    expect(sizeComparedWith(limit + 40_000, limit, 'en')).toBe('500.04 MB');
    expect(sizeComparedWith(limit + 40_000, limit, 'vi')).toBe('500,04 MB');
    expect(sizeComparedWith(limit + 40_000, limit, 'en')).not.toBe('500 MB');
  });
});
