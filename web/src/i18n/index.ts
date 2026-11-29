import { useSyncExternalStore } from 'react';
import { fillParams, type ErrorCode } from '@ernation/shared';
import { en } from './en';
import { tr, type Messages } from './tr';

// The interface language (Turkish or English). Which one: the account's choice
// (users.prefs.lang, Ayarlar > Tercihler), else the browser's language (tr* →
// Turkish, any other → English), else Turkish. The choice applies at once:
// components read their texts through useT() and re-render when it changes;
// code outside React reads messages() at call time. A copy in localStorage
// `ern.lang` paints the first frame (and the sign-in page) before /auth/me
// answers, like the theme; index.html sets <html lang> from it before React.

export type { Messages };
export type Locale = 'tr' | 'en';
export const LOCALES: readonly Locale[] = ['tr', 'en'];
const CATALOGS: Record<Locale, Messages> = { tr, en };
const KEY = 'ern.lang';

export const isLocale = (v: unknown): v is Locale => v === 'tr' || v === 'en';

/** The account's choice, else the first browser language (tr* → tr, others → en), else tr. */
export function resolveLocale(pref: unknown, languages: readonly string[] | undefined): Locale {
  if (isLocale(pref)) return pref;
  const first = languages?.find((l) => !!l);
  if (!first) return 'tr';
  return first.toLowerCase().startsWith('tr') ? 'tr' : 'en';
}

const browserLanguages = (): readonly string[] | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : undefined;

function readCopy(): Locale | null {
  try {
    const v = localStorage.getItem(KEY);
    return isLocale(v) ? v : null;
  } catch {
    return null;
  }
}

let locale: Locale = resolveLocale(typeof window === 'undefined' ? null : readCopy(), browserLanguages());
const listeners = new Set<() => void>();

function apply() {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

export function initLocale() {
  apply();
}

/**
 * Switch the language now and keep its local copy; `null` follows the browser
 * (an account with no choice) and drops the copy. Saving it to the account is
 * the caller's part.
 */
export function setLocale(next: Locale | null) {
  try {
    if (next === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // not saved; applies to this session
  }
  const resolved = next ?? resolveLocale(null, browserLanguages());
  if (resolved === locale) return apply();
  locale = resolved;
  apply();
  for (const l of listeners) l();
}

export const getLocale = () => locale;

/** The texts of the current language, for code outside React (read at call time). */
export const messages = (): Messages => CATALOGS[locale];

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useLocale = (): Locale => useSyncExternalStore(subscribe, getLocale, getLocale);

/** The texts of the current language; the component re-renders when the language changes. */
export function useT(): Messages {
  return CATALOGS[useLocale()];
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** A date in the current (or given) language, through Intl. */
export function formatDate(ms: number, options: Intl.DateTimeFormatOptions, lang: Locale = locale): string {
  const key = `${lang} ${JSON.stringify(options)}`;
  let f = dateFormats.get(key);
  if (!f) dateFormats.set(key, (f = new Intl.DateTimeFormat(lang, options)));
  return f.format(ms);
}

/**
 * The text for a server error body {"error", "code", "params"?}: the code's
 * text in the current language, else the server's own text; null when the
 * body is not an error.
 */
export function serverError(data: unknown, m: Messages = messages()): string | null {
  if (!data || typeof data !== 'object') return null;
  const { error, code, params } = data as { error?: unknown; code?: unknown; params?: unknown };
  if (typeof code === 'string' && Object.hasOwn(m.errors, code)) {
    return fillParams(m.errors[code as ErrorCode], params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined);
  }
  return typeof error === 'string' ? error : null;
}

/**
 * The text of a caught error in the current language, read now: an ApiError
 * by its code (so a text shown after a language change is in the new one),
 * anything else by its message.
 */
export function errorText(e: unknown, m: Messages = messages()): string {
  const err = (e ?? {}) as { code?: unknown; params?: unknown; serverText?: unknown; message?: unknown };
  if (typeof err.code === 'string') {
    const text = serverError({ code: err.code, params: err.params ?? undefined, error: err.serverText ?? err.message }, m);
    if (text) return text;
  }
  return typeof err.message === 'string' && err.message ? err.message : m.unexpected;
}
