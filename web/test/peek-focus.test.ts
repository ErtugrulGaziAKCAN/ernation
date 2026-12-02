// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { rowControl } from '../src/database/peek/peek-nav';

// A closed peek gives focus back to the row last shown, inside the view it was walked in: with two
// blocks of one database on a page, the second block's row, not the first's (re-review N4).

describe('rowControl', () => {
  it('finds the row control inside the given view, not the first one in the document', () => {
    document.body.innerHTML = ['a', 'b']
      .map((v) => `<div data-view="${v}"><table><tbody><tr data-row="r1"><th><button data-testid="db-open-row">Aç</button></th></tr></tbody></table></div>`)
      .join('');
    const second = document.querySelector<HTMLElement>('[data-view="b"]')!;
    expect(rowControl('r1', second)).toBe(second.querySelector('[data-testid="db-open-row"]'));
    expect(rowControl('r1')).toBe(document.querySelector('[data-view="a"] [data-testid="db-open-row"]'));
    expect(rowControl('r2', second)).toBeNull();
  });
});
