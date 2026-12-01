import { describe, expect, it } from 'vitest';
import { ERRORS, GOOGLE_REFUSALS, type ErrorCode } from '@ernation/shared';
import { ApiError } from '../src/api';
import { errorText, formatDate, resolveLocale, serverError } from '../src/i18n';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// Task 15: the web app in Turkish and English. Both message files have the
// same shape (en.ts is typed by tr.ts; this checks it at run time too), every
// server error code has a text in both, and no user-visible text is written
// outside web/src/i18n.

/** Keys and kinds of a message tree: text, or a function with its argument count. */
function shape(v: unknown): unknown {
  if (typeof v === 'string') return 'text';
  if (typeof v === 'function') return `fn/${v.length}`;
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape((v as Record<string, unknown>)[k])]));
  return typeof v;
}

/** Every leaf as text (functions called with sample arguments), with its path. */
function leaves(v: unknown, path = ''): [string, string][] {
  if (typeof v === 'string') return [[path, v]];
  if (typeof v === 'function') return [[path, String((v as (...a: unknown[]) => unknown)(...Array.from({ length: v.length }, () => 'X')))]];
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => leaves(x, path ? `${path}.${k}` : k));
  return [[path, String(v)]];
}

/** Source files as text (Vite reads them; no Node file APIs in the web tests). */
const WEB_SOURCES = import.meta.glob<string>('../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });

/** The Worker's sign-in routes and the desktop shell, which send the browser or the app's window to /login?error=<code>. */
const WORKER_AUTH = import.meta.glob<string>('../../worker/src/auth/*.ts', { query: '?raw', import: 'default', eager: true });
const DESKTOP_SOURCES = import.meta.glob<string>('../../desktop/src/*.js', { query: '?raw', import: 'default', eager: true });

/**
 * Google error codes a source sends to the sign-in page: `error=<code>`, and
 * the quoted codes inside `error=${…}` and failedSignInPath(…) (a ternary, say).
 */
function sentCodes(text: string): string[] {
  const quoted = (expr: string) => [...expr.matchAll(/['"]([a-z][a-z-]*)['"]/g)].map((m) => m[1]!);
  return [
    ...[...text.matchAll(/[?&]error=([a-z][a-z-]*)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/[?&]error=\$\{([^}]*)\}/g)].flatMap((m) => quoted(m[1]!)),
    ...[...text.matchAll(/failedSignInPath\(([^)]*)\)/g)].flatMap((m) => quoted(m[1]!)),
  ];
}

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('message files', () => {
  it('English and Turkish have the same keys, kinds and argument counts', () => {
    expect(shape(en)).toEqual(shape(tr));
  });

  it('no message is empty in either language', () => {
    for (const [lang, m] of [['tr', tr], ['en', en]] as const) {
      for (const [path, text] of leaves(m)) expect(text.trim(), `${lang}.${path}`).not.toBe('');
    }
  });

  it('English has no Turkish text left (except the name of the language Türkçe)', () => {
    const turkish = /[çğıöşüÇĞİÖŞÜ]/;
    const left = leaves(en).filter(([path, text]) => turkish.test(text) && path !== 'settings.languages.tr');
    expect(left).toEqual([]);
  });

  it('every server error code has a text in both languages, with the same {placeholders}', () => {
    const codes = Object.keys(ERRORS).sort();
    expect(Object.keys(en.errors).sort()).toEqual(codes);
    expect(Object.keys(tr.errors).sort()).toEqual(codes);
    for (const code of codes as ErrorCode[]) {
      expect(en.errors[code].trim(), code).not.toBe('');
      expect(placeholders(en.errors[code]), code).toEqual(placeholders(ERRORS[code]));
      expect(tr.errors[code], code).toBe(ERRORS[code]);
    }
  });

  it('every Google sign-in refusal has a text in both languages', () => {
    for (const code of GOOGLE_REFUSALS) {
      expect(tr.googleErrors[code], code).toBeTruthy();
      expect(en.googleErrors[code], code).toBeTruthy();
    }
    expect(Object.keys(en.googleErrors).sort()).toEqual([...GOOGLE_REFUSALS].sort());
  });

  it('every Google error code the Worker or the desktop app sends to the sign-in page has a text', () => {
    // The Worker's refuse(code) and desktopRefusal(code) are typed by GoogleRefusal; this reads the rest.
    const sent = [...Object.values(WORKER_AUTH), ...Object.values(DESKTOP_SOURCES)].flatMap(sentCodes);
    expect(sent).toContain('google-kapali'); // a literal redirect (worker/src/auth/google.ts)
    expect(sent).toContain('google-suresi-doldu'); // chosen in a ternary (desktop/src/signin.js)
    for (const code of new Set(sent)) expect(GOOGLE_REFUSALS, code).toContain(code);
  });

  it('the code guard reads literal, template and failedSignInPath codes', () => {
    expect(sentCodes("c.redirect('/login?error=google-hata')")).toEqual(['google-hata']);
    expect(sentCodes('`/login?error=${s === 400 ? \'a-b\' : "c-d"}`')).toEqual(['a-b', 'c-d']);
    expect(sentCodes("failedSignInPath(status === 400 ? 'x-y' : 'z')")).toEqual(['x-y', 'z']);
    expect(sentCodes('`/login?error=${code}`')).toEqual([]);
  });
});

describe('language choice', () => {
  it('the account choice first, then the browser language (tr* Turkish, anything else English), then Turkish', () => {
    expect(resolveLocale('en', ['tr-TR'])).toBe('en');
    expect(resolveLocale('tr', ['en-US'])).toBe('tr');
    expect(resolveLocale(undefined, ['tr-TR', 'en-US'])).toBe('tr');
    expect(resolveLocale(undefined, ['TR'])).toBe('tr');
    expect(resolveLocale(undefined, ['de-DE', 'tr-TR'])).toBe('en');
    expect(resolveLocale(undefined, ['en-GB'])).toBe('en');
    expect(resolveLocale('fr', [])).toBe('tr');
    expect(resolveLocale(null, undefined)).toBe('tr');
  });

  it('dates follow the language', () => {
    const at = Date.UTC(2026, 10, 29, 12);
    expect(formatDate(at, { dateStyle: 'long', timeZone: 'UTC' }, 'tr')).toBe('29 Kasım 2026');
    expect(formatDate(at, { dateStyle: 'long', timeZone: 'UTC' }, 'en')).toBe('November 29, 2026');
  });
});

describe('server errors on screen', () => {
  it('are shown by code in the chosen language, with their params', () => {
    expect(serverError({ error: 'Sayfa bulunamadı.', code: 'page_not_found' }, en)).toBe(en.errors.page_not_found);
    expect(serverError({ error: 'Sayfa bulunamadı.', code: 'page_not_found' }, tr)).toBe('Sayfa bulunamadı.');
    const long = serverError({ error: 'Başlık en fazla 2000 karakter olabilir.', code: 'title_too_long', params: { max: 2000 } }, en);
    expect(long).toContain('2000');
    expect(long).not.toMatch(/[çğıöşü]/);
  });

  it('a caught ApiError is read in the language asked for, by its code', () => {
    const e = new ApiError(403, 'Bu işlem için izniniz yok.', 'forbidden', null, 'Bu işlem için izniniz yok.');
    expect(errorText(e, en)).toBe(en.errors.forbidden);
    expect(errorText(e, tr)).toBe('Bu işlem için izniniz yok.');
    const long = new ApiError(400, 'x', 'token_label_length', { max: 60 }, 'Anahtar adı 1 ile 60 karakter arasında olmalı.');
    expect(errorText(long, en)).toBe('The token name must be 1 to 60 characters.');
    expect(errorText(new ApiError(409, 'Yeni.', 'brand_new_code', null, 'Yeni.'), en)).toBe('Yeni.');
    expect(errorText(new Error('plain'), en)).toBe('plain');
    expect(errorText(null, en)).toBe(en.unexpected);
  });

  it('fall back to the server text for an unknown or missing code', () => {
    expect(serverError({ error: 'Yeni bir hata.', code: 'brand_new_code' }, en)).toBe('Yeni bir hata.');
    expect(serverError({ error: 'Kodsuz.' }, en)).toBe('Kodsuz.');
    expect(serverError({ error: 'Proto.', code: '__proto__' }, en)).toBe('Proto.');
    expect(serverError(null, en)).toBeNull();
    expect(serverError({ code: 'page_not_found' }, en)).toBe(en.errors.page_not_found);
  });
});

// A pragmatic lint: user-visible text belongs in web/src/i18n. Comments are
// dropped first; what is left must not hold Turkish letters, JSX text, text
// attributes or literal toasts.

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

describe('no hard-coded user-visible text outside web/src/i18n', () => {
  const code = Object.entries(WEB_SOURCES)
    .map(([path, text]) => ({ file: path.replace('../src/', ''), text: stripComments(text) }))
    .filter(({ file }) => !file.startsWith('i18n/'));
  /** Single letters that are marks, not words (the neutral "G" of the Google button). */
  const ALLOWED_JSX_TEXT = new Set(['G']);

  it('scans the app', () => {
    expect(code.length).toBeGreaterThan(40);
  });

  it('no Turkish letters in code', () => {
    const hits = code.flatMap(({ file, text }) =>
      text.split('\n').flatMap((line, i) => (/[çğıöşüÇĞİÖŞÜ]/.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(hits).toEqual([]);
  });

  it('no words as JSX text or in text attributes', () => {
    const hits: string[] = [];
    for (const { file, text } of code) {
      if (!file.endsWith('.tsx')) continue;
      for (const m of text.matchAll(/>\s*([A-Za-z][^<>{}()=;&|]*?)\s*<\//g)) if (!ALLOWED_JSX_TEXT.has(m[1]!)) hits.push(`${file}: >${m[1]}<`);
      for (const m of text.matchAll(/\b(aria-label|title|placeholder|alt|label|hint)="([^"]*[A-Za-z][^"]*)"/g)) hits.push(`${file}: ${m[1]}="${m[2]}"`);
    }
    expect(hits).toEqual([]);
  });

  it('no literal text in toasts, confirms or alerts', () => {
    const hits = code.flatMap(({ file, text }) =>
      [...text.matchAll(/\b(toast|confirm|alert)\(\s*(['"`])([^'"`]*[A-Za-z][^'"`]*)\2/g)].map((m) => `${file}: ${m[0]}`),
    );
    expect(hits).toEqual([]);
  });
});
