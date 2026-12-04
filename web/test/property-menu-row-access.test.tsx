// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../src/i18n';
import type { Level, PropertyDef, Schema } from '@ernation/shared';

// "Satır erişimi" in a people property's menu (Plan 5b Task 8, R3): setting or changing the level
// needs `full` on the database, so the select is there for `full` and absent for `edit`.

vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));
const { PropertyMenu } = await import('../src/database/PropertyMenu');

type People = Extract<PropertyDef, { type: 'people' }>;
const people = (rowAccess: People['config']['row_access'] = null): People => ({ id: 'p1', name: 'Sorumlu', type: 'people', config: { limit: null, row_access: rowAccess } });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => setLocale('tr'));
});
afterEach(() => act(() => root.unmount()));

function open(level: Level, prop: People) {
  const applied: unknown[] = [];
  const schema: Schema = { properties: [prop], sub_items: null };
  const db = {
    id: 'db', title: 'Görevler', schema, level,
    latest: () => schema,
    apply: vi.fn(async (build: unknown) => {
      applied.push(build);
      return schema;
    }),
    enqueue: <T,>(fn: () => Promise<T>) => fn(),
    countRows: async () => 0,
  };
  act(() => root.render(<PropertyMenu anchor={host} prop={prop} db={db} onClose={() => undefined} />));
  return { applied };
}
const select = () => document.querySelector<HTMLSelectElement>('[data-testid="people-row-access"] select');

describe('people property menu: row access', () => {
  it('row access select is shown to full only', async () => {
    const { applied } = open('full', people());
    const s = select()!;
    expect(s).not.toBeNull();
    expect([...s.options].map((o) => o.textContent)).toEqual(['Yok', 'Tam erişim', 'Düzenleyebilir', 'İçerik düzenleyebilir', 'Yorum yapabilir', 'Görüntüleyebilir']);
    expect(s.value).toBe('');
    await act(async () => {
      s.value = 'edit';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(applied).toEqual([[{ op: 'update', id: 'p1', config: { row_access: 'edit' } }]]);
  });

  it('shows the level the property has and sends null for "Yok"', async () => {
    const { applied } = open('full', people('view'));
    const s = select()!;
    expect(s.value).toBe('view');
    await act(async () => {
      s.value = '';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(applied).toEqual([[{ op: 'update', id: 'p1', config: { row_access: null } }]]);
  });

  it('with edit the control is absent', () => {
    open('edit', people('view'));
    expect(document.querySelector('[data-testid="people-notify"]')).not.toBeNull();
    expect(select()).toBeNull();
  });
});
