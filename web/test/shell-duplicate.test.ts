// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

// "Çoğalt" / ⌘D in the sidebar (P4-R83 I3): one copy of a page at a time. A second request for the
// same page while the first is in flight sends nothing; once it answers, the next one goes out.

const api = vi.hoisted(() => ({ duplicatePage: vi.fn() }));
vi.mock('../src/api', () => ({ api }));
vi.mock('../src/shell/tree-store', () => ({ refreshTree: vi.fn(async () => {}), patchLocalPage: vi.fn(), setLocalFavorite: vi.fn() }));
vi.mock('../src/ui/toast', () => ({ toast: vi.fn() }));
vi.mock('../src/theme', () => ({ resolvedTheme: vi.fn(), setTheme: vi.fn() }));

const { duplicatePage } = await import('../src/shell/actions');
const { toast } = await import('../src/ui/toast');
const { messages } = await import('../src/i18n');

const PAGE = '11111111-1111-4111-8111-111111111111';
const COPY = '22222222-2222-4222-8222-222222222222';

describe('duplicatePage in flight', () => {
  it('sends one request however often it is called before the answer', async () => {
    let answer!: (v: { id: string; title: string; icon: null }) => void;
    api.duplicatePage.mockReturnValue(new Promise((r) => (answer = r)));
    const calls = Array.from({ length: 10 }, () => duplicatePage(PAGE));
    expect(api.duplicatePage).toHaveBeenCalledTimes(1);
    answer({ id: COPY, title: 'Kopya', icon: null });
    const out = await Promise.all(calls);
    expect(out[0]).toMatchObject({ id: COPY });
    expect(out.slice(1).every((x) => x === null)).toBe(true);
    api.duplicatePage.mockResolvedValue({ id: COPY, title: 'Kopya', icon: null });
    await duplicatePage(PAGE);
    expect(api.duplicatePage).toHaveBeenCalledTimes(2);
    expect(toast).not.toHaveBeenCalledWith(messages().rowMenu.duplicateIncomplete);
  });

  it('a copy whose bodies still point at the original says so (P4-R83 m4)', async () => {
    api.duplicatePage.mockResolvedValue({ id: COPY, title: 'Kopya', icon: null, rewrite_incomplete: true });
    await duplicatePage(PAGE);
    expect(toast).toHaveBeenCalledWith(messages().rowMenu.duplicateIncomplete);
  });
});
