import { Hono } from 'hono';
import { fail } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';

// GET /api/link-preview?url=<http(s) address> (Plan 3 Task 8), session or token: the title,
// description, image and icon of a public web page, for bookmark blocks. Fetched with a 5 s
// timeout and at most 3 redirects, each address checked by `refusedHost` first; only the first
// 256 KB of HTML is read. Any failure is 422 `link_preview_failed`.

/** The whole preview's time limit (every hop and the body read). Mutable only so a test can shorten it. */
export const linkPreviewTiming = { timeoutMs: 5_000 };
const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_TEXT = 300;

export type LinkPreview = { url: string; title: string | null; description: string | null; image: string | null; icon: string | null };

export const linkPreview = new Hono<AppEnv>();

linkPreview.get('/', async (c) => {
  await requireUser(c);
  const url = httpUrl(c.req.query('url') ?? '') ?? fail(422, 'link_preview_failed');
  const own = new URL(c.req.url).hostname;
  try {
    return c.json(await previewOf(url, own));
  } catch (e) {
    console.warn('LINK_PREVIEW_FAILED', e instanceof Error ? e.name : typeof e);
    fail(422, 'link_preview_failed');
  }
});

/** An absolute http(s) URL, or null. */
function httpUrl(raw: string, base?: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
}

class PreviewRefused extends Error {
  override name = 'PreviewRefused';
}

async function previewOf(start: URL, ownHost: string): Promise<LinkPreview> {
  const signal = AbortSignal.timeout(linkPreviewTiming.timeoutMs);
  let at = start;
  for (let hop = 0; ; hop++) {
    if (refusedHost(at.hostname, ownHost)) throw new PreviewRefused('host');
    const res = await fetch(at.href, {
      redirect: 'manual',
      signal,
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 (compatible; ErNation link preview)' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
      await res.body?.cancel();
      if (hop === MAX_REDIRECTS) throw new PreviewRefused('redirects');
      const next = httpUrl(res.headers.get('location')!, at.href);
      if (!next) throw new PreviewRefused('redirect target');
      at = next;
      continue;
    }
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !res.body || !/^(text\/html|application\/xhtml\+xml)\b/i.test(type)) {
      await res.body?.cancel();
      throw new PreviewRefused(`status ${res.status}`);
    }
    const tags = await readTags(new Response(firstBytes(res.body, MAX_HTML_BYTES), { headers: { 'content-type': type } }));
    const abs = (v: string | undefined) => (v ? (httpUrl(v, at.href)?.href ?? null) : null);
    return {
      url: start.href,
      title: text(tags.ogTitle ?? tags.title),
      description: text(tags.ogDescription ?? tags.description),
      image: abs(tags.ogImage),
      icon: abs(tags.icon),
    };
  }
}

type Tags = { ogTitle?: string; ogDescription?: string; ogImage?: string; title?: string; description?: string; icon?: string };

/** The tags a preview needs, the first of each, from the HTML (HTMLRewriter, streaming). */
async function readTags(html: Response): Promise<Tags> {
  const tags: Tags = {};
  let title = '';
  let inTitle = false;
  const meta: Record<string, keyof Tags> = { 'og:title': 'ogTitle', 'og:description': 'ogDescription', 'og:image': 'ogImage', description: 'description' };
  await new HTMLRewriter()
    .on('meta', {
      element(el) {
        const key = meta[(el.getAttribute('property') ?? el.getAttribute('name') ?? '').trim().toLowerCase()];
        const content = el.getAttribute('content');
        if (key && content !== null && tags[key] === undefined) tags[key] = content;
      },
    })
    .on('link[rel]', {
      element(el) {
        const rel = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
        const href = el.getAttribute('href');
        if (rel.includes('icon') && href && tags.icon === undefined) tags.icon = href;
      },
    })
    .on('title', {
      element(el) {
        inTitle = tags.title === undefined;
        el.onEndTag(() => {
          if (inTitle) tags.title = title;
          inTitle = false;
        });
      },
      text(t) {
        if (inTitle) title += t.text;
      },
    })
    .transform(html)
    .arrayBuffer();
  return tags;
}

/** The stream's first `max` bytes; the rest is cancelled unread. */
function firstBytes(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = max;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const { done, value } = await reader.read();
      if (done) return ctrl.close();
      if (value.byteLength >= left) {
        ctrl.enqueue(value.subarray(0, left));
        left = 0;
        ctrl.close();
        await reader.cancel().catch(() => {});
        return;
      }
      left -= value.byteLength;
      ctrl.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** Entities decoded, white space collapsed, at most MAX_TEXT code points; null when empty. */
function text(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const t = Array.from(decodeEntities(raw).replace(/\s+/g, ' ').trim()).slice(0, MAX_TEXT).join('').trim();
  return t || null;
}

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', euro: '€',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', ccedil: 'ç', Ccedil: 'Ç', szlig: 'ß', eacute: 'é', egrave: 'è', aacute: 'á', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ',
};

/** Numeric entities and the common named ones (HTMLRewriter gives attribute values and text as written). */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));?/g, (all, dec: string, hex: string, name: string) => {
    if (name !== undefined) return NAMED[name] ?? all;
    const cp = dec !== undefined ? Number(dec) : parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '�';
  });
}

/**
 * True for a host a preview must not fetch: `localhost` and names under .localhost, .local or
 * .internal; IP literals in private, loopback, link-local, CGNAT, unspecified, multicast or
 * reserved ranges (IPv4, and IPv6 including IPv4-mapped); and this Worker's own host. `host` is
 * a URL's `hostname` (the URL parser already turned 2130706433 or 0x7f.1 into dotted IPv4).
 */
export function refusedHost(host: string, ownHost: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === '' || h === ownHost.toLowerCase()) return true;
  if (h === 'localhost' || /\.(localhost|local|internal)$/.test(h)) return true;
  if (h.startsWith('[')) return refusedV6(h.slice(1, -1));
  const v4 = ipv4(h);
  return v4 !== null && refusedV4(v4);
}

function ipv4(h: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

function refusedV4([a = 0, b = 0]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 // this network, private, loopback, multicast and reserved
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64/10
    || (a === 169 && b === 254) // link-local
    || (a === 172 && b >= 16 && b <= 31) // private 172.16/12
    || (a === 192 && b === 168) // private
    || (a === 192 && b === 0) // IETF 192.0.0/24 (and 192.0.2 documentation)
    || (a === 198 && (b === 18 || b === 19)); // benchmarking 198.18/15
}

/** The 8 groups of an IPv6 address (with `::` and a dotted IPv4 tail), or null. */
function ipv6Groups(s: string): number[] | null {
  let tail: number[] = [];
  let rest = s;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = ipv4(dotted[2]!);
    if (!v4) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    rest = dotted[1]!.endsWith('::') ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = rest.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]!);
  const back = halves.length === 2 ? parse(halves[1]!) : [];
  // `::` stands for one or more zero groups.
  const zeros = halves.length === 2 ? 8 - head.length - back.length - tail.length : 0;
  if (zeros < 0 || (halves.length === 2 && zeros === 0)) return null;
  const groups = [...head, ...Array<number>(zeros).fill(0), ...back, ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

function refusedV6(s: string): boolean {
  const g = ipv6Groups(s);
  if (!g) return true;
  const [g0, g1, g2, , , g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  if (g.slice(0, 7).every((x) => x === 0) && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): the IPv4 rule.
  if (g.slice(0, 5).every((x) => x === 0) && (g5 === 0xffff || g5 === 0)) return refusedV4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  if (g0 === 0x64 && g1 === 0xff9b) return refusedV4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]); // NAT64
  return (g0 & 0xfe00) === 0xfc00 // unique local fc00::/7
    || (g0 & 0xffc0) === 0xfe80 // link-local fe80::/10
    || (g0 & 0xffc0) === 0xfec0 // site-local (deprecated) fec0::/10
    || (g0 & 0xff00) === 0xff00 // multicast
    || (g0 === 0x2002 && refusedV4([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff])); // 6to4 of a refused IPv4
}
