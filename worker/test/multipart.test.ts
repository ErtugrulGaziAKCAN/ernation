import { describe, expect, it } from 'vitest';
import { filePart, partStream, type PartBody } from '../src/files/multipart';

// Multipart uploads (POST /api/import/file, POST /v1/file_uploads/:id/send) cost the Worker CPU
// in proportion to the file when the Worker searched every chunk for the closing delimiter
// (P8-R112: 132 ms for 9.3 MB in production, 10 ms is the free plan's limit). The Worker now reads
// only the part headers (from one branch of a tee) and hands the other branch on unread; the Files
// Durable Object (its own CPU budget) skips the headers and finds the end of the part (`partStream`).

const enc = new TextEncoder();
const B = '----ernationSinir';
const CHUNK = 64 * 1024;

/** A body of the given chunks whose source counts the chunks the reader pulled. */
function counted(chunks: Uint8Array[]): { stream: ReadableStream<Uint8Array>; pulls: () => number } {
  let i = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(ctrl) {
        if (i < chunks.length) ctrl.enqueue(chunks[i++]!);
        else ctrl.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => i };
}

const head = (type = 'application/pdf') =>
  enc.encode(`--${B}\r\nContent-Disposition: form-data; name="name"\r\n\r\nrapor.pdf\r\n--${B}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: ${type}\r\n\r\n`);
const tail = enc.encode(`\r\n--${B}--\r\n`);

/** `n` bytes that never contain the delimiter. */
function bytes(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) % 251;
  return out;
}

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** `all` cut into chunks of `size` (the last one shorter). */
function cut(all: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < all.byteLength; at += size) out.push(all.subarray(at, Math.min(all.byteLength, at + size)));
  return out;
}

/** Byte equality without vitest's deep diff (10 MB arrays). */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function request(body: ReadableStream<Uint8Array>, length: number): Request {
  return new Request('https://ernation.test/api/import/file', {
    method: 'POST',
    body,
    headers: { 'content-type': `multipart/form-data; boundary=${B}`, 'content-length': String(length) },
    duplex: 'half',
  } as RequestInit);
}

async function drain(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const r = s.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) return cat(...parts);
    parts.push(value);
  }
}

describe('multipart file part (P8-R112: the Worker never scans the file)', () => {
  it('a 10 MB part: the Worker reads only the headers and hands the body on unread', async () => {
    const file = bytes(10 * 1024 * 1024);
    const whole = cat(head(), file, tail);
    const src = counted(cut(whole, CHUNK));
    const req = request(src.stream, whole.byteLength);
    const part = await filePart(req, whole.byteLength);
    expect(part).not.toBeNull();
    expect(part!.fields).toEqual({ name: 'rapor.pdf' });
    expect(part!.type).toBe('application/pdf');
    // The most the file can hold: the closing line break may be missing (encoders differ).
    expect(part!.size).toBe(file.byteLength + 2);
    // Only the chunk holding the headers was read: the other 160 are still unread …
    expect(src.pulls()).toBeLessThanOrEqual(2);
    expect(part!.body.boundary).toBe(B);
    expect(part!.body.skip).toBe(head().byteLength);
    await new Promise((r) => setTimeout(r, 0));
    expect(src.pulls()).toBeLessThanOrEqual(2);
    // The Files object's side gives exactly the file.
    const got = await drain(partStream(part!.body));
    expect(got.byteLength).toBe(file.byteLength);
    expect(same(got, file)).toBe(true);
  });

  it('the part\'s end is found across any chunk edge, also when the headers\' chunk holds the whole body', async () => {
    const file = bytes(5000, 3);
    const whole = cat(head('text/plain'), file, tail);
    for (const size of [1, 7, 61, 4096, whole.byteLength]) {
      const req = request(counted(cut(whole, size)).stream, whole.byteLength);
      const part = await filePart(req, whole.byteLength);
      expect(part, `chunks of ${size}`).not.toBeNull();
      expect(await drain(partStream(part!.body)), `chunks of ${size}`).toEqual(file);
    }
    // Without the last line break (encoders differ).
    const short = cat(head(), file, tail.subarray(0, tail.byteLength - 2));
    const p = await filePart(request(counted(cut(short, 100)).stream, short.byteLength), short.byteLength);
    expect(p!.size).toBe(file.byteLength);
    expect(await drain(partStream(p!.body))).toEqual(file);
  });

  it('a body without its closing delimiter, or with a part after the file, errors on the Files side', async () => {
    const file = bytes(300_000, 5);
    const noEnd = cat(head(), file);
    const a = await filePart(request(counted(cut(noEnd, CHUNK)).stream, noEnd.byteLength), noEnd.byteLength);
    await expect(drain(partStream(a!.body))).rejects.toThrow('multipart_end');
    const more = cat(head(), file, enc.encode(`\r\n--${B}\r\nContent-Disposition: form-data; name="x"\r\n\r\ny`), tail);
    const b = await filePart(request(counted(cut(more, CHUNK)).stream, more.byteLength), more.byteLength);
    await expect(drain(partStream(b!.body))).rejects.toThrow(/multipart_(more_parts|end)/);
  });

  it('a part body is plain data an RPC call can carry: the whole body, unread, and where the file starts', async () => {
    const whole = cat(head(), bytes(10), tail);
    const part = await filePart(request(counted([whole]).stream, whole.byteLength), whole.byteLength);
    const b: PartBody = part!.body;
    expect(Object.keys(b).sort()).toEqual(['boundary', 'skip', 'stream']);
    expect(typeof b.skip).toBe('number');
    expect(b.stream).toBeInstanceOf(ReadableStream);
    // The branch handed on was never read from: an RPC call refuses a disturbed stream.
    expect(await drain(b.stream)).toEqual(whole);
  });
});
