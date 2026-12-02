import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DatabaseDescription, descriptionWrite } from '../src/database/DatabaseDescription';
import { setLocale } from '../src/i18n';

// A database's description under its title (P7-R78): shown to every reader, edited in place by
// anyone with edit access; the field edits its text, and only a changed text is written.

const text = (t: string) => ({ type: 'text' as const, text: t, styles: {} });

describe('descriptionWrite', () => {
  it('the value a typed text writes: none when unchanged, null when blank, else one text run', () => {
    expect(descriptionWrite(null, '')).toBeUndefined();
    expect(descriptionWrite(null, '   ')).toBeUndefined();
    expect(descriptionWrite([text('Aynı')], 'Aynı')).toBeUndefined();
    expect(descriptionWrite([text('Eski')], '')).toBeNull();
    expect(descriptionWrite([text('Eski')], ' \n ')).toBeNull();
    expect(descriptionWrite(null, 'Yeni açıklama')).toEqual([text('Yeni açıklama')]);
    expect(descriptionWrite([text('Eski')], 'İki\nsatır')).toEqual([text('İki\nsatır')]);
  });
});

describe('DatabaseDescription', () => {
  it('shows the text to a reader; an editor with none gets "Açıklama ekle"; a reader with none sees nothing', () => {
    setLocale('tr');
    const shown = renderToStaticMarkup(<DatabaseDescription db="d" value={[text('Mekanikler')]} canEdit={false} />);
    expect(shown).toContain('data-testid="db-description"');
    expect(shown).toContain('Mekanikler');
    expect(shown).not.toContain('role="button"');
    const editable = renderToStaticMarkup(<DatabaseDescription db="d" value={[text('Mekanikler')]} canEdit />);
    expect(editable).toContain('role="button"');
    expect(editable).toContain('aria-label="Açıklamayı düzenle"');
    const empty = renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit />);
    expect(empty).toContain('data-testid="db-description-add"');
    expect(empty).toContain('Açıklama ekle');
    expect(renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit={false} />)).toBe('');
    setLocale('en');
    expect(renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit />)).toContain('Add a description');
    setLocale('tr');
  });
});
