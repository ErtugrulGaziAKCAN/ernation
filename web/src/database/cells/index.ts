import {
  displayText,
  formatNumber,
  parseDateValue,
  READ_ONLY_TYPES,
  type Computed,
  type FileValue,
  type Locale,
  type OptionColor,
  type PropertyDef,
  isObj,
  TEMPLATE_ME,
  TEMPLATE_NOW,
  TEMPLATE_TODAY,
} from '@ernation/shared';
import type { DbRow } from '../../api';
import type { Messages } from '../../i18n';
import { hiddenCount, visibleIds } from '../db-store';

// What a cell shows (Plan 4 Task 10), as data: the table and the row page draw it (CellContent),
// the cell editors (TextCell, SelectCell, …) open on it. Pure, so it is unit tested
// (web/test/db-cells.test.ts). Texts go through shared/src/database/display.ts (Intl).

export type CellCtx = {
  m: Messages;
  locale: Locale;
  /** The reader's IANA zone. */
  tz: string;
  now: number;
  /** People the reader may list (GET /api/users), for names. */
  users: ReadonlyMap<string, { name: string; email: string }>;
  /** Names of the people the shown rows name whom the reader may not list (the answer's `people`), for cells only. */
  names?: Readonly<Record<string, string>>;
  /** Titles of related pages the reader can see. */
  titles: ReadonlyMap<string, string>;
  /** A database template's page (Plan 6 Task 8): people cells offer "Ben", date cells "Bugün" and "Şimdi". */
  template?: boolean;
};

export type Tag = { id: string; name: string; className: string };
export type CellView =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'number'; text: string; bar?: number; ring?: number; color: OptionColor }
  | { kind: 'tags'; tags: Tag[] }
  | { kind: 'people'; people: { id: string; name: string }[] }
  | { kind: 'pages'; pages: { id: string; title: string }[]; hidden: number; hiddenText: string | null }
  | { kind: 'check'; checked: boolean }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'files'; files: FileValue[] }
  | { kind: 'restricted'; text: string }
  | { kind: 'error'; text: string; tip: string };

/** An option tag's classes: its colour's ink on its tertiary background (theme.css `--<color>-bg3`). */
export const tagClass = (color: OptionColor) => `db-tag tag-${color}`;


/** The value of a property on a row: page fields for titles, IDs, times and authors, else the row's values. */
export function valueOf(prop: PropertyDef, row: DbRow): unknown {
  switch (prop.type) {
    case 'title':
      return row.title;
    case 'created_time':
      return row.created_at;
    case 'last_edited_time':
      return row.edited_at;
    case 'created_by':
      return row.created_by;
    case 'last_edited_by':
      return row.edited_by;
    default:
      return row.values[prop.id];
  }
}

/** Whether the property's value can be written here (title included; computed and automatic ones never). */
export const writable = (prop: PropertyDef) => !READ_ONLY_TYPES.has(prop.type);

/** A url value's address: http(s) as written, a bare host with https://; other schemes are not links. */
export function urlHref(text: string): string | null {
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  return `https://${text}`;
}

/** A formula error's reason, as its tooltip. */
export function formulaErrorText(m: Messages, c: Extract<Computed, { t: 'error' }>): string {
  const e = m.database.formulaErrors;
  const p = c.params ?? {};
  const s = (k: string) => String(p[k] ?? '');
  // Types in the reader's words ("sayı"); the checker's character offset counts from 0.
  const type = (k: string) => m.database.formula.types[s(k)] ?? s(k);
  switch (c.code) {
    case 'syntax':
      return e.syntax(Number(p.at ?? 0) + 1);
    case 'unknown_function':
      return e.unknown_function(s('name'));
    case 'unknown_property':
      return e.unknown_property(s('name'));
    case 'type':
      return e.type(type('expected'), type('got'));
    default:
      return e[c.code];
  }
}

// A template's "Ben" (Plan 6 Task 8) reads as the word, never as a person.
const people = (ids: string[], ctx: CellCtx): CellView =>
  ids.length ? { kind: 'people', people: ids.map((id) => ({ id, name: id === TEMPLATE_ME ? ctx.m.templates.me : (ctx.users.get(id)?.name ?? ctx.names?.[id] ?? '') })) } : { kind: 'empty' };

function computedView(prop: PropertyDef, c: unknown, ctx: CellCtx): CellView {
  if (!isObj(c)) return { kind: 'empty' };
  const v = c as Computed;
  switch (v.t) {
    case 'error':
      return v.code === 'restricted' ? { kind: 'restricted', text: ctx.m.database.restricted } : { kind: 'error', text: ctx.m.database.formulaError, tip: formulaErrorText(ctx.m, v) };
    case 'empty':
      return { kind: 'empty' };
    case 'boolean':
      return { kind: 'check', checked: v.v };
    case 'person':
      return people([v.v], ctx);
    default: {
      const text = displayText(prop, c, ctx);
      return text ? { kind: 'text', text } : { kind: 'empty' };
    }
  }
}

/** What the cell of `prop` on `row` shows. */
export function cellView(prop: PropertyDef, row: DbRow, ctx: CellCtx): CellView {
  const value = valueOf(prop, row);
  switch (prop.type) {
    case 'unique_id':
      return row.unique_id ? { kind: 'text', text: row.unique_id } : { kind: 'empty' };
    case 'formula':
    case 'rollup':
      return computedView(prop, value, ctx);
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return { kind: 'empty' };
      const cfg = prop.config;
      const text = formatNumber(value, cfg, ctx.locale);
      const share = Math.max(0, Math.min(1, value / (cfg.divide_by || 1)));
      return { kind: 'number', text, color: cfg.color, ...(cfg.show_as === 'bar' ? { bar: share } : cfg.show_as === 'ring' ? { ring: share } : {}) };
    }
    case 'select':
    case 'status':
    case 'multi_select': {
      const ids = prop.type === 'multi_select' ? visibleIds(value) : typeof value === 'string' ? [value] : [];
      const tags = ids.flatMap((id) => {
        const o = prop.config.options.find((x) => x.id === id);
        return o ? [{ id: o.id, name: o.name, className: tagClass(o.color) }] : [];
      });
      return tags.length ? { kind: 'tags', tags } : { kind: 'empty' };
    }
    case 'people':
      return people(visibleIds(value), ctx);
    case 'created_by':
    case 'last_edited_by':
      return typeof value === 'string' && value ? people([value], ctx) : { kind: 'empty' };
    case 'relation': {
      const ids = visibleIds(value);
      const hidden = hiddenCount(value);
      if (!ids.length && !hidden) return { kind: 'empty' };
      return { kind: 'pages', pages: ids.map((id) => ({ id, title: ctx.titles.get(id) ?? '' })), hidden, hiddenText: hidden ? ctx.m.database.relationHidden(hidden) : null };
    }
    case 'checkbox':
      return { kind: 'check', checked: value === true };
    case 'files':
      return Array.isArray(value) && value.length ? { kind: 'files', files: value as FileValue[] } : { kind: 'empty' };
    case 'url':
    case 'email':
    case 'phone': {
      if (typeof value !== 'string' || !value) return { kind: 'empty' };
      const href = prop.type === 'email' ? `mailto:${value}` : prop.type === 'phone' ? `tel:${value.replace(/[^+\d]/g, '')}` : urlHref(value);
      return href ? { kind: 'link', text: value, href } : { kind: 'text', text: value };
    }
    case 'date': {
      // A template's "Bugün" and "Şimdi" (Plan 6 Task 8): the day or minute the template is used.
      if (isObj(value) && (value.start === TEMPLATE_TODAY || value.start === TEMPLATE_NOW)) {
        return { kind: 'text', text: value.start === TEMPLATE_TODAY ? ctx.m.templates.today : ctx.m.templates.now };
      }
      if (!parseDateValue(value)) return { kind: 'empty' };
      return { kind: 'text', text: displayText(prop, value, ctx) };
    }
    default: {
      const text = displayText(prop, value, ctx);
      return text ? { kind: 'text', text } : { kind: 'empty' };
    }
  }
}
