import { describe, expect, it } from 'vitest';
import { crc32, zipParts, ZipTooLarge } from '../src/io';

// A small ZIP reader: the central directory, each entry's local header and its stored bytes.
type Entry = { name: string; flags: number; method: number; crc: number; size: number; data: Uint8Array };
function readZip(parts: Uint8Array[]): Entry[] {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    buf.set(p, at);
    at += p.length;
  }
  const v = new DataView(buf.buffer);
  const eocd = total - 22;
  expect(v.getUint32(eocd, true)).toBe(0x06054b50);
  const count = v.getUint16(eocd + 10, true);
  let cd = v.getUint32(eocd + 16, true);
  const out: Entry[] = [];
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(cd, true)).toBe(0x02014b50);
    const flags = v.getUint16(cd + 8, true);
    const method = v.getUint16(cd + 10, true);
    const crc = v.getUint32(cd + 16, true);
    const size = v.getUint32(cd + 24, true);
    const nameLen = v.getUint16(cd + 28, true);
    const extraLen = v.getUint16(cd + 30, true);
    const commentLen = v.getUint16(cd + 32, true);
    const local = v.getUint32(cd + 42, true);
    const name = new TextDecoder().decode(buf.subarray(cd + 46, cd + 46 + nameLen));
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    expect(v.getUint16(local + 6, true)).toBe(flags);
    expect(v.getUint32(local + 14, true)).toBe(crc);
    const lName = v.getUint16(local + 26, true);
    const lExtra = v.getUint16(local + 28, true);
    expect(new TextDecoder().decode(buf.subarray(local + 30, local + 30 + lName))).toBe(name);
    const start = local + 30 + lName + lExtra;
    out.push({ name, flags, method, crc, size, data: buf.slice(start, start + size) });
    cd += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const enc = (s: string) => new TextEncoder().encode(s);

describe('zipParts', () => {
  it('two files with Turkish names read back with the same names, sizes, bytes and CRC-32', () => {
    const files = [
      { path: 'Çalışma notları/Öğle arası.md', data: enc('# Başlık\n\nşğüİı') },
      { path: 'Çalışma notları/görsel.png', data: new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]) },
    ];
    const entries = readZip(zipParts(files.map((f) => ({ ...f, mtime: new Date(2026, 11, 2, 10, 30, 0) }))));
    expect(entries.map((e) => e.name)).toEqual(files.map((f) => f.path));
    for (const [i, e] of entries.entries()) {
      expect(e.method).toBe(0);
      expect(e.size).toBe(files[i]!.data.length);
      expect([...e.data]).toEqual([...files[i]!.data]);
      expect(e.crc).toBe(crc32(files[i]!.data));
    }
    // The well-known CRC-32 check value.
    expect(crc32(enc('123456789'))).toBe(0xcbf43926);
  });

  it('the UTF-8 flag is set on every entry', () => {
    const entries = readZip(zipParts([
      { path: 'a.md', data: enc('a'), mtime: new Date() },
      { path: 'ğ/ı.md', data: enc(''), mtime: new Date(1970, 0, 1) },
    ]));
    expect(entries).toHaveLength(2);
    for (const e of entries) expect(e.flags & 0x0800).toBe(0x0800);
  });

  it('65,536 entries throw ZipTooLarge', () => {
    const empty = new Uint8Array(0);
    const mtime = new Date();
    const many = Array.from({ length: 65_536 }, (_, i) => ({ path: `${i}.md`, data: empty, mtime }));
    expect(() => zipParts(many)).toThrow(ZipTooLarge);
    expect(() => zipParts(many.slice(1))).not.toThrow();
    // A name past its 16-bit length field (review M3).
    expect(() => zipParts([{ path: 'ş'.repeat(32_768), data: empty, mtime }])).toThrow(ZipTooLarge);
  });
});
