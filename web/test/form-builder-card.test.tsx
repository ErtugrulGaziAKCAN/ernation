// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FormQuestion, FormSettings, Schema } from '@ernation/shared';
import { FormBuilder } from '../src/database/form/FormBuilder';
import { messages, setLocale } from '../src/i18n';

// A question card's condition (Task 8 re-review N1): a condition listing no answer is none, as the
// server reads and prunes it, so the card offers "Şu durumda göster…" instead of a dead "Durum: —".

const SCHEMA = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'durum', name: 'Durum', type: 'select', config: { options: [{ id: 'eng', name: 'Engelli', color: 'red' }] } },
    { id: 'neden', name: 'Neden?', type: 'rich_text', config: {} },
  ],
  sub_items: null,
} as unknown as Schema;
const q = (property: string, show_if: FormQuestion['show_if'] = null): FormQuestion => ({ property, label: null, description: null, required: false, show_if });
const form = (any_of: string[]): FormSettings => ({ title: 'Talep formu', description: '', submit_label: null, confirmation: null, questions: [q('durum'), q('neden', { property: 'durum', any_of })] });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale('tr');
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const card = (property: string) => host.querySelector<HTMLElement>(`[data-testid="form-builder-question"][data-question="${property}"]`)!;

describe('FormBuilder question card', () => {
  it('shows a condition only while it lists an answer', () => {
    const mf = messages().database.form;
    act(() => root.render(<FormBuilder form={form(['eng'])} schema={SCHEMA} onChange={vi.fn()} />));
    expect(card('neden').querySelector('[data-testid="form-condition"]')?.textContent).toBe('Durum: Engelli');
    act(() => root.render(<FormBuilder form={form([])} schema={SCHEMA} onChange={vi.fn()} />));
    expect(card('neden').querySelector('[data-testid="form-condition"]')).toBeNull();
    expect(card('neden').querySelector('[data-testid="form-show-when"]')?.textContent).toBe(mf.showWhen);
  });
});
