import { SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkPreviewTiming, refusedHost } from '../src/files/link-preview';
import { bootstrapOwner, mintToken, ORIGIN, send, type Who } from './helpers';

// GET /api/link-preview (Plan 3 Task 8): the title, description, image and icon of a public web
// page, for bookmark blocks. The Worker's outgoing fetch() runs in this isolate, so a spy on
// globalThis.fetch stands in for the sites (cloudflare:test has no fetchMock in this pool version).

let owner: Who;
type Site = (url: string, init?: RequestInit) => Response | Promise<Response>;
let sites: Record<string, Site> = {};
let fetched: string[] = [];

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@onizleme.test');
});

beforeEach(() => {
  sites = {};
  fetched = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetched.push(url);
    if (url.startsWith(ORIGIN)) return real(input, init);
    const site = sites[url];
    if (!site) throw new Error(`unexpected fetch ${url}`);
    return site(url, init);
  });
});

afterEach(() => vi.restoreAllMocks());

const html = (body: string, headers: Record<string, string> = {}) => () =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const preview = (url: string, who: Who | null = owner, headers: Record<string, string> = {}) =>
  send('GET', `/api/link-preview?url=${encodeURIComponent(url)}`, who, undefined, headers);
async function refused(res: Response) {
  expect(res.status).toBe(422);
  expect(((await res.json()) as { code: string }).code).toBe('link_preview_failed');
}

describe('link preview', () => {
  it('reads og tags', async () => {
    sites['https://haber.example/yazi/1'] = html(`<!doctype html><html><head>
      <title>Sekme başlığı</title>
      <meta property="og:title" content="Kedi &amp; K&ouml;pek &#8211; &quot;dostluk&quot;">
      <meta property="og:description" content="Uzun bir açıklama &lt;b&gt;">
      <meta property="og:image" content="/img/kapak.png">
      <meta name="description" content="Yedek açıklama">
      <link rel="shortcut icon" href="//cdn.haber.example/favicon.ico">
    </head><body><p>Gövde</p></body></html>`);
    const res = await preview('https://haber.example/yazi/1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: 'https://haber.example/yazi/1',
      title: 'Kedi & Köpek – "dostluk"',
      description: 'Uzun bir açıklama <b>',
      image: 'https://haber.example/img/kapak.png',
      icon: 'https://cdn.haber.example/favicon.ico',
    });
  });

  it('falls back to <title>', async () => {
    sites['https://blog.example/'] = html(`<html><head><title> Benim   günlüğüm </title>
      <meta name="description" content="Kısa yazılar"><link rel="icon" href="javascript:alert(1)"></head><body></body></html>`);
    expect(await (await preview('https://blog.example/')).json()).toEqual({
      url: 'https://blog.example/', title: 'Benim günlüğüm', description: 'Kısa yazılar', image: null, icon: null,
    });
  });

  it('follows up to 3 redirects and resolves against the final address', async () => {
    const hop = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });
    sites['https://a.example/'] = hop('https://b.example/x');
    sites['https://b.example/x'] = hop('/y');
    sites['https://b.example/y'] = hop('https://c.example/son/');
    sites['https://c.example/son/'] = html('<head><title>Son</title><meta property="og:image" content="resim.jpg"></head>');
    expect(await (await preview('https://a.example/')).json()).toMatchObject({ url: 'https://a.example/', title: 'Son', image: 'https://c.example/son/resim.jpg' });
    for (const f of fetched) expect(f).not.toContain('d.example');
    sites['https://c.example/son/'] = hop('https://d.example/');
    sites['https://d.example/'] = html('<title>Dördüncü</title>');
    await refused(await preview('https://a.example/'));
    expect(fetched).not.toContain('https://d.example/');
  });

  it('trims text to 300 characters and reads only the first 256 KB', async () => {
    const long = 'ç'.repeat(400);
    sites['https://uzun.example/'] = html(`<head><title>${long}</title></head><body>${'x'.repeat(300 * 1024)}<meta property="og:image" content="/late.png"></body>`);
    const body = (await (await preview('https://uzun.example/')).json()) as { title: string; image: string | null };
    expect(body.title).toBe('ç'.repeat(300));
    expect(body.image).toBeNull();
  });

  it('non-http URL → 422', async () => {
    for (const url of ['ftp://dosya.example/a', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', '']) await refused(await preview(url));
    await refused(await send('GET', '/api/link-preview', owner));
    expect(fetched).toEqual([]);
  });

  it('a private-IP or localhost URL → 422', async () => {
    const urls = [
      'http://localhost/', 'http://LOCALHOST.:8080/', 'http://app.localhost/', 'http://printer.local/', 'http://db.internal/',
      'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://10.1.2.3/', 'http://172.16.5.4/', 'http://172.31.255.255/',
      'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data', 'http://100.64.0.1/', 'http://0.0.0.0/',
      'http://[::1]/', 'http://[::]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a01:203]/',
      `${ORIGIN}/api/tree`,
    ];
    for (const url of urls) await refused(await preview(url));
    expect(fetched).toEqual([]);
    // A redirect to such an address is refused the same way.
    sites['https://dis.example/'] = () => new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/' } });
    await refused(await preview('https://dis.example/'));
    expect(fetched).toEqual(['https://dis.example/']);
  });

  it('timeout → 422', async () => {
    sites['https://yavas.example/'] = (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    expect(linkPreviewTiming.timeoutMs).toBe(5_000);
    linkPreviewTiming.timeoutMs = 200;
    try {
      const started = Date.now();
      await refused(await preview('https://yavas.example/'));
      expect(Date.now() - started).toBeGreaterThanOrEqual(190);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      linkPreviewTiming.timeoutMs = 5_000;
    }
  });

  it('a failing site or a page that is not HTML → 422', async () => {
    sites['https://yok.example/'] = () => new Response('yok', { status: 404, headers: { 'content-type': 'text/html' } });
    sites['https://pdf.example/a.pdf'] = () => new Response('%PDF', { headers: { 'content-type': 'application/pdf' } });
    sites['https://kopuk.example/'] = () => {
      throw new TypeError('network down');
    };
    for (const url of ['https://yok.example/', 'https://pdf.example/a.pdf', 'https://kopuk.example/']) await refused(await preview(url));
  });

  it('needs a session or a token', async () => {
    sites['https://haber.example/'] = html('<title>Haber</title>');
    expect((await preview('https://haber.example/', null)).status).toBe(401);
    const token = await mintToken(owner);
    const res = await preview('https://haber.example/', null, { authorization: `Bearer ${token}` });
    expect(((await res.json()) as { title: string }).title).toBe('Haber');
  });
});

describe('refusedHost', () => {
  it('lets public names and addresses through', () => {
    for (const h of ['example.com', 'haber.example', '8.8.8.8', '172.32.0.1', '100.128.0.1', '[2606:4700::1111]', 'localhost.example.com'])
      expect(refusedHost(h, 'ernation.test'), h).toBe(false);
  });
});
