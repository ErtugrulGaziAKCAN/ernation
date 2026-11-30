import { ICON_COLORS, type IconColor } from '@ernation/shared';

// Page icon values (Plan 3 Task 9), stored in `pages.icon` and checked again by the Worker
// (worker/src/pages/write.ts):
//   · an emoji, as typed;
//   · `icon:<lucide name>:<colour>`, a Lucide icon in `default` or a block colour;
//   · `file:<page id>/<file id>`, an image uploaded to a page (served at /api/files/…);
//   · `url:<https address>`, an image on the web.
// Anything else draws the page glyph: a value another client stored is never loaded from an
// address that is not https.

export { ICON_COLORS, type IconColor };

export type PageIconValue = { kind: 'emoji'; emoji: string } | { kind: 'icon'; name: string; color: string } | { kind: 'image'; src: string } | null;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_REF = new RegExp(`^file:(${UUID})/(${UUID})$`);
const FILE_URL = new RegExp(`^/api/files/(${UUID})/(${UUID})$`);
const LUCIDE = /^icon:([a-z0-9]+(?:-[a-z0-9]+)*):([a-z]+)$/;
/** A short run of pictographs, flags or keycaps (with their joiners, skin tones and selectors). */
const EMOJI = /^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}#*0-9])+$/u;
const PICTURE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u;

/** The address of `url:<https address>`, or null. */
export function httpsAddress(v: string): string | null {
  if (!v.startsWith('url:https://') || /[\s\p{Cc}]/u.test(v)) return null;
  try {
    const u = new URL(v.slice(4));
    return u.protocol === 'https:' && u.hostname ? v.slice(4) : null;
  } catch {
    return null;
  }
}

/** Where a `file:` or `url:` value is loaded from (an icon or a cover image), or null. */
export function imageSource(v: string): string | null {
  const file = FILE_REF.exec(v);
  if (file) return `/api/files/${file[1]}/${file[2]}`;
  return httpsAddress(v);
}

/** True for exactly an uploaded file's address, `/api/files/<page uuid>/<file uuid>` (no other path). */
export const isFileUrl = (v: unknown): v is string => typeof v === 'string' && FILE_URL.test(v);

/** The page an uploaded file's address belongs to, or null. */
export const filePageOf = (v: unknown): string | null => (typeof v === 'string' ? (FILE_URL.exec(v)?.[1] ?? null) : null);

/** The `file:` value of an uploaded file's address (`/api/files/<page>/<file>`). */
export function fileValue(url: string): string | null {
  const m = FILE_URL.exec(url);
  return m ? `file:${m[1]}/${m[2]}` : null;
}

/** A stored icon value as something to draw, or null for none (and for anything unknown). */
export function parseIcon(v: string | null | undefined): PageIconValue {
  if (!v) return null;
  const lucide = LUCIDE.exec(v);
  if (lucide) return (ICON_COLORS as readonly string[]).includes(lucide[2]!) ? { kind: 'icon', name: lucide[1]!, color: lucide[2]! } : null;
  if (/^(icon|file|url):/.test(v)) {
    const src = imageSource(v);
    return src ? { kind: 'image', src } : null;
  }
  return Array.from(v).length <= 16 && EMOJI.test(v) && PICTURE.test(v) ? { kind: 'emoji', emoji: v } : null;
}

/** The stored value of an emoji or a Lucide icon. */
export function iconValue(v: { kind: 'emoji'; emoji: string } | { kind: 'icon'; name: string; color: string }): string {
  return v.kind === 'emoji' ? v.emoji : `icon:${v.name}:${v.color}`;
}

/** An https address typed into a "Bağlantı" field as an icon or cover value, or null. */
export function linkValue(typed: string): string | null {
  const v = `url:${typed.trim()}`;
  return httpsAddress(v) ? v : null;
}
