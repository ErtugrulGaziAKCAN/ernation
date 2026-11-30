// Styled text: style(text, "b" | "i" | "u" | "s" | "c" | colour | colour_background …),
// unstyle(text, styles…?) and link(label, url). Colours are the block colours; the result keeps
// its plain text in `v` and its runs in `s` (BlockNote inline content).
import { BLOCK_COLORS } from '../../blocks/spec';
import type { InlineContent, StyledText, Styles } from '../../blocks/types';
import type { Computed } from '../../database';
import { isScriptUrl } from '../../database/values';
import { formatValue, spend, spendText, textOut } from '../eval';
import type { Registry, StepBudget } from '../types';
import { define, text } from './util';

type TextValue = Extract<Computed, { t: 'text' }>;

const FLAGS: Record<string, 'bold' | 'italic' | 'underline' | 'strike' | 'code'> = { b: 'bold', i: 'italic', u: 'underline', s: 'strike', c: 'code' };
const COLORS: ReadonlySet<string> = new Set(BLOCK_COLORS);

/** The styles a list of style names sets; unknown names are ignored. */
function stylesOf(names: string[]): Styles {
  const out: Styles = {};
  for (const n of names) {
    if (n.length > 24) continue; // longer than any style name ("yellow_background"): unread
    const flag = Object.hasOwn(FLAGS, n) ? FLAGS[n] : undefined; // not "toString" and the like
    if (flag) out[flag] = true;
    else if (COLORS.has(n)) out.textColor = n;
    else if (n.endsWith('_background') && COLORS.has(n.slice(0, -'_background'.length))) out.backgroundColor = n.slice(0, -'_background'.length);
  }
  return out;
}

const runs = (t: TextValue): InlineContent[] => t.s ?? (t.v ? [{ type: 'text', text: t.v, styles: {} }] : []);

function mapRuns(t: TextValue, f: (s: StyledText) => StyledText): InlineContent[] {
  return runs(t).map((item) => {
    if (item.type === 'text') return f(item);
    if (item.type === 'link') return { ...item, content: item.content.map(f) };
    return item;
  });
}

/** A styled result: its text length and its runs spend from the budget (P4-R54). */
function styled(budget: StepBudget, v: string, s?: InlineContent[]): Computed {
  textOut(budget, v);
  if (!s) return { t: 'text', v };
  spend(budget, s.length / 8);
  return { t: 'text', v, s };
}

const plainRuns = (s: InlineContent[]) => s.every((i) => i.type === 'text' && Object.keys(i.styles).length === 0);

export function registerStyle(r: Registry): void {
  define(r, 'style', {
    params: ['any'],
    rest: 'text',
    returns: 'text',
    run: ([v, ...names], ctx) => {
      const base: TextValue = v!.t === 'text' ? v! : { t: 'text', v: formatValue(v!, ctx) };
      const add = stylesOf(names.map(text));
      return styled(ctx.budget, base.v, mapRuns(base, (s) => ({ ...s, styles: { ...s.styles, ...add } })));
    },
  });
  define(r, 'unstyle', {
    params: ['text'],
    rest: 'text',
    returns: 'text',
    run: ([v, ...names], ctx) => {
      const t = v!.t === 'text' ? v! : { t: 'text' as const, v: text(v!) };
      if (!names.length || !t.s) return { t: 'text', v: t.v };
      const drop = Object.keys(stylesOf(names.map(text))) as (keyof Styles)[];
      const s = mapRuns(t, (run) => {
        const styles = { ...run.styles };
        for (const k of drop) delete styles[k];
        return { ...run, styles };
      });
      return plainRuns(s) ? { t: 'text', v: t.v } : styled(ctx.budget, t.v, s);
    },
  });
  // A javascript:, data: or vbscript: address stays plain text (as url values refuse them).
  define(r, 'link', {
    params: ['text', 'text'],
    returns: 'text',
    run: ([label, url], ctx) => {
      const raw = text(url!);
      spendText(ctx.budget, raw.length); // trimmed and checked for a script address
      const href = raw.trim();
      const l = label!.t === 'text' ? label! : { t: 'text' as const, v: '' };
      const shown: TextValue = l.v === '' ? { t: 'text', v: href } : l;
      if (href === '' || isScriptUrl(href)) return { t: 'text', v: shown.v };
      const content = runs(shown).filter((i): i is StyledText => i.type === 'text');
      return styled(ctx.budget, shown.v, [{ type: 'link', href, content }]);
    },
  });
}
