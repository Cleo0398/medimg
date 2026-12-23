import { crc32 as nodeCrc32 } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { readZipBlob } from '@/test/zipReader';
import { blobCrc32, crc32, storedZip, storedZipSize, type ZipEntry } from './storedZip';

const bytes = (text: string) => new TextEncoder().encode(text);

function entry(name: string, body: Uint8Array<ArrayBuffer>): ZipEntry {
  return { name, data: new Blob([body]), crc32: nodeCrc32(body) };
}

describe('crc32', () => {
  it('matches the reference on empty input, the check string and random bytes', () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(bytes('123456789'))).toBe(0xcbf43926);
    const random = new Uint8Array(randomBytes(1024 * 1024));
    expect(crc32(random)).toBe(nodeCrc32(random));
  });

  it('gives the same result when fed in pieces', () => {
    const random = new Uint8Array(randomBytes(100_003));
    let crc = 0;
    for (let at = 0; at < random.length; at += 7919) {
      crc = crc32(random.subarray(at, at + 7919), crc);
    }
    expect(crc).toBe(nodeCrc32(random));
  });
});

describe('blobCrc32', () => {
  it('equals the CRC of the whole and reads one chunk at a time', async () => {
    const random = new Uint8Array(randomBytes(10 * 1024 * 1024));
    const blob = new Blob([random]);
    const slice = vi.spyOn(blob, 'slice');
    let reading = 0;
    let most = 0;
    slice.mockImplementation((start, end, type) => {
      const piece = Blob.prototype.slice.call(blob, start, end, type);
      const read = piece.arrayBuffer.bind(piece);
      piece.arrayBuffer = async () => {
        reading += 1;
        most = Math.max(most, reading);
        try {
          return await read();
        } finally {
          reading -= 1;
        }
      };
      return piece;
    });

    expect(await blobCrc32(blob, undefined, 1024 * 1024)).toBe(nodeCrc32(random));
    expect(slice).toHaveBeenCalledTimes(10);
    expect(most).toBe(1);
  });

  it('stops between chunks when the signal aborts', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(blobCrc32(new Blob([new Uint8Array(10)]), abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('storedZip', () => {
  it('reads back with every name, size, method, offset and body', async () => {
    const bodies = [bytes('first'), new Uint8Array(randomBytes(1000)), new Uint8Array(0)];
    const names = ['00001.dcm', '00002.dcm', '00003.dcm'];
    const zip = storedZip(bodies.map((b, i) => entry(names[i] ?? '', b)));
    const read = await readZipBlob(zip);

    expect(read.entryCount).toBe(3);
    let offset = 0;
    read.entries.forEach((e, i) => {
      expect(e.name).toBe(names[i]);
      expect(e.size).toBe(bodies[i]?.length);
      expect(e.compressedSize).toBe(e.size);
      expect(e.method).toBe(0);
      expect(e.flags).toBe(0);
      expect(e.externalAttributes).toBe(0);
      expect(e.versionMadeBy >> 8).toBe(0);
      expect(e.localOffset).toBe(offset);
      expect(Array.from(e.body)).toEqual(Array.from(bodies[i] ?? []));
      expect(e.crc32).toBe(nodeCrc32(bodies[i] ?? new Uint8Array(0)));
      offset += 30 + names[i]!.length + e.size;
    });
    expect(read.centralOffset).toBe(offset);
  });

  it('has the size storedZipSize announces, for 0, 1 and 2,000 entries', () => {
    for (const count of [0, 1, 2000]) {
      const entries = Array.from({ length: count }, (_, i) =>
        entry(`${String(i + 1).padStart(5, '0')}.dcm`, new Uint8Array(i % 7)),
      );
      const blob = storedZip(entries);
      expect(blob.size).toBe(
        storedZipSize(entries.map((e) => ({ name: e.name, size: e.data.size }))),
      );
    }
  });

  it('starts with a local header, ends with a 22-byte end record, no ZIP64 record', async () => {
    const zip = storedZip([entry('00001.dcm', bytes('abc'))]);
    const all = new Uint8Array(await zip.arrayBuffer());
    expect(Array.from(all.subarray(0, 4))).toEqual([0x50, 0x4b, 3, 4]);
    expect(Array.from(all.subarray(all.length - 22, all.length - 18))).toEqual([0x50, 0x4b, 5, 6]);
    const text = new TextDecoder('latin1').decode(all);
    expect(text).not.toContain('PK\u0006\u0006');
    expect(text).not.toContain('PK\u0006\u0007');
  });

  it('refers to the entries instead of copying them', () => {
    const file = new File([new Uint8Array(1000)], 'a.dcm');
    const read = vi.spyOn(file, 'arrayBuffer');
    storedZip([{ name: '00001.dcm', data: file, crc32: 0 }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses more than 65,535 entries', () => {
    const empty = new Blob([]);
    const entries = Array.from({ length: 65_536 }, () => ({ name: 'a', data: empty, crc32: 0 }));
    expect(() => storedZip(entries)).toThrow(RangeError);
  });
});
