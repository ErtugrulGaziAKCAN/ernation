import { createHash } from 'node:crypto';
import { ICON_COLORS } from '@ernation/shared';
import { iconNames } from 'lucide-react/dynamic';
import { describe, expect, it } from 'vitest';
import { fileSourceKey, mapCover, mapIcon, NOTION_ICON_EMOJI, NOTION_ICON_LUCIDE, type IconCtx } from '../src/transform/icons';
import type { ReportItem } from '../src/transform/rich-text';

// Plan 8 Task 9 (F40): page and database icons and covers. Notion's own icon files are never
// copied (spec §2): a built-in icon becomes a Lucide icon or an emoji, or nothing, and is reported.

const PAGE = '1f000000-0000-4000-8000-000000000001';
type Sink = { items: ReportItem[]; add(i: ReportItem): void };
const makeCtx = (): IconCtx & { report: Sink } => ({ pageId: PAGE, report: { items: [], add(i) { this.items.push(i); } } });
const external = (url: string) => ({ type: 'external', external: { url } }) as const;
const S3 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f9/logo.png';

describe('mapIcon', () => {
  it('checklist_green maps to icon:<lucide>:green', () => {
    const ctx = makeCtx();
    expect(mapIcon(external('https://www.notion.so/icons/checklist_green.svg'), ctx)).toBe(`icon:${NOTION_ICON_LUCIDE.checklist}:green`);
    expect(mapIcon(external('/icons/checklist_green.svg?mode=dark'), ctx)).toBe(`icon:${NOTION_ICON_LUCIDE.checklist}:green`);
    expect(mapIcon(external('https://www.notion.so/icons/document_lightgray.svg'), ctx)).toBe(`icon:${NOTION_ICON_LUCIDE.document}:default`);
    expect(mapIcon(external('https://www.notion.so/icons/light-bulb_yellow.svg'), ctx)).toBe(`icon:${NOTION_ICON_LUCIDE['light-bulb']}:yellow`);
    expect(ctx.report.items).toEqual([]);
  });

  it('the name table covers at least 40 Notion icons, each a Lucide icon this app draws', () => {
    const names = Object.values(NOTION_ICON_LUCIDE);
    expect(Object.keys(NOTION_ICON_LUCIDE).length).toBeGreaterThanOrEqual(40);
    const known = new Set<string>(iconNames);
    expect(names.filter((n) => !known.has(n))).toEqual([]);
    // Emoji fallbacks are only for names without a Lucide icon.
    expect(Object.keys(NOTION_ICON_EMOJI).filter((n) => Object.hasOwn(NOTION_ICON_LUCIDE, n))).toEqual([]);
    expect(ICON_COLORS).toContain('green');
  });

  it('a name with only an emoji mapping falls back to the emoji and reports icon:emoji_fallback', () => {
    const ctx = makeCtx();
    expect(mapIcon(external('https://www.notion.so/icons/soccer_gray.svg'), ctx)).toBe(NOTION_ICON_EMOJI.soccer);
    expect(ctx.report.items).toEqual([{ kind: 'mapped', object: PAGE, what: 'icon:emoji_fallback', detail: 'soccer' }]);
  });

  it('an unknown Notion icon becomes null and reports icon:notion', () => {
    const ctx = makeCtx();
    expect(mapIcon(external('https://www.notion.so/icons/zz-unknown-shape_blue.svg'), ctx)).toBeNull();
    // A name that is also an Object property is still just an unknown name.
    expect(mapIcon(external('https://www.notion.so/icons/constructor_red.svg'), ctx)).toBeNull();
    expect(ctx.report.items).toEqual([
      { kind: 'unsupported', object: PAGE, what: 'icon:notion', detail: 'zz-unknown-shape' },
      { kind: 'unsupported', object: PAGE, what: 'icon:notion', detail: 'constructor' },
    ]);
  });

  it('an http icon is dropped and reported; an https icon becomes url:https://…', () => {
    const ctx = makeCtx();
    expect(mapIcon(external('http://example.test/logo.png'), ctx)).toBeNull();
    expect(mapIcon(external('https://example.test/logo.png'), ctx)).toBe('url:https://example.test/logo.png');
    expect(mapIcon(external('https://example.test/bad logo.png'), ctx)).toBeNull();
    expect(ctx.report.items).toEqual([
      { kind: 'dropped', object: PAGE, what: 'icon:insecure_url' },
      { kind: 'dropped', object: PAGE, what: 'icon:insecure_url' },
    ]);
  });

  it('an emoji is kept, an uploaded icon becomes ernfile:, a custom emoji is reported', () => {
    const ctx = makeCtx();
    expect(mapIcon({ type: 'emoji', emoji: '⚽' }, ctx)).toBe('⚽');
    expect(mapIcon({ type: 'file', file: { url: `${S3}?X-Amz-Signature=1`, expiry_time: '2025-03-01T10:00:00.000Z' } }, ctx)).toBe(`ernfile:${fileSourceKey(S3)}`);
    expect(mapIcon({ type: 'custom_emoji', custom_emoji: { id: 'c1', name: 'kulup', url: 'https://example.test/e.png' } }, ctx)).toBeNull();
    expect(mapIcon(null, ctx)).toBeNull();
    expect(ctx.report.items).toEqual([{ kind: 'unsupported', object: PAGE, what: 'icon:custom_emoji', detail: 'kulup' }]);
  });

  it('a file source key is the SHA-256 of the address without its query', () => {
    expect(fileSourceKey(`${S3}?a=1`)).toBe(fileSourceKey(`${S3}?a=2`));
    expect(fileSourceKey(S3)).toMatch(/^[0-9a-f]{64}$/);
    expect(fileSourceKey('https://example.test/a?x=1')).toBe(createHash('sha256').update('https://example.test/a').digest('hex'));
  });
});

describe('mapCover', () => {
  it('a Notion gallery cover is dropped and reported; an uploaded cover becomes ernfile:', () => {
    const ctx = makeCtx();
    expect(mapCover(external('https://www.notion.so/images/page-cover/gradients_8.png'), ctx)).toBeNull();
    expect(mapCover(external('/images/page-cover/solid_red.png'), ctx)).toBeNull();
    expect(mapCover({ type: 'file', file: { url: `${S3}?sig=2`, expiry_time: '2025-03-01T10:00:00.000Z' } }, ctx)).toBe(`ernfile:${fileSourceKey(S3)}`);
    expect(mapCover(external('https://images.example.test/kapak.jpg'), ctx)).toBe('url:https://images.example.test/kapak.jpg');
    expect(mapCover(external('http://images.example.test/kapak.jpg'), ctx)).toBeNull();
    expect(mapCover(null, ctx)).toBeNull();
    expect(ctx.report.items).toEqual([
      { kind: 'unsupported', object: PAGE, what: 'cover:notion_gallery' },
      { kind: 'unsupported', object: PAGE, what: 'cover:notion_gallery' },
      { kind: 'dropped', object: PAGE, what: 'icon:insecure_url' },
    ]);
  });
});
