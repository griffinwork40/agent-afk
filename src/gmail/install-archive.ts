/** Narrow readers for the pinned GoReleaser assets. Never materialize archive paths. */
import { gunzipSync, inflateRawSync } from 'node:zlib';

const maxOutputLength = 96 * 1024 * 1024;

function requireValid(ok: boolean): void {
  if (!ok) throw new Error('Unexpected gog release archive');
}

/** Read only the literal top-level regular file; never follow links or apply metadata. */
export function extractGogTar(archive: Buffer): Buffer {
  const tar = gunzipSync(archive, { maxOutputLength });
  let result: Buffer | undefined;
  for (let pos = 0; pos + 512 <= tar.length;) {
    const header = tar.subarray(pos, pos + 512);
    if (header[0] === 0) break;
    const field = header.toString('latin1', 124, 136).replace(/[\0 ]+$/, '').trimStart();
    requireValid(/^[0-7]+$/.test(field));
    const size = Number.parseInt(field, 8);
    const start = pos + 512;
    requireValid(start + size <= tar.length);
    const type = header[156];
    // No PAX/GNU path overrides, links, devices or sparse entries.
    requireValid(type === 0 || type === 48);
    if (header.toString('latin1', 0, 4) === 'gog\0') {
      requireValid(header[345] === 0 && size > 0 && result === undefined);
      result = tar.subarray(start, start + size);
    }
    pos = start + Math.ceil(size / 512) * 512;
  }
  if (!result) throw new Error('Missing gog in release archive');
  return result;
}

/** Single-entry, non-ZIP64, no comment. Go uses data descriptors, so sizes
 * come from the central directory, not the streaming local header. */
export function extractGogZip(zip: Buffer): Buffer {
  const end = zip.length - 22;
  requireValid(end >= 0 && zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt16LE(end + 20) === 0);
  const cd = zip.readUInt32LE(end + 16);
  requireValid(zip.readUInt16LE(end + 10) === 1 && cd + 46 <= end && zip.readUInt32LE(cd) === 0x02014b50);
  const mode = zip.readUInt16LE(cd + 40) & 0xf000;
  requireValid((mode === 0 || mode === 0x8000) && !(zip[cd + 38]! & 0x10));
  const method = zip.readUInt16LE(cd + 10);
  const compressed = zip.readUInt32LE(cd + 20);
  const size = zip.readUInt32LE(cd + 24);
  requireValid(size > 0 && size <= maxOutputLength && (method === 8 || method === 0));
  requireValid(zip.readUInt32LE(cd + 42) === 0 && zip.readUInt32LE(0) === 0x04034b50);
  requireValid(zip.readUInt16LE(8) === method && !(zip.readUInt16LE(6) & 1));
  const name = 'gog.exe';
  requireValid(zip.readUInt16LE(cd + 28) === name.length && zip.readUInt16LE(26) === name.length);
  requireValid(zip.toString('latin1', cd + 46, cd + 46 + name.length) === name);
  requireValid(zip.toString('latin1', 30, 30 + name.length) === name);
  const start = 30 + name.length + zip.readUInt16LE(28);
  requireValid(start + compressed <= cd);
  const data = zip.subarray(start, start + compressed);
  const binary = method === 8 ? inflateRawSync(data, { maxOutputLength: size }) : data;
  requireValid(binary.length === size);
  return binary;
}
