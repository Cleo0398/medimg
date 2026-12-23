/**
 * A ZIP writer for archives whose entries are stored, not compressed. It imports nothing from the
 * app.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) of `bytes`, continuing from `crc` (0 to start). */
export function crc32(bytes: Uint8Array, crc = 0): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export const CRC_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * CRC-32 of a whole Blob, read in chunks of `chunkBytes` so that one chunk at a time is in memory;
 * `signal` stops it between chunks.
 */
export async function blobCrc32(
  blob: Blob,
  signal?: AbortSignal,
  chunkBytes = CRC_CHUNK_BYTES,
): Promise<number> {
  let crc = 0;
  for (let offset = 0; offset < blob.size; offset += chunkBytes) {
    signal?.throwIfAborted();
    const chunk = await blob.slice(offset, offset + chunkBytes).arrayBuffer();
    crc = crc32(new Uint8Array(chunk), crc);
  }
  signal?.throwIfAborted();
  return crc;
}

export interface ZipEntry {
  /** ASCII path inside the archive. */
  name: string;
  data: Blob;
  crc32: number;
}

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const MAX_ENTRIES = 0xffff;
const MAX_ARCHIVE_BYTES = 0xffffffff;
/** 1980-01-01 00:00, so that the same files always give the same bytes. */
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
/** Version 2.0, MS-DOS host: the external attributes stay 0 and mark no symlink. */
const VERSION = 20;

/** Size in bytes of the archive `storedZip` would build from entries with these names and sizes. */
export function storedZipSize(entries: readonly { name: string; size: number }[]): number {
  let total = END_RECORD_BYTES;
  for (const entry of entries) {
    total += LOCAL_HEADER_BYTES + CENTRAL_HEADER_BYTES + 2 * entry.name.length + entry.size;
  }
  return total;
}

function asciiBytes(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(text.length));
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0x7f;
  return out;
}

function record(size: number): { bytes: Uint8Array<ArrayBuffer>; view: DataView } {
  const bytes = new Uint8Array(new ArrayBuffer(size));
  return { bytes, view: new DataView(bytes.buffer) };
}

/** A ZIP with every entry stored, no compression; the entries' Blobs are referenced, not copied. */
export function storedZip(entries: readonly ZipEntry[]): Blob {
  if (entries.length > MAX_ENTRIES) throw new RangeError('too many entries for a ZIP');
  const total = storedZipSize(entries.map((e) => ({ name: e.name, size: e.data.size })));
  if (total > MAX_ARCHIVE_BYTES) throw new RangeError('the archive is too large for a ZIP');

  const parts: BlobPart[] = [];
  const central: BlobPart[] = [];
  let offset = 0;
  let centralBytes = 0;

  for (const entry of entries) {
    const name = asciiBytes(entry.name);
    const size = entry.data.size;

    const local = record(LOCAL_HEADER_BYTES);
    local.view.setUint32(0, 0x04034b50, true);
    local.view.setUint16(4, VERSION, true);
    local.view.setUint16(6, 0, true);
    local.view.setUint16(8, 0, true);
    local.view.setUint16(10, DOS_TIME, true);
    local.view.setUint16(12, DOS_DATE, true);
    local.view.setUint32(14, entry.crc32, true);
    local.view.setUint32(18, size, true);
    local.view.setUint32(22, size, true);
    local.view.setUint16(26, name.length, true);
    local.view.setUint16(28, 0, true);
    parts.push(local.bytes, name, entry.data);

    const header = record(CENTRAL_HEADER_BYTES);
    header.view.setUint32(0, 0x02014b50, true);
    header.view.setUint16(4, VERSION, true);
    header.view.setUint16(6, VERSION, true);
    header.view.setUint16(8, 0, true);
    header.view.setUint16(10, 0, true);
    header.view.setUint16(12, DOS_TIME, true);
    header.view.setUint16(14, DOS_DATE, true);
    header.view.setUint32(16, entry.crc32, true);
    header.view.setUint32(20, size, true);
    header.view.setUint32(24, size, true);
    header.view.setUint16(28, name.length, true);
    header.view.setUint32(42, offset, true);
    central.push(header.bytes, name);
    centralBytes += CENTRAL_HEADER_BYTES + name.length;

    offset += LOCAL_HEADER_BYTES + name.length + size;
  }

  const end = record(END_RECORD_BYTES);
  end.view.setUint32(0, 0x06054b50, true);
  end.view.setUint16(8, entries.length, true);
  end.view.setUint16(10, entries.length, true);
  end.view.setUint32(12, centralBytes, true);
  end.view.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.bytes], { type: 'application/zip' });
}
