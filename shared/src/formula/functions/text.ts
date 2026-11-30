// Text: length, substring, contains, lower, upper, repeat, trim, split, format, join, toNumber.
// (replace and replaceAll take patterns: regex.ts.) Lengths and positions count UTF-16 code
// units, as Notion's JavaScript engine does. lower/upper are locale-free, like Notion's.
import type { Computed } from '../../database';
import { formatValue, pointMs, TooComplex } from '../eval';
import { FORMULA_MAX_TEXT, type Registry } from '../types';
import { ArgType, define, EMPTY, finite, isList, items, loose, num, text } from './util';

const str = (v: string): Computed => ({ t: 'text', v });

function toNumber(v: Computed): Computed {
  switch (v.t) {
    case 'number':
      return v;
    case 'text':
      return finite(parseFloat(v.v.trim()));
    case 'boolean':
      return { t: 'number', v: v.v ? 1 : 0 };
    case 'date':
      return { t: 'number', v: pointMs(v.v.start, v.v.tz) };
    case 'empty':
      return EMPTY;
    default:
      throw new ArgType('text', v.t);
  }
}

export function registerText(r: Registry): void {
  define(r, 'length', {
    params: ['any'],
    returns: ([t], fail) => (t === 'text' || loose(t!) || isList(t!) ? 'number' : fail('text', t!)),
    run: ([v]) => ({ t: 'number', v: v!.t === 'list' ? v!.v.length : text(v!).length }),
  });
  define(r, 'substring', {
    params: ['text', 'number'],
    optional: ['number'],
    returns: 'text',
    run: ([s, start, end]) => str(text(s!).substring(num(start!), end ? num(end) : undefined)),
  });
  define(r, 'contains', { params: ['text', 'text'], returns: 'boolean', run: ([s, part]) => ({ t: 'boolean', v: text(s!).includes(text(part!)) }) });
  define(r, 'lower', { params: ['text'], returns: 'text', run: ([s]) => str(text(s!).toLowerCase()) });
  define(r, 'upper', { params: ['text'], returns: 'text', run: ([s]) => str(text(s!).toUpperCase()) });
  define(r, 'trim', { params: ['text'], returns: 'text', run: ([s]) => str(text(s!).trim()) });
  define(r, 'repeat', {
    params: ['text', 'number'],
    returns: 'text',
    run: ([s, times]) => {
      const t = text(s!);
      const k = Math.trunc(num(times!));
      if (k <= 0 || t === '') return str('');
      // Refused before it is built: repeat("a", 1e7) must not allocate 10 MB first.
      if (t.length * k > FORMULA_MAX_TEXT) throw new TooComplex();
      return str(t.repeat(k));
    },
  });
  define(r, 'split', {
    params: ['text', 'text'],
    returns: { list: 'text' },
    run: ([s, sep]) => ({ t: 'list', v: text(s!).split(text(sep!)).map(str) }),
  });
  define(r, 'format', {
    params: ['any'],
    returns: 'text',
    run: ([v], ctx) => (v!.t === 'text' ? v! : str(formatValue(v!, ctx))),
  });
  define(r, 'join', {
    params: [{ list: 'any' }, 'text'],
    returns: 'text',
    run: ([list, sep], ctx) => {
      const glue = text(sep!);
      const parts: string[] = [];
      let size = 0;
      for (const item of items(list!)) {
        const s = formatValue(item, ctx);
        size += s.length + glue.length;
        if (size > FORMULA_MAX_TEXT + glue.length) throw new TooComplex();
        parts.push(s);
      }
      return str(parts.join(glue));
    },
  });
  define(r, 'toNumber', {
    params: ['any'],
    returns: ([t], fail) => (t === 'text' || t === 'number' || t === 'boolean' || t === 'date' || loose(t!) ? 'number' : fail('text', t!)),
    run: ([v]) => toNumber(v!),
  });
}
