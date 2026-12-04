// @vitest-environment jsdom
import './jsdom-editor-env';
import type { InlineContent } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api';
import { DatabaseDescription, descriptionWrite } from '../src/database/DatabaseDescription';
import { setLocale } from '../src/i18n';

// A database's description under its title (P7-R78, P7-R92): shown to every reader with its links
// and mentions followable, edited in place by anyone with edit access. The field edits its text
// and the change is applied to the rich text, so formatting, links, mentions and the placeholder of
// a page the writer cannot see survive an edit around them (F4); the save names the schema version
// the tab read, and a stale one reads the database again (F6).

const text = (t: string, styles: Record<string, unknown> = {}): InlineContent => ({ type: 'text', text: t, styles });
const mention = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
const placeholder = mention('', 'Erişilemeyen sayfa');

describe('descriptionWrite', () => {
  it('the value a typed text writes: none when unchanged, null when blank, else the edited rich text', () => {
    expect(descriptionWrite(null, '')).toBeUndefined();
    expect(descriptionWrite(null, '   ')).toBeUndefined();
    expect(descriptionWrite([text('Aynı')], 'Aynı')).toBeUndefined();
    expect(descriptionWrite([text('Eski')], '')).toBeNull();
    expect(descriptionWrite([text('Eski')], ' \n ')).toBeNull();
    expect(descriptionWrite(null, 'Yeni açıklama')).toEqual([text('Yeni açıklama')]);
    expect(descriptionWrite([text('Eski')], 'İki\nsatır')).toEqual([text('İki\nsatır')]);
  });

  it('keeps formatting, mentions and a hidden page’s placeholder around the edit (F4)', () => {
    const v = [text('Bkz. '), mention('a', 'Kurallar'), text(' ve '), placeholder, text(' önemli', { bold: true })];
    expect(descriptionWrite(v, 'Bakınız: Kurallar ve Erişilemeyen sayfa önemli')).toEqual([text('Bakınız: '), mention('a', 'Kurallar'), text(' ve '), placeholder, text(' önemli', { bold: true })]);
  });
});

describe('DatabaseDescription (static)', () => {
  it('shows the text; an editor gets the edit button, or "Açıklama ekle" when there is none; a reader with none sees nothing', () => {
    setLocale('tr');
    const shown = renderToStaticMarkup(<DatabaseDescription db="d" value={[text('Mekanikler')]} canEdit={false} />);
    expect(shown).toContain('data-testid="db-description"');
    expect(shown).toContain('Mekanikler');
    expect(shown).not.toContain('Açıklamayı düzenle');
    const editable = renderToStaticMarkup(<DatabaseDescription db="d" value={[text('Mekanikler')]} canEdit />);
    expect(editable).toContain('aria-label="Açıklamayı düzenle"');
    const empty = renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit />);
    expect(empty).toContain('data-testid="db-description-add"');
    expect(empty).toContain('Açıklama ekle');
    // An inline database offers no "Açıklama ekle" (F8).
    expect(renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit offerAdd={false} />)).toBe('');
    expect(renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit={false} />)).toBe('');
    setLocale('en');
    expect(renderToStaticMarkup(<DatabaseDescription db="d" value={null} canEdit />)).toContain('Add a description');
    setLocale('tr');
  });

  it('a link can be followed: another site in a new tab, never a script address (F8)', () => {
    const html = renderToStaticMarkup(
      <DatabaseDescription db="d" value={[{ type: 'link', href: 'https://ornek.test/a', content: [{ type: 'text', text: 'dış', styles: {} }] }, { type: 'link', href: 'javascript:alert(1)', content: [{ type: 'text', text: 'kötü', styles: {} }] }]} canEdit={false} />,
    );
    expect(html).toContain('href="https://ornek.test/a"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('kötü');
  });
});

describe('DatabaseDescription (editing)', () => {
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setLocale('tr');
    document.body.replaceChildren();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
  });
  const field = () => document.querySelector<HTMLTextAreaElement>('[data-testid="db-description-input"]')!;
  const type = (value: string) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(field(), value);
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
  const key = (k: string) => act(() => void field().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
  const click = (el: Element) => act(() => void (el as HTMLElement).click());

  it('Enter saves the edited rich text with the schema version read; the placeholder goes back to the server', async () => {
    const saved = vi.spyOn(api, 'describeDatabase').mockResolvedValue({ description: [text('Kural: '), placeholder], schema_version: 8 });
    act(() => root.render(<DatabaseDescription db="d1" value={[text('Bkz. '), placeholder]} canEdit schemaVersion={7} />));
    click(document.querySelector('[data-testid="db-description-edit"]')!);
    expect(field().value).toBe('Bkz. Erişilemeyen sayfa');
    type('Kural: Erişilemeyen sayfa');
    key('Enter');
    await act(async () => {});
    expect(saved).toHaveBeenCalledWith('d1', [text('Kural: '), placeholder], 7);
    expect(document.querySelector('[data-testid="db-description"]')!.textContent).toContain('Kural:');
    // The next save names the version the answer gave.
    click(document.querySelector('[data-testid="db-description-edit"]')!);
    type('Kural: Erişilemeyen sayfa!');
    key('Enter');
    await act(async () => {});
    expect(saved.mock.calls[1]![2]).toBe(8);
  });

  it('Escape leaves it as it was and writes nothing', () => {
    const saved = vi.spyOn(api, 'describeDatabase');
    act(() => root.render(<DatabaseDescription db="d1" value={[text('Eski')]} canEdit schemaVersion={1} />));
    click(document.querySelector('[data-testid="db-description-edit"]')!);
    type('Vazgeçilen');
    key('Escape');
    expect(saved).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="db-description"]')!.textContent).toBe('Eski');
  });

  it('a stale save (another tab saved first) shows the refusal and reads the database again', async () => {
    vi.spyOn(api, 'describeDatabase').mockRejectedValue(new ApiError(409, 'Şema değişti', 'schema_conflict'));
    const stale = vi.fn();
    act(() => root.render(<DatabaseDescription db="d1" value={[text('Eski')]} canEdit schemaVersion={1} onStale={stale} />));
    click(document.querySelector('[data-testid="db-description-edit"]')!);
    type('Benim');
    key('Enter');
    await act(async () => {});
    expect(stale).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="db-description-error"]')).not.toBeNull();
  });

  it('a newer value read meanwhile replaces the shown one (a live notice)', () => {
    act(() => root.render(<DatabaseDescription db="d1" value={[text('Eski')]} canEdit={false} />));
    act(() => root.render(<DatabaseDescription db="d1" value={[text('Yeni')]} canEdit={false} />));
    expect(document.querySelector('[data-testid="db-description"]')!.textContent).toBe('Yeni');
  });
});

describe('rich text cells keep what an edit does not touch (F4)', () => {
  it('parseText over the old value keeps mentions, placeholders and styles', async () => {
    const { parseText } = await import('../src/database/cells/TextCell');
    const prop = { id: 'n', name: 'Not', type: 'rich_text', config: {} } as never;
    const before = [text('Bkz. '), placeholder, text(' kalın', { bold: true })];
    expect(parseText(prop, 'Bakınız: Erişilemeyen sayfa kalın', before)).toEqual([text('Bakınız: '), placeholder, text(' kalın', { bold: true })]);
    expect(parseText(prop, 'düz')).toEqual([text('düz')]);
    expect(parseText(prop, '', before)).toBeNull();
  });
});
