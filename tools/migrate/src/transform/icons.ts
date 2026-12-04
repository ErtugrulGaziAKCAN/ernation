// Page and database icons and covers (Plan 8 Task 9, F40) in ErNation's stored forms
// (web/src/page/icons.ts): an emoji, `icon:<lucide>:<colour>`, `url:https://…`, or — until the
// loader uploads the file and swaps in `file:<page>/<file>` (Task 10) — `ernfile:<sourceKey>`.
// Notion's own icon and cover files are never copied (spec §2): a built-in Notion icon becomes a
// Lucide icon or an emoji, else nothing, and is reported.
import { createHash } from 'node:crypto';
import { ICON_COLORS } from '@ernation/shared';
import { report, type TransformBase } from './rich-text';

export type IconCtx = Pick<TransformBase, 'report'> & { pageId: string };

/** A Notion file object (`type: 'file'`): a signed address that expires within an hour. */
export type NotionFile = { url: string; expiry_time?: string };
/** A page icon or cover as Notion reads it. */
export type NotionIcon =
  | { type: 'emoji'; emoji: string }
  | { type: 'external'; external: { url: string } }
  | { type: 'file'; file: NotionFile }
  | { type: 'custom_emoji'; custom_emoji: { id?: string; name?: string; url?: string } }
  | { type: 'icon'; icon: { name?: string; color?: string } };
export type NotionCover = Extract<NotionIcon, { type: 'external' | 'file' }>;

/**
 * The key of an uploaded Notion file: SHA-256 of its address without the query (the signature
 * changes with every read, the path does not). Task 7's extract stores the bytes under it and
 * Task 10 uploads each key once.
 */
export function fileSourceKey(url: string): string {
  const q = url.indexOf('?');
  return createHash('sha256')
    .update(q < 0 ? url : url.slice(0, q))
    .digest('hex');
}

/** Notion's built-in icons (`/icons/<name>_<colour>.svg`) by name → the Lucide icon ErNation draws. */
export const NOTION_ICON_LUCIDE: Readonly<Record<string, string>> = {
  'alert': 'triangle-alert',
  'archive': 'archive',
  'arrow-right': 'arrow-right',
  'bell': 'bell',
  'book': 'book',
  'book-closed': 'book',
  'bookmark': 'bookmark',
  'briefcase': 'briefcase',
  'bug': 'bug',
  'calendar': 'calendar',
  'calendar-day': 'calendar-days',
  'camera': 'camera',
  'chart-bar': 'chart-bar',
  'chart-line': 'chart-line',
  'chart-pie': 'chart-pie',
  'chat': 'message-circle',
  'checklist': 'list-checks',
  'checkmark': 'check',
  'checkmark-square': 'square-check',
  'clipboard': 'clipboard',
  'clipping': 'scissors',
  'clock': 'clock',
  'cloud': 'cloud',
  'code': 'code',
  'compass': 'compass',
  'compose': 'square-pen',
  'credit-card': 'credit-card',
  'crown': 'crown',
  'database': 'database',
  'document': 'file-text',
  'documents': 'files',
  'dollar': 'dollar-sign',
  'drafts': 'notebook',
  'exclamation-mark': 'circle-alert',
  'eye': 'eye',
  'film': 'film',
  'fire': 'flame',
  'flag': 'flag',
  'folder': 'folder',
  'gear': 'settings',
  'gift': 'gift',
  'globe': 'globe',
  'graduate': 'graduation-cap',
  'hammer': 'hammer',
  'headphones': 'headphones',
  'heart': 'heart',
  'home': 'house',
  'hourglass': 'hourglass',
  'image': 'image',
  'inbox': 'inbox',
  'info': 'info',
  'info-alternate': 'info',
  'key': 'key',
  'kanban': 'kanban',
  'laptop': 'laptop',
  'leaf': 'leaf',
  'light-bulb': 'lightbulb',
  'lightbulb': 'lightbulb',
  'link': 'link',
  'list': 'list',
  'list-numbered': 'list-ordered',
  'location': 'map-pin',
  'lock': 'lock',
  'mail': 'mail',
  'map': 'map',
  'map-pin': 'map-pin',
  'megaphone': 'megaphone',
  'microphone': 'mic',
  'moon': 'moon',
  'music': 'music',
  'newspaper': 'newspaper',
  'notebook': 'notebook',
  'paperclip': 'paperclip',
  'pencil': 'pencil',
  'people': 'users',
  'person': 'user',
  'phone': 'phone',
  'photo': 'image',
  'pizza': 'pizza',
  'question-mark': 'circle-help',
  'rocket': 'rocket',
  'search': 'search',
  'shield': 'shield',
  'shopping-cart': 'shopping-cart',
  'sparkles': 'sparkles',
  'star': 'star',
  'sticky-note': 'sticky-note',
  'sun': 'sun',
  'sync': 'refresh-cw',
  'table': 'table',
  'tag': 'tag',
  'target': 'target',
  'terminal': 'terminal',
  'thought': 'message-circle',
  'thumbs-up': 'thumbs-up',
  'timer': 'timer',
  'trash': 'trash-2',
  'trophy': 'trophy',
  'user': 'user',
  'video-camera': 'video',
  'warning': 'triangle-alert',
  'wrench': 'wrench',
  'zap': 'zap',
};

/** Built-in icons with no fitting Lucide icon → an emoji (reported `icon:emoji_fallback`). */
export const NOTION_ICON_EMOJI: Readonly<Record<string, string>> = {
  'soccer': '⚽',
  'soccer-ball': '⚽',
  'basketball': '🏀',
  'confetti': '🎉',
  'balloon': '🎈',
  'fireworks': '🎆',
  'medal': '🏅',
  'rainbow': '🌈',
};

/** Notion's icon colours → ICON_COLORS (`lightgray`, Notion's default, is the text colour). */
function iconColor(c: string | undefined): string {
  if (c === undefined || c === 'lightgray' || c === 'default') return 'default';
  return (ICON_COLORS as readonly string[]).includes(c) ? c : 'default';
}

/** `/icons/<name>_<colour>.svg` on notion.so (absolute or relative) → its name and colour, else null. */
function builtInIcon(url: string): { name: string; color: string | undefined } | null {
  const m = /^(?:https:\/\/(?:www\.)?notion\.so)?\/icons\/([a-z0-9-]+?)(?:_([a-z]+))?\.svg(?:[?#].*)?$/i.exec(url.trim());
  return m ? { name: m[1]!.toLowerCase(), color: m[2]?.toLowerCase() } : null;
}

function namedIcon(name: string, color: string | undefined, ctx: IconCtx): string | null {
  if (Object.hasOwn(NOTION_ICON_LUCIDE, name)) return `icon:${NOTION_ICON_LUCIDE[name]}:${iconColor(color)}`;
  if (Object.hasOwn(NOTION_ICON_EMOJI, name)) {
    const emoji = NOTION_ICON_EMOJI[name]!;
    report(ctx, 'icon:emoji_fallback', ctx.pageId, name);
    return emoji;
  }
  report(ctx, 'icon:notion', ctx.pageId, name);
  return null;
}

/** `url:<address>` for an https address with a host and no spaces or control characters (web/src/page/icons.ts httpsAddress), else null + `icon:insecure_url`. */
function httpsValue(url: string, ctx: IconCtx): string | null {
  const ok = (() => {
    if (/[\s\p{Cc}]/u.test(url)) return false;
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && u.hostname !== '';
    } catch {
      return false;
    }
  })();
  if (ok) return `url:${url}`;
  report(ctx, 'icon:insecure_url', ctx.pageId);
  return null;
}

/**
 * A Notion icon → ErNation's icon value: an emoji as it is; a built-in Notion icon → its Lucide
 * icon in the mapped colour, else its emoji (`icon:emoji_fallback`), else null (`icon:notion`); a
 * custom emoji → null (`icon:custom_emoji`); an uploaded file → `ernfile:<sourceKey>`; an
 * external https address → `url:https://…`; anything else → null (`icon:insecure_url`).
 */
export function mapIcon(icon: NotionIcon | null | undefined, ctx: IconCtx): string | null {
  if (!icon) return null;
  switch (icon.type) {
    case 'emoji':
      return icon.emoji || null;
    case 'icon':
      return icon.icon.name ? namedIcon(icon.icon.name.toLowerCase(), icon.icon.color, ctx) : null;
    case 'custom_emoji':
      report(ctx, 'icon:custom_emoji', ctx.pageId, icon.custom_emoji.name || icon.custom_emoji.id);
      return null;
    case 'file':
      return icon.file.url ? `ernfile:${fileSourceKey(icon.file.url)}` : null;
    case 'external': {
      const url = icon.external.url ?? '';
      const named = builtInIcon(url);
      return named ? namedIcon(named.name, named.color, ctx) : httpsValue(url, ctx);
    }
    default:
      return null;
  }
}

/**
 * A callout's icon: ErNation's callout draws an emoji only. An emoji is kept; a built-in Notion
 * icon with an emoji fallback gives that emoji (`icon:emoji_fallback`); any other icon gives null
 * (the callout's default 💡) and is reported — `icon:custom_emoji` for a custom emoji, else
 * `icon:notion` with the icon's name or kind.
 */
export function calloutIcon(icon: NotionIcon | null | undefined, ctx: IconCtx): string | null {
  if (!icon) return null;
  if (icon.type === 'emoji') return icon.emoji || null;
  if (icon.type === 'custom_emoji') {
    report(ctx, 'icon:custom_emoji', ctx.pageId, icon.custom_emoji.name || icon.custom_emoji.id);
    return null;
  }
  const named = icon.type === 'icon' ? (icon.icon.name ? { name: icon.icon.name.toLowerCase() } : null) : icon.type === 'external' ? builtInIcon(icon.external.url ?? '') : null;
  if (named && Object.hasOwn(NOTION_ICON_EMOJI, named.name)) {
    report(ctx, 'icon:emoji_fallback', ctx.pageId, named.name);
    return NOTION_ICON_EMOJI[named.name]!;
  }
  report(ctx, 'icon:notion', ctx.pageId, named?.name ?? icon.type);
  return null;
}

/**
 * A Notion cover → ErNation's cover value: an uploaded file → `ernfile:<sourceKey>`; one of
 * Notion's gallery covers (`/images/page-cover/…`) → null (`cover:notion_gallery`); an external
 * https address → `url:https://…`; anything else → null (`icon:insecure_url`).
 */
export function mapCover(cover: NotionCover | null | undefined, ctx: IconCtx): string | null {
  if (!cover) return null;
  if (cover.type === 'file') return cover.file.url ? `ernfile:${fileSourceKey(cover.file.url)}` : null;
  if (cover.type !== 'external') return null;
  const url = cover.external.url ?? '';
  if (/^(?:https:\/\/(?:www\.)?notion\.so)?\/images\/page-cover\//i.test(url.trim())) {
    report(ctx, 'cover:notion_gallery', ctx.pageId);
    return null;
  }
  return httpsValue(url, ctx);
}
