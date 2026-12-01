import { describe, expect, it, vi } from 'vitest';
import { runQuery, validateQuery } from '../src/query';
import * as display from '../src/database/display';
import * as search from '../src/search';
import { FLAT_SCHEMA, qctx, QUERY_ROWS } from './fixtures/query-rows';

// Count the folding and rich-text work a filter does (a work count, not a wall time).
vi.mock('../src/search', async (orig) => {
  const m = await orig<typeof import('../src/search')>();
  return { ...m, normalizeForSearch: vi.fn(m.normalizeForSearch) };
});
vi.mock('../src/database/display', async (orig) => {
  const m = await orig<typeof import('../src/database/display')>();
  return { ...m, inlineText: vi.fn(m.inlineText) };
});

describe('filter work', () => {
  it('text is folded once per row and property, and each needle once per condition', () => {
    const conditions = [
      ...Array.from({ length: 50 }, (_, i) => ({ property: 'title', condition: 'does_not_contain', value: `yok${i}` })),
      ...Array.from({ length: 50 }, (_, i) => ({ property: 'aciklama', condition: 'does_not_contain', value: `yok${i}` })),
    ];
    const v = validateQuery(FLAT_SCHEMA, { filter: { and: conditions } });
    if (!v.ok) throw new Error('refused');
    const rows = QUERY_ROWS.map((r) => ({ ...r, values: { ...r.values, aciklama: [{ type: 'text', text: `not ${r.title}`, styles: {} }] } }));
    vi.mocked(search.normalizeForSearch).mockClear();
    vi.mocked(display.inlineText).mockClear();
    const out = runQuery(FLAT_SCHEMA, rows, v.query, qctx());
    expect(out.entries).toHaveLength(12);
    // 100 needles + 12 rows × 2 properties; per condition and row it would be 2,400.
    expect(vi.mocked(search.normalizeForSearch).mock.calls.length).toBeLessThanOrEqual(100 + 12 * 2);
    expect(vi.mocked(display.inlineText).mock.calls.length).toBeLessThanOrEqual(12);
  });
});
