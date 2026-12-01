// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NUMBER_CONDITIONS, type Condition, type Schema } from '@ernation/shared';
import { FilterRule, ruleEnv, ruleText, type RuleEnv } from '../src/database/views/FilterRule';
import { messages, setLocale } from '../src/i18n';

// A filter rule (Plan 5 Task 4, fix round 1): a formula rule offers the conditions of its result
// type as the server types it, with no rows loaded (review I1); a masked value (`{ "$hidden": n }`) is
// shown as the locked "Erişiminiz olmayan bir sayfa" chip, never as an editable text, whatever
// editor the rule would take — a list rollup's quantifier value or a page formula (review I2).

const DB = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const SCHEMA = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'num', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'proje', name: 'Proje', type: 'relation', config: { target: TARGET, partner: null, limit: null } },
    { id: 'iki', name: 'İki katı', type: 'formula', config: { expression: 'prop("Sayı") * 2' } },
    { id: 'sayfa', name: 'Sayfaları', type: 'formula', config: { expression: 'prop("Proje")' } },
    { id: 'liste', name: 'Liste', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'show_original' } },
  ],
  sub_items: null,
} as unknown as Schema;
// The toolbar's rule surroundings: no rows are involved at all.
const env: RuleEnv = ruleEnv(DB, SCHEMA, {});

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The people list the rule's picker would load: none here.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })));
  setLocale('tr');
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const render = (condition: Condition, onChange = vi.fn()) => {
  act(() => root.render(<FilterRule env={env} condition={condition} layout="popover" onChange={onChange} onRemove={vi.fn()} />));
  return onChange;
};
const conditionOptions = () => [...host.querySelectorAll<HTMLOptionElement>('[data-testid="db-rule-condition"] option')].map((o) => o.value);

describe('FilterRule', () => {
  it('a number formula offers the number conditions with no rows loaded (review I1)', () => {
    expect(env.types.get('iki')).toBe('number');
    render({ property: 'iki', condition: 'equals' });
    expect(conditionOptions()).toEqual([...NUMBER_CONDITIONS]);
    // Its value is a number field.
    expect(host.querySelector('[data-testid="db-rule-value"]')?.getAttribute('inputmode')).toBe('decimal');
  });

  it('a list rollup’s masked quantifier value is the locked page chip, not an editable "hidden" (review I2)', () => {
    const rule: Condition = { property: 'liste', condition: 'equals', rollup: { quantifier: 'any', condition: 'equals', value: { $hidden: 0 } } };
    render(rule);
    const f = messages().database.filters;
    expect(host.querySelector('[data-testid="db-rule-hidden"]')?.textContent).toBe(f.hiddenPage);
    expect(host.querySelector('[data-testid="db-rule-value"]')).toBeNull();
    expect(host.querySelector('input')).toBeNull();
    expect(host.querySelectorAll('select:not(:disabled)')).toHaveLength(0);
    expect(ruleText(messages(), 'tr', env, [], new Map(), rule)).toBe(`Liste: Herhangi biri eşittir ${f.hiddenPage}`);
  });

  it('a page formula’s masked value is the locked page chip too, its chip text never says "hidden"', () => {
    const rule: Condition = { property: 'sayfa', condition: 'contains', value: { $hidden: 1 } };
    render(rule);
    const f = messages().database.filters;
    expect(host.querySelector('[data-testid="db-rule-hidden"]')?.textContent).toBe(f.hiddenPage);
    expect(host.querySelector('input')).toBeNull();
    expect(ruleText(messages(), 'tr', env, [], new Map(), rule)).toBe(`Sayfaları: ${f.hiddenPage}`);
  });

  it('a value typed just before the rule closes is written, not lost (review M3)', () => {
    const onChange = render({ property: 'title', condition: 'contains' });
    const input = host.querySelector<HTMLInputElement>('[data-testid="db-rule-value"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'toplantı');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
    // Escape closes the popover at once, before the 300 ms write.
    act(() => root.render(<></>));
    expect(onChange).toHaveBeenCalledWith({ property: 'title', condition: 'contains', value: 'toplantı' });
  });

  it('typed text "hidden" or "hidden:0" in a text rule stays editable text, never the locked chip (review N2, P5-R61)', () => {
    for (const text of ['hidden', 'hidden:0']) {
      const rule: Condition = { property: 'title', condition: 'contains', value: text };
      render(rule);
      expect(host.querySelector('[data-testid="db-rule-hidden"]')).toBeNull();
      expect(host.querySelector<HTMLInputElement>('[data-testid="db-rule-value"]')!.value).toBe(text);
      expect(host.querySelector('[data-testid="db-rule-condition"]')!.hasAttribute('disabled')).toBe(false);
      expect(ruleText(messages(), 'tr', env, [], new Map(), rule)).toBe(`Ad: ${text}`);
    }
  });
});
