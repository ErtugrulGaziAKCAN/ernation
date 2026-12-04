import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Block } from '@ernation/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadRecord } from '../src/load/plan';
import { runDir } from '../src/run-dir';
import { verdict } from '../src/verify/report';
import { rawBodyText, rawInline, rawStructure, syncedOriginals, treeFiles, type RawRefs } from '../src/verify/raw';
import { IDS } from './fixtures/workspace';
import { extended, extracted, mirror, run, RUNS, setDir } from './verify-fixture';

// P8-R99 (review 3): verify reads the Notion side from the raw extract, never from the transform.
// Here the transform is broken on purpose (buildRecords mocked to lose a row, a paragraph and an
// image): ErNation faithfully holds what the broken transform sent, and verify must still see each loss.

const bug = vi.hoisted(() => ({ on: false, dropPage: false, dropDb: false, shape: false }));
vi.mock('../src/load/plan', async (original) => {
  const m = await original<typeof import('../src/load/plan')>();
  const strip = (blocks: Block[], drop: (b: Block) => boolean): Block[] => blocks.filter((b) => !drop(b)).map((b) => ({ ...b, children: strip(b.children ?? [], drop) }));
  return {
    ...m,
    buildRecords: (...args: Parameters<typeof m.buildRecords>) => {
      const out = m.buildRecords(...args);
      if (bug.dropPage || bug.dropDb) {
        // The transform loses a page (or the database) and reports an item about it, which the owner accepts.
        const lost = bug.dropPage ? IDS.nested : IDS.database;
        args[2].report.add({ kind: 'unsupported', object: lost, what: bug.dropPage ? 'icon:notion' : 'database:template' });
        return out.filter((r) => !(('id' in r && r.id === lost) || (r.kind === 'row' && bug.dropDb) || (r.kind === 'schemas' && bug.dropDb)));
      }
      if (bug.shape) {
        // Same lengths, different shape: a run made bold, a run turned into a link, a paragraph turned
        // into a checked to-do, a title's letters swapped, a comment's text reversed, a page moved.
        const edit = (blocks: Block[]): Block[] =>
          blocks.map((b) => {
            const run = (b.content as { type: string; text: string; styles: object }[] | undefined)?.[0];
            if (b.id === IDS.toggleText && run) return { ...b, content: [{ ...run, styles: { bold: true } }] } as Block;
            if (b.id === IDS.childText && run) return { ...b, content: [{ type: 'link', href: 'https://example.test/x', content: [run] }] } as Block;
            if (b.id === IDS.privateText) return { ...b, type: 'checkListItem', props: { ...b.props, checked: true } } as Block;
            return { ...b, children: edit(b.children ?? []) };
          });
        return out.map((r): LoadRecord => {
          if ((r.kind === 'page' || r.kind === 'row') && r.content) r = { ...r, content: edit(r.content as Block[]) } as LoadRecord;
          if (r.kind === 'page' && r.id === IDS.nested) r = { ...r, title: [...r.title].reverse().join('') } as LoadRecord;
          if (r.kind === 'page' && r.id === IDS.child) r = { ...r, parent: { kind: 'page', id: IDS.private } } as LoadRecord;
          if (r.kind === 'thread') r = { ...r, comments: r.comments.map((c) => ({ ...c, body: (c.body as Block[]).map((b) => ({ ...b, content: (b.content as { text: string }[] | undefined)?.map((x) => ({ ...x, text: [...x.text].reverse().join('') })) })) })) } as LoadRecord;
          return r;
        });
      }
      if (!bug.on) return out;
      return out
        .filter((r) => !(r.kind === 'row' && r.id === IDS.row3))
        .map((r): LoadRecord => {
          if (r.kind !== 'page' || !r.content) return r;
          return { ...r, content: strip(r.content as Block[], (b) => b.id === IDS.childText || b.id === IDS.image) } as LoadRecord;
        });
    },
  };
});

let base: string;
beforeEach(async () => {
  bug.on = false;
  bug.dropPage = false;
  bug.dropDb = false;
  bug.shape = false;
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'verify-raw-'));
  setDir(runDir('r', base));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('verify against a broken transform', () => {
  it('a row, a paragraph and an image the transform lost are differences although ErNation holds what it sent', async () => {
    await extracted(extended().ws);
    expect((await run(mirror())).diffs).toEqual([]);
    bug.on = true;
    const r = await run(mirror());
    expect(r.diffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'missing', row: IDS.row3 }),
        expect.objectContaining({ kind: 'text_length', page: IDS.child }),
        expect.objectContaining({ kind: 'file', page: IDS.private }),
      ]),
    );
  });
});

// P8-R103 (re-review 1): report items explain a difference, never excuse it.
describe('a lost object is a difference whatever item names it', () => {
  it('a plain page and a database the transform left out are missing although an accepted item names each', async () => {
    await extracted(extended().ws);
    bug.dropPage = true;
    const page = await run(mirror());
    expect(page.diffs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'missing', page: IDS.nested })]));
    const accepted = { accepted: page.unsupported.map((i) => ({ what: i.what, objects: [i.object], ...(i.detail ? { detail: i.detail } : {}), by: 't', at: 't' })) };
    expect(verdict(page, accepted).exitCode).toBe(3);
    bug.dropPage = false;
    bug.dropDb = true;
    const db = await run(mirror());
    expect(db.diffs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'missing', page: IDS.database }), expect.objectContaining({ kind: 'missing', row: IDS.row1 })]));
  });
});

// P8-R103: ErNation is read back in Notion's shape and compared by structure, not length.
describe('a transform that keeps lengths but changes the shape', () => {
  it('formatting, a link, a to-do state, a title, a comment\'s text and a parent are each a difference', async () => {
    await extracted(extended().ws);
    bug.shape = true;
    const r = await run(mirror());
    const of = (kind: string) => r.diffs.filter((d) => d.kind === kind).map((d) => d.page ?? d.row).sort();
    expect(of('text_length')).toEqual([]);
    expect(of('block')).toEqual([IDS.root, IDS.child, IDS.private].sort());
    expect(of('title')).toEqual([IDS.nested]);
    expect(of('parent')).toEqual([IDS.child]);
    expect(of('comment_text').length).toBeGreaterThan(0);
  });
});

describe('the raw reader', () => {
  const refs: RawRefs = { user: (id) => (id === 'u1' ? 'ern-u1' : null), page: (id) => id === 'p1', resolve: (id) => id, origin: 'https://ernation.test', tz: 'UTC' };
  const t = (content: string, more: Record<string, unknown> = {}) => ({ type: 'text', text: { content, link: null }, plain_text: content, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, ...more });
  const block = (id: string, type: string, payload: Record<string, unknown>, children: unknown[] = []) => ({ id, type, [type]: payload, children });

  it('reads body text by the rules: mentions, tables, media, bookmarks, links, warnings and synced blocks', () => {
    const user = { type: 'mention', mention: { type: 'user', user: { id: 'u1' } }, plain_text: '@Ada', annotations: {} };
    const page = { type: 'mention', mention: { type: 'page', page: { id: 'p1' } }, plain_text: 'Sayfa', annotations: {} };
    const date = { type: 'mention', mention: { type: 'date', date: { start: '2026-03-14', end: null } }, plain_text: 'March 14, 2026', annotations: {} };
    const tree = [
      block('b1', 'paragraph', { rich_text: [t('Merhaba '), user, t(' '), page, t(' '), date] }),
      block('b2', 'table', {}, [block('r1', 'table_row', { cells: [[t('a')], [t('b')]] }), block('r2', 'table_row', { cells: [[], [t('d')]] })]),
      block('b3', 'image', { type: 'file', file: { url: 'https://files.notion.test/x/foto.png?sig=1' }, caption: [t('Alt')] }),
      block('b4', 'bookmark', { url: 'https://example.test/a', caption: [t('Not')] }),
      block('b5', 'link_to_page', { type: 'page_id', page_id: 'f0000000-0000-4000-8000-000000000009' }),
      block('b6', 'unsupported', { block_type: 'drive' }),
      block('b7', 'embed', { url: '', caption: [] }),
      block('b8', 'synced_block', { synced_from: { type: 'block_id', block_id: 's1' } }),
      block('b9', 'child_page', { title: 'Alt sayfa' }),
      block('b10', 'heading_4', { rich_text: [t('Dördüncü')] }),
    ];
    const originals = syncedOriginals([[block('s1', 'synced_block', { synced_from: null }, [block('s2', 'paragraph', { rich_text: [t('Eşit')] })])]]);
    expect(rawBodyText(tree, refs, {}, originals).split('\n')).toEqual([
      'Merhaba Ada  2026-03-14',
      'a\tb',
      '\td',
      'Alt foto.png',
      'https://example.test/a',
      'Not',
      'https://www.notion.so/f0000000000040008000000000000009',
      "Google Drive bağlantısı — Notion'dan taşınamadı, buraya ekleyin",
      'Eşit',
      'Dördüncü',
    ]);
    expect([...treeFiles(tree)]).toHaveLength(1);
  });

  it('reads a drive block as a label paragraph and an empty bookmark (P8-R108)', () => {
    const tree = [block('b1', 'unsupported', { block_type: 'drive' })];
    const sc = { refs, overrides: {}, originals: new Map(), copies: new Map(), databases: new Set<string>() };
    const sigs = rawStructure(tree, sc);
    expect(sigs).toHaveLength(2);
    expect(sigs[0]).toContain('paragraph');
    expect(sigs[0]).toContain('buraya ekleyin');
    expect(sigs[1]).toContain('bookmark');
    expect(sigs.join('')).not.toContain('callout');
  });

  it('reads rich text as runs of text and marks without the shared reader', () => {
    const bold = t('kalın', { annotations: { bold: true, italic: false, strikethrough: true, underline: false, code: false, color: 'red_background' } });
    const link = t('bağ', { text: { content: 'bağ', link: { url: 'https://example.test' } } });
    const user = { type: 'mention', mention: { type: 'user', user: { id: 'u1' } }, plain_text: '@Ada', annotations: {} };
    expect(rawInline([bold, link, user], refs)).toEqual([
      ['kalın', 'backgroundColor=red,bold,strike'],
      ['bağ', 'link=https://example.test'],
      ['Ada', 'mention=user:ern-u1'],
    ]);
  });
});
