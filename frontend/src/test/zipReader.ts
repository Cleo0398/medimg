/** Reads back an archive made by `storedZip`: end record, central directory, local headers. */

export interface ReadEntry {
  name: string;
  method: number;
  flags: number;
  externalAttributes: number;
  versionMadeBy: number;
  crc32: number;
  size: number;
  compressedSize: number;
  localOffset: number;
  body: Uint8Array;
}

export interface ReadArchive {
  entryCount: number;
  centralOffset: number;
  centralSize: number;
  entries: ReadEntry[];
}

export function readZip(bytes: Uint8Array): ReadArchive {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  if (view.getUint32(end, true) !== 0x06054b50) throw new Error('no end record');
  const entryCount = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  const entries: ReadEntry[] = [];
  let at = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('bad central header');
    const nameLength = view.getUint16(at + 28, true);
    const localOffset = view.getUint32(at + 42, true);
    const size = view.getUint32(at + 24, true);
    const nameStart = at + 46;
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLength));
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('bad local header');
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const bodyStart = localOffset + 30 + localNameLength + localExtraLength;
    entries.push({
      name,
      method: view.getUint16(at + 10, true),
      flags: view.getUint16(at + 8, true),
      externalAttributes: view.getUint32(at + 38, true),
      versionMadeBy: view.getUint16(at + 4, true),
      crc32: view.getUint32(at + 16, true),
      size,
      compressedSize: view.getUint32(at + 20, true),
      localOffset,
      body: bytes.subarray(bodyStart, bodyStart + size),
    });
    at = nameStart + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return { entryCount, centralOffset, centralSize, entries };
}

export async function readZipBlob(blob: Blob): Promise<ReadArchive> {
  return readZip(new Uint8Array(await blob.arrayBuffer()));
}
