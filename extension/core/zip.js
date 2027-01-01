// @ts-check
/**
 * A small, dependency-free ZIP reader.
 *
 * It only ever reads the parts of the archive it needs (`Blob.slice`) and
 * inflates entries with the platform's own `DecompressionStream`, so a
 * multi-gigabyte Takeout archive can be opened without loading it into memory
 * and without bundling a third-party library.
 *
 * Supported: stored and deflated entries, ZIP64, UTF-8 and CP437 file names.
 * Not supported (reported with a clear error): encryption and multi-disk sets.
 */

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
const LOCATOR_SIZE = 20;

/** Characters 0x80-0xFF of code page 437, the historical ZIP file-name encoding. */
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export class ZipError extends Error {
  /**
   * @param {string} code machine-readable reason, e.g. `not-zip`, `truncated`
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/** @type {Uint32Array | null} */
let crcTable = null;

/**
 * @param {Uint8Array} bytes
 * @returns {number} unsigned CRC-32
 */
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {Blob} blob
 * @param {number} start
 * @param {number} end
 */
async function readBytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} utf8
 */
function decodeName(bytes, utf8) {
  if (utf8) return new TextDecoder('utf-8').decode(bytes);
  try {
    // Plenty of tools write UTF-8 names without setting the flag.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    let out = '';
    for (const b of bytes) out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
    return out;
  }
}

/**
 * @param {number} date MS-DOS date
 * @param {number} time MS-DOS time
 */
function dosDateTime(date, time) {
  return new Date(
    ((date >> 9) & 0x7f) + 1980,
    ((date >> 5) & 0x0f) - 1,
    date & 0x1f,
    (time >> 11) & 0x1f,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  );
}

export class ZipEntry {
  /** @type {Blob} */
  #archive;
  /** @type {number} */
  #headerOffset;

  /**
   * @param {Blob} archive
   * @param {{ name: string, size: number, compressedSize: number, crc32: number, method: number,
   *   flags: number, headerOffset: number, lastModified: Date }} meta
   */
  constructor(archive, meta) {
    this.#archive = archive;
    this.#headerOffset = meta.headerOffset;
    /** Path inside the archive, always with `/` separators. */
    this.name = meta.name.replace(/\\/g, '/');
    /** Uncompressed size in bytes. */
    this.size = meta.size;
    this.compressedSize = meta.compressedSize;
    this.crc32 = meta.crc32;
    this.method = meta.method;
    this.encrypted = (meta.flags & 0x1) !== 0;
    this.isDirectory = this.name.endsWith('/');
    this.lastModified = meta.lastModified;
  }

  /**
   * Inflate the entry.
   * @param {{ type?: string, verify?: boolean }} [options] `type` sets the MIME type of the
   *   returned blob; `verify` (default `true`) checks the CRC-32 of the result.
   * @returns {Promise<Blob>}
   */
  async blob({ type = '', verify = true } = {}) {
    if (this.encrypted) throw new ZipError('encrypted', `"${this.name}" is password-protected`);
    if (this.method !== 0 && this.method !== 8) {
      throw new ZipError('unsupported-method', `"${this.name}" uses an unsupported compression method (${this.method})`);
    }

    const header = await readBytes(this.#archive, this.#headerOffset, this.#headerOffset + 30);
    if (header.length < 30 || new DataView(header.buffer).getUint32(0, true) !== SIG_LOCAL) {
      throw new ZipError('corrupt', `"${this.name}" has a damaged header`);
    }
    const view = new DataView(header.buffer);
    const dataStart = this.#headerOffset + 30 + view.getUint16(26, true) + view.getUint16(28, true);
    const dataEnd = dataStart + this.compressedSize;
    if (dataEnd > this.#archive.size) throw new ZipError('truncated', `"${this.name}" is cut off - the archive is incomplete`);

    const raw = this.#archive.slice(dataStart, dataEnd);
    /** @type {Uint8Array} */
    let bytes;
    if (this.method === 0) {
      bytes = new Uint8Array(await raw.arrayBuffer());
    } else {
      try {
        const inflated = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
        bytes = new Uint8Array(await new Response(inflated).arrayBuffer());
      } catch {
        throw new ZipError('corrupt', `"${this.name}" could not be decompressed`);
      }
    }
    if (bytes.length !== this.size) throw new ZipError('corrupt', `"${this.name}" has an unexpected size`);
    if (verify && crc32(bytes) !== this.crc32) throw new ZipError('corrupt', `"${this.name}" failed its integrity check`);
    return new Blob([bytes], { type });
  }

  /** @returns {Promise<string>} the entry decoded as UTF-8 */
  async text() {
    return (await this.blob()).text();
  }
}

/**
 * Open a ZIP archive and list its entries. No entry data is read yet.
 * @param {Blob} blob
 * @returns {Promise<ZipEntry[]>} file and directory entries, in archive order
 */
export async function readZip(blob) {
  if (blob.size < EOCD_MIN) throw new ZipError('not-zip', 'This file is not a ZIP archive');

  const tailStart = Math.max(0, blob.size - (EOCD_MIN + MAX_COMMENT + LOCATOR_SIZE));
  const tail = await readBytes(blob, tailStart, blob.size);
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocd = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (view.getUint32(i, true) === SIG_EOCD && i + EOCD_MIN + view.getUint16(i + 20, true) <= tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    const head = await readBytes(blob, 0, 4);
    const startsLikeZip = head.length === 4 && new DataView(head.buffer).getUint32(0, true) === SIG_LOCAL;
    throw startsLikeZip
      ? new ZipError('truncated', 'This ZIP archive is incomplete - the download may have been interrupted')
      : new ZipError('not-zip', 'This file is not a ZIP archive');
  }

  const startDisk = view.getUint16(eocd + 6, true);
  let entryCount = view.getUint16(eocd + 10, true);
  let directorySize = view.getUint32(eocd + 12, true);
  let directoryOffset = view.getUint32(eocd + 16, true);
  let isZip64 = false;

  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = eocd - LOCATOR_SIZE;
    if (locator < 0 || view.getUint32(locator, true) !== SIG_EOCD64_LOCATOR) {
      throw new ZipError('corrupt', 'This ZIP archive has a damaged directory');
    }
    const recordOffset = Number(view.getBigUint64(locator + 8, true));
    const record = await readBytes(blob, recordOffset, recordOffset + 56);
    const rv = new DataView(record.buffer);
    if (record.length < 56 || rv.getUint32(0, true) !== SIG_EOCD64) {
      throw new ZipError('corrupt', 'This ZIP archive has a damaged directory');
    }
    entryCount = Number(rv.getBigUint64(32, true));
    directorySize = Number(rv.getBigUint64(40, true));
    directoryOffset = Number(rv.getBigUint64(48, true));
    isZip64 = true;
  } else if (startDisk !== 0) {
    throw new ZipError('multi-disk', 'Split (multi-disk) ZIP archives are not supported');
  }

  // Archives with data prepended (e.g. self-extracting ones) store offsets
  // relative to the start of the ZIP data, not of the file.
  const shift = isZip64 ? 0 : Math.max(0, tailStart + eocd - (directoryOffset + directorySize));
  const dirStart = directoryOffset + shift;
  if (dirStart + directorySize > blob.size) {
    throw new ZipError('truncated', 'This ZIP archive is incomplete - the download may have been interrupted');
  }

  const dir = await readBytes(blob, dirStart, dirStart + directorySize);
  const dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  /** @type {ZipEntry[]} */
  const entries = [];
  let p = 0;
  while (p + 46 <= dir.length && dv.getUint32(p, true) === SIG_CENTRAL) {
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true);
    const date = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true);
    let compressedSize = dv.getUint32(p + 20, true);
    let size = dv.getUint32(p + 24, true);
    const nameLength = dv.getUint16(p + 28, true);
    const extraLength = dv.getUint16(p + 30, true);
    const commentLength = dv.getUint16(p + 32, true);
    let headerOffset = dv.getUint32(p + 42, true);
    const nameStart = p + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > dir.length) break;

    /** @type {Uint8Array | null} */
    let unicodeName = null;
    for (let q = extraStart; q + 4 <= extraStart + extraLength; ) {
      const id = dv.getUint16(q, true);
      const length = dv.getUint16(q + 2, true);
      const body = q + 4;
      if (body + length > extraStart + extraLength) break;
      if (id === 0x0001) {
        // ZIP64: only the fields that overflowed are present, in this order.
        let r = body;
        if (size === 0xffffffff && r + 8 <= body + length) {
          size = Number(dv.getBigUint64(r, true));
          r += 8;
        }
        if (compressedSize === 0xffffffff && r + 8 <= body + length) {
          compressedSize = Number(dv.getBigUint64(r, true));
          r += 8;
        }
        if (headerOffset === 0xffffffff && r + 8 <= body + length) {
          headerOffset = Number(dv.getBigUint64(r, true));
        }
      } else if (id === 0x7075 && length > 5) {
        // Info-ZIP Unicode Path: version (1) + CRC of the legacy name (4) + UTF-8 name.
        unicodeName = dir.subarray(body + 5, body + length);
      }
      q = body + length;
    }

    entries.push(
      new ZipEntry(blob, {
        name: unicodeName ? decodeName(unicodeName, true) : decodeName(dir.subarray(nameStart, extraStart), (flags & 0x800) !== 0),
        size,
        compressedSize,
        crc32: crc,
        method,
        flags,
        headerOffset: headerOffset + shift,
        lastModified: dosDateTime(date, time),
      }),
    );
    p = next;
  }

  if (entries.length === 0 && entryCount > 0) throw new ZipError('corrupt', 'This ZIP archive has a damaged directory');
  return entries;
}

/**
 * Cheap signature test, so a mis-named file is still recognised.
 * @param {Blob} blob
 */
export async function looksLikeZip(blob) {
  if (blob.size < EOCD_MIN) return false;
  const head = await readBytes(blob, 0, 4);
  const signature = new DataView(head.buffer).getUint32(0, true);
  return signature === SIG_LOCAL || signature === SIG_EOCD;
}
