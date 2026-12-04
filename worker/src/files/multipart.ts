import { Buffer } from 'node:buffer';

// The `file` part of a multipart/form-data body, streamed (Plan 7 Task 7 review round 1, F9): the
// Worker never holds the file (free plan: 128 MB an isolate), as POST /api/files streams its body.
// The part headers before it (at most HEAD_BYTES, other fields skipped) are read here; the file
// part must be the last one and the body must end with the closing delimiter (`\r\n--<boundary>--`,
// with or without the line break encoders differ on), so the file holds the Content-Length less the
// envelope, or 2 bytes less: `size` is the most it can be and the store takes a shorter body
// (Files.put `upTo`).
//
// The Worker never reads the file itself (P8-R112: searching every chunk for the delimiter cost the
// Worker ~14 ms CPU a MB, 132 ms for a 9.3 MB import file, on a 10 ms plan): `filePart` reads the
// part headers from one branch of a `tee()` of the request body and cancels that branch; the other
// branch, never read here, goes to the Files Durable Object through RPC (an RPC call refuses a
// stream already read from). The runtime tees and pumps a request body natively, so the Worker's
// JavaScript touches no chunk of the file. The object, which has its own CPU budget, skips the
// headers and finds the end of the part (`partStream`, Files.put `part`): the stream errors when the
// body ends otherwise, or when another part follows the file (the delimiter is searched with
// Buffer's native indexOf, not a byte loop).

/** Part headers read before the file part, at most. */
const HEAD_BYTES = 65_536;

/**
 * A file part's bytes as the Worker hands them on unread: the whole request body (an unread branch)
 * and where the file starts in it. Plain data, so an RPC call carries it.
 */
export type PartBody = {
  boundary: string;
  /** The bytes before the file: the fields and part headers the Worker read (at most HEAD_BYTES). */
  skip: number;
  /** The whole request body, unread. */
  stream: ReadableStream<Uint8Array>;
};

export type FilePart = {
  /** The part's own Content-Type (lower case, no parameters), or null. */
  type: string | null;
  /** The most bytes the file can hold: Content-Length less the envelope (it is 2 bytes shorter when the body ends with a line break). */
  size: number;
  body: PartBody;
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
 * add up. Reads only up to the end of the part headers; the file's bytes are handed on unread
 * (`body`, for Files.put `part`, whose `partStream` gives at most `size` bytes or errors).
 */
export async function filePart(request: Request, contentLength: number): Promise<FilePart | null> {
  const boundary = boundaryOf(request.headers.get('content-type') ?? undefined);
  if (boundary === null || !request.body) return null;
  // The headers are read from one branch; the other goes on unread.
  const [headBranch, stream] = request.body.tee();
  const reader = headBranch.getReader();
  const delimiter = enc.encode(`\r\n--${boundary}`);
  const trailer = enc.encode(`\r\n--${boundary}--\r\n`);
  const short = trailer.subarray(0, trailer.byteLength - 2);
  const fail = async () => {
    await Promise.all([reader.cancel().catch(() => {}), stream.cancel().catch(() => {})]);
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
  // The branch read here is done with; the file goes on in the unread one. Not awaited: a tee
  // branch's cancel settles only once the other branch is cancelled or read to its end.
  void reader.cancel().catch(() => {});
  return { type: found.type, size, body: { boundary, skip: found.start - 2, stream }, fields };
}

/**
 * The file's bytes of a part body (run by the Files Durable Object, never by the Worker): the body
 * after its first `skip` bytes, up to the closing delimiter, which is cut off. Errors
 * (`multipart_end`) when the body does not end with the closing delimiter (and maybe a line
 * break), or (`multipart_more_parts`) when another part follows the file.
 */
export function partStream(part: PartBody): ReadableStream<Uint8Array> {
  const delimiter = enc.encode(`\r\n--${part.boundary}`);
  const trailer = enc.encode(`\r\n--${part.boundary}--\r\n`);
  const short = trailer.subarray(0, trailer.byteLength - 2);
  const K = trailer.byteLength;
  const reader = part.stream.getReader();
  let held: Uint8Array = new Uint8Array(0);
  /** Header bytes still to drop. */
  let skip = part.skip;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (skip > 0) {
            ctrl.error(new Error('multipart_end'));
            return;
          }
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
        let chunk = value;
        if (skip > 0) {
          const n = Math.min(skip, chunk.byteLength);
          skip -= n;
          chunk = chunk.subarray(n);
          if (chunk.byteLength === 0) continue;
        }
        const all = concat(held, chunk);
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
}
