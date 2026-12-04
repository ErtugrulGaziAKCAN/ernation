// The row values search reads (Plan 6 Task 1, `pages.search_props`; parity §2.18 "alan değerlerine
// bakar"): text values only. Option names, people, numbers, dates and computed values are not
// indexed ("seçim değerlerini dizinlemez").
import type { InlineContent } from '../blocks/types';
import { inlineSearchText } from '../blocks/text';
import { normalizeForSearch } from '../search';
import { isObj } from './schema';
import { MAX_TEXT_CHARS, type PropertyDef, type PropertyType, type Schema } from './types';

/** The property types whose values search reads. */
export const SEARCHED_TYPES: ReadonlySet<PropertyType> = new Set(['rich_text', 'url', 'email', 'phone', 'place']);

/** Characters of `search_props` a row keeps. */
export const MAX_SEARCH_PROPS = MAX_TEXT_CHARS;

function valueText(p: PropertyDef, v: unknown): string {
  switch (p.type) {
    case 'rich_text':
      // Page-mention labels are left out, as in page bodies (F1).
      return Array.isArray(v) ? inlineSearchText(v.filter(isObj) as InlineContent[]) : '';
    case 'url':
    case 'email':
    case 'phone':
      return typeof v === 'string' ? v : '';
    case 'place': {
      if (!isObj(v)) return '';
      return [v.name, v.address].filter((x): x is string => typeof x === 'string' && x !== '').join(' ');
    }
    default:
      return '';
  }
}

/**
 * A row's `search_props`: its rich_text (plain text), url, email, phone and place (name and
 * address) values in schema order, one per line, folded (`normalizeForSearch`) and cut to
 * 20,000 characters. A value whose shape does not fit its property's type adds nothing.
 */
export function searchPropsText(schema: Schema, props: Record<string, unknown>): string {
  const lines: string[] = [];
  let n = 0;
  for (const p of schema.properties) {
    if (n >= MAX_SEARCH_PROPS) break;
    if (!Object.hasOwn(props, p.id)) continue;
    const text = valueText(p, props[p.id]).replace(/\u0000/g, '');
    if (text === '') continue;
    lines.push(text);
    n += text.length + 1;
  }
  return normalizeForSearch(lines.join('\n')).slice(0, MAX_SEARCH_PROPS);
}
