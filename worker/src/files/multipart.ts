import { Buffer } from 'node:buffer';

// The `file` part of a multipart/form-data body, streamed (Plan 7 Task 7 review round 1, F9): the
// Worker never holds the file (free plan: 128 MB an isolate), as POST /api/files streams its body.
// The part headers before it (at most HEAD_BYTES, other fields skipped) are read here; the file
// part must be the last one and the body must end with the closing delimiter (`\r\n--<boundary>--`,
// with or without the line break encoders differ on), so the file holds the Content-Length less the
// envelope, or 2 bytes less: `size` is the most it can be and the store takes a shorter body
// (Files.put `upTo`). The stream errors when the body ends otherwise, or when another part follows
// the file (the delimiter is searched with Buffer's native indexOf, not a byte loop).

/** Part headers read before the file part, at most. */
const HEAD_BYTES = 65_536;

export type FilePart = {
  /** The part's own Content-Type (lower case, no parameters), or null. */
  type: string | null;
  /** The most bytes the file can hold: Content-Length less the envelope (it is 2 bytes shorter when the body ends with a line break). */
  size: number;
  body: ReadableStream<Uint8Array>;
  /** The text fields before the file part (`name="…"` → its value as UTF-8), within the HEAD_BYTES read. */
  fields: Record<string, string>;
};

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The boundary of a `multipart/form-data` Content-Type, or null. */
function boundaryOf(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\/form-data\s*;/i.test(contentType)) return null;
  const m = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType);
  return m ? (m[1] ?? m[2]!) : null;
}

/** The index of `needle` in `hay` from `from`, or -1 (Buffer's native search). */
function find(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  return Buffer.from(hay.buffer, hay.byteOffset, hay.byteLength).indexOf(needle, from);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** A part's name and type from its header lines. */
function partHeaders(text: string): { name: string | null; type: string | null } {
  let name: string | null = null;
  let type: string | null = null;
  for (const line of text.split('\r\n')) {
    const [k, ...rest] = line.split(':');
    const v = rest.join(':').trim();
    if (/^content-disposition$/i.test(k!.trim())) name = /;\s*name="([^"]*)"/i.exec(v)?.[1] ?? /;\s*name=([^\s;]+)/i.exec(v)?.[1] ?? null;
    if (/^content-type$/i.test(k!.trim())) type = v.split(';')[0]!.trim().toLowerCase() || null;
  }
  return { name, type };
}

/**
 * The `file` part of `request` (its body is a multipart form of `contentLength` bytes), or null
 * when it is no such form, the part is not found within the first HEAD_BYTES, or the sizes cannot
 * add up. The returned stream gives exactly `size` bytes or errors.
 */
export async function filePart(request: Request, contentLength: number): Promise<FilePart | null> {
  const boundary = boundaryOf(request.headers.get('content-type') ?? undefined);
  if (boundary === null || !request.body) return null;
  const reader = request.body.getReader();
  const delimiter = enc.encode(`\r\n--${boundary}`);
  const trailer = enc.encode(`\r\n--${boundary}--\r\n`);
  const short = trailer.subarray(0, trailer.byteLength - 2);
  const fail = async () => {
    await reader.cancel().catch(() => {});
    return null;
  };

  // Read until the file part's headers end; a leading "\r\n" makes the first delimiter look like the others.
  let head: Uint8Array = enc.encode('\r\n');
  let at = 0;
  let found: { type: string | null; start: number } | null = null;
  const fields: Record<string, string> = {};
  /** The field whose value runs from `start` up to the next delimiter. */
  let field: { name: string; start: number } | null = null;
  for (;;) {
    // Each part: a delimiter, its line break, its headers up to a blank line.
    const d = find(head, delimiter, at);
    const end = d < 0 ? -1 : find(head, enc.encode('\r\n\r\n'), d + delimiter.length);
    if (d >= 0 && end >= 0) {
      if (field) fields[field.name] = dec.decode(head.subarray(field.start, d));
      field = null;
      const text = dec.decode(head.subarray(d + delimiter.length, end)).replace(/^\r\n/, '');
      const h = partHeaders(text);
      if (h.name === 'file') {
        found = { type: h.type, start: end + 4 };
        break;
      }
      if (h.name !== null) field = { name: h.name, start: end + 4 };
      at = end + 4;
      continue;
    }
    if (head.byteLength > HEAD_BYTES) return fail();
    const { done, value } = await reader.read();
    if (done) return fail();
    head = concat(head, value);
  }
  // `head` holds 2 bytes the body never had.
  const size = contentLength - (found.start - 2) - short.byteLength;
  if (size < 0) return fail();

  const K = trailer.byteLength;
  let held = head.subarray(found.start);
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          // The body ends with the closing delimiter (and maybe a line break); no delimiter comes before it.
          const endsWith = (t: Uint8Array) => held.byteLength >= t.byteLength && find(held, t, held.byteLength - t.byteLength) === held.byteLength - t.byteLength;
          const n = endsWith(trailer) ? held.byteLength - K : endsWith(short) ? held.byteLength - short.byteLength : -1;
          const d = n < 0 ? -1 : find(held, delimiter);
          if (n < 0 || (d >= 0 && d < n)) {
            ctrl.error(new Error('multipart_end'));
            return;
          }
          if (n > 0) ctrl.enqueue(held.subarray(0, n));
          ctrl.close();
          return;
        }
        const all = concat(held, value);
        if (all.byteLength <= K) {
          held = all;
          continue;
        }
        // A delimiter before the last K bytes: another part follows the file.
        const d = find(all, delimiter);
        if (d >= 0 && d < all.byteLength - K) {
          ctrl.error(new Error('multipart_more_parts'));
          await reader.cancel().catch(() => {});
          return;
        }
        ctrl.enqueue(all.subarray(0, all.byteLength - K));
        held = all.slice(all.byteLength - K);
        return;
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {});
    },
  });
  // The bytes already read past the headers are checked like the rest (the first pull sees them with the next chunk, or at the end).
  return { type: found.type, size, body, fields };
}
