// A store-only ZIP writer (method 0, no compression): the export bundles Markdown, CSV and files
// the browser already holds, so the archive is built as a list of parts for a Blob without copying
// the file bytes. Names are UTF-8 (general-purpose flag bit 11). No ZIP64: more than 65,535 entries,
// 4 GiB or a name over 65,535 bytes throw ZipTooLarge.

export class ZipTooLarge extends Error {
  constructor() {
    super('zip_too_large');
    this.name = 'ZipTooLarge';
  }
}

const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;
const UTF8 = 0x0800;
const VERSION = 20;

let table: Uint32Array | null = null;
function crcTable(): Uint32Array {
  if (table) return table;
  table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

/** CRC-32 (IEEE 802.3), as ZIP stores it. */
export function crc32(data: Uint8Array): number {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = t[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS time and date of `d` (local time, 2-second steps; before 1980 is 1980-01-01). */
function dosTime(d: Date): { time: number; date: number } {
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1980) return { time: 0, date: (1 << 5) | 1 };
  const year = Math.min(d.getFullYear(), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export type ZipEntry = { path: string; data: Uint8Array; mtime: Date };

/** The parts of a ZIP holding `entries` in order (local header, then the bytes as given, per entry; the central directory last). */
export function zipParts(entries: ZipEntry[]): Uint8Array[] {
  if (entries.length > MAX_ENTRIES) throw new ZipTooLarge();
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  let centralSize = 0;
  for (const e of entries) {
    const name = enc.encode(e.path);
    const size = e.data.length;
    // A name longer than its 16-bit length field would corrupt the archive (review M3).
    if (name.length > 0xffff || size > MAX_BYTES || offset > MAX_BYTES) throw new ZipTooLarge();
    const crc = crc32(e.data);
    const { time, date } = dosTime(e.mtime);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, VERSION, true);
    lv.setUint16(6, UTF8, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, VERSION, true);
    cv.setUint16(6, VERSION, true);
    cv.setUint16(8, UTF8, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    // Extra, comment, disk, internal and external attributes: 0.
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    parts.push(local, e.data);
    central.push(cd);
    offset += local.length + size;
    centralSize += cd.length;
  }
  if (offset > MAX_BYTES || offset + centralSize > MAX_BYTES) throw new ZipTooLarge();
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  return [...parts, ...central, end];
}
