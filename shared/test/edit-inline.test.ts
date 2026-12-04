import { describe, expect, it } from 'vitest';
import { editInline, inlineText, type InlineContent } from '../src';

// Editing rich text as plain text (P7-R92 F4): a description and a text cell are typed in a plain
// field; the change between the old text and the new one is applied to the inline content, so
// formatting, links and mentions outside the edited range survive, and a placeholder of a page the
// writer cannot see (an id-less mention) stays until its own text is edited.

const t = (text: string, styles: Record<string, unknown> = {}): InlineContent => ({ type: 'text', text, styles });
const m = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
const link = (href: string, ...content: InlineContent[]): InlineContent => ({ type: 'link', href, content: content as never });
const edit = (before: InlineContent[], text: string) => editInline(before, text);

describe('editInline', () => {
  it('an unchanged text keeps the value as it is', () => {
    const v = [t('Bkz. '), m('', 'Erişilemeyen sayfa'), t(' ve '), t('kalın', { bold: true })];
    expect(edit(v, inlineText(v))).toEqual(v);
  });

  it('typing around a mention and a placeholder keeps them and the styles', () => {
    const v = [t('Bkz. '), m('a', 'Kurallar'), t(', '), m('', 'Erişilemeyen sayfa'), t(' son', { bold: true })];
    expect(edit(v, 'Bakınız: Kurallar, Erişilemeyen sayfa son')).toEqual([t('Bakınız: '), m('a', 'Kurallar'), t(', '), m('', 'Erişilemeyen sayfa'), t(' son', { bold: true })]);
    expect(edit(v, 'Bkz. Kurallar, Erişilemeyen sayfa sonra')).toEqual([t('Bkz. '), m('a', 'Kurallar'), t(', '), m('', 'Erişilemeyen sayfa'), t(' sonra', { bold: true })]);
  });

  it('editing inside a mention removes it as a whole; the typed text takes its place', () => {
    const v = [t('Bkz. '), m('a', 'Kurallar'), t('.')];
    expect(edit(v, 'Bkz. Kural.')).toEqual([t('Bkz. Kural.')]);
    expect(edit(v, 'Bkz. .')).toEqual([t('Bkz. .')]);
  });

  it('links keep their address around an edit inside them', () => {
    const v = [t('Bak: '), link('https://ornek.test', t('bağlantı')), t('!')];
    expect(edit(v, 'Bak: bağlantılar!')).toEqual([t('Bak: '), link('https://ornek.test', t('bağlantılar')), t('!')]);
  });

  it('a new value from nothing is one text run; clearing everything is empty', () => {
    expect(edit([], 'Yeni')).toEqual([t('Yeni')]);
    expect(edit([t('Eski'), m('', 'Erişilemeyen sayfa')], '')).toEqual([]);
  });

  it('never splits a surrogate pair', () => {
    const v = [t('a😀b')];
    expect(edit(v, 'a😃b')).toEqual([t('a😃b')]);
  });

  it('the result always reads as the typed text (random edits)', () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
    const words = ['a', 'bc', 'çğ', '😀', ' ', 'Kurallar', ''];
    for (let k = 0; k < 400; k++) {
      const v: InlineContent[] = Array.from({ length: 1 + rnd(5) }, () => {
        const w = words[rnd(words.length)]!;
        const r = rnd(4);
        return r === 0 ? m(rnd(2) ? 'x' : '', w) : r === 1 ? link('https://o.test', t(w || 'l')) : t(w, rnd(2) ? { bold: true } : {});
      });
      const old = inlineText(v);
      const i = rnd(old.length + 1);
      const j = i + rnd(old.length - i + 1);
      const typed = old.slice(0, i) + words[rnd(words.length)] + old.slice(j);
      expect(inlineText(edit(v, typed)), JSON.stringify({ v, typed })).toBe(typed);
    }
  });
});

