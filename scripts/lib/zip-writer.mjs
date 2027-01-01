// A minimal ZIP writer for Node. It is used to build the release archive and
// to create fixtures for the tests (including ZIP64 and other edge cases that
// ordinary tools do not produce on demand).
import { deflateRawSync } from 'node:zlib';

const table = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * @param {{ name: string, data: Uint8Array | string, store?: boolean, date?: Date, nameBytes?: Uint8Array, utf8Flag?: boolean }[]} entries
 * @param {{ zip64?: boolean, comment?: string, prefix?: Uint8Array }} [options]
 *   `zip64` writes every size and offset through the ZIP64 structures, the
 *   way archives larger than 4 GB do.
 * @returns {Buffer}
 */
export function createZip(entries, { zip64 = false, comment = '', prefix } = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const push = (buffer) => {
    chunks.push(buffer);
    offset += buffer.length;
  };

  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data);
    const isDirectory = entry.name.endsWith('/');
    const method = entry.store || isDirectory || data.length === 0 ? 0 : 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const name = entry.nameBytes ? Buffer.from(entry.nameBytes) : Buffer.from(entry.name, 'utf8');
    const flags = entry.utf8Flag === false ? 0 : 0x0800;
    const { time, date } = dosDateTime(entry.date || new Date(2024, 0, 15, 10, 30, 0));
    const crc = crc32(data);
    const headerOffset = offset;

    const extra64 = Buffer.alloc(zip64 ? 20 : 0);
    if (zip64) {
      extra64.writeUInt16LE(0x0001, 0);
      extra64.writeUInt16LE(16, 2);
      extra64.writeBigUInt64LE(BigInt(data.length), 4);
      extra64.writeBigUInt64LE(BigInt(packed.length), 12);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(zip64 ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 18);
    local.writeUInt32LE(zip64 ? 0xffffffff : data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra64.length, 28);
    push(local);
    push(name);
    push(extra64);
    push(packed);

    const centralExtra = Buffer.alloc(zip64 ? 28 : 0);
    if (zip64) {
      centralExtra.writeUInt16LE(0x0001, 0);
      centralExtra.writeUInt16LE(24, 2);
      centralExtra.writeBigUInt64LE(BigInt(data.length), 4);
      centralExtra.writeBigUInt64LE(BigInt(packed.length), 12);
      centralExtra.writeBigUInt64LE(BigInt(headerOffset), 20);
    }
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(zip64 ? 45 : 20, 4);
    record.writeUInt16LE(zip64 ? 45 : 20, 6);
    record.writeUInt16LE(flags, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(date, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 20);
    record.writeUInt32LE(zip64 ? 0xffffffff : data.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(centralExtra.length, 30);
    record.writeUInt32LE(isDirectory ? 0x10 : 0, 38);
    record.writeUInt32LE(zip64 ? 0xffffffff : headerOffset, 42);
    central.push(Buffer.concat([record, name, centralExtra]));
  }

  const directoryOffset = offset;
  const directory = Buffer.concat(central);
  push(directory);

  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(directoryOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset), 8);
    locator.writeUInt32LE(1, 16);
    push(record);
    push(locator);
  }

  const commentBytes = Buffer.from(comment, 'utf8');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : directoryOffset, 16);
  end.writeUInt16LE(commentBytes.length, 20);
  push(end);
  push(commentBytes);

  const archive = Buffer.concat(chunks);
  return prefix ? Buffer.concat([Buffer.from(prefix), archive]) : archive;
}
