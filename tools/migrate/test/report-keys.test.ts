import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPORT_KINDS } from '../src/transform/rich-text';
import { REPORT_KEYS, ReportRefused, ReportSink, writeReportItems, type ReportKey } from '../src/report-keys';

// F32: the only report keys, each with one class.

const EXPECTED = {
  api_unavailable: [
    'comment:resolved', 'comment:block_unscanned', 'block:button', 'block:ai', 'block:unsupported', 'block:meeting_notes', 'block:transcription', 'block:tab',
    'block:form', 'view:form', 'view:unreadable', 'database:template', 'page:layout', 'page:history', 'page:options', 'lock:unknown', 'icon:notion',
    'cover:notion_gallery',
  ],
  phase2: [
    'view:timeline', 'view:map', 'view:feed', 'view:dashboard', 'property:dropped', 'view:quick_filters', 'block:synced_link', 'block:template', 'icon:custom_emoji',
    'property:button', 'property:verification', 'property:place', 'rollup:unknown_function', 'property:unknown', 'code:language',
  ],
  mapped: [
    'name:normalized', 'name:empty', 'option:id_mapped', 'schema:default', 'icon:emoji_fallback', 'uid:prefix_changed', 'block:embed', 'block:link_preview', 'block:empty_media', 'block:drive',
    'comment:anchor_table', 'comment:anchor_parent', 'comment:anchor_column', 'comment:time_invalid',
  ],
  dropped: [
    'relation:target_missing', 'mention:unmigrated', 'file:too_large', 'file:failed', 'icon:insecure_url', 'formula:unsupported', 'content:cut',
    'comment:cut', 'linked_view:cut', 'text:too_long', 'block:synced_missing', 'link:unsafe', 'comment:anchor_page', 'item:restored', 'thread:gone',
    'formula:reads_dropped', 'row:bad_id', 'database:linked_without_override', 'path_refused', 'block:media_unknown', 'database:partial_copy', 'comment:sweep_failed',
  ],
};

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('REPORT_KEYS', () => {
  it('every key has one class', () => {
    const byClass: Record<string, string[]> = { api_unavailable: [], phase2: [], mapped: [], dropped: [] };
    for (const [key, cls] of Object.entries(REPORT_KEYS)) byClass[cls]!.push(key);
    expect(byClass).toEqual(EXPECTED);
    const all = Object.values(EXPECTED).flat();
    expect(new Set(all).size).toBe(all.length);
  });

  it('every key and kind the block, icon and thread transforms emit is one the sink takes', () => {
    const sink = new ReportSink();
    for (const [what, kind] of Object.entries(REPORT_KINDS)) sink.add({ kind, object: 'x', what: what as ReportKey });
    expect(sink.items()).toHaveLength(Object.keys(REPORT_KINDS).length);
  });

  it('the sink refuses an unknown key', () => {
    const sink = new ReportSink();
    expect(() => sink.add({ kind: 'dropped', object: 'x', what: 'page:vanished' as ReportKey })).toThrow(ReportRefused);
    expect(() => sink.add({ kind: 'dropped', object: 'x', what: 'toString' as ReportKey })).toThrow(ReportRefused);
    expect(sink.items()).toEqual([]);
  });

  it('the sink refuses a kind the class does not take and keeps an item once', () => {
    const sink = new ReportSink();
    expect(() => sink.add({ kind: 'mapped', object: 'x', what: 'relation:target_missing' })).toThrow(ReportRefused);
    expect(() => sink.add({ kind: 'dropped', object: 'x', what: 'view:form' })).toThrow(ReportRefused);
    sink.add({ kind: 'manual', object: 'db', what: 'view:form', detail: 'form' });
    sink.add({ kind: 'manual', object: 'db', what: 'view:form', detail: 'form' });
    expect(sink.items()).toEqual([{ kind: 'manual', object: 'db', what: 'view:form', detail: 'form' }]);
  });

  it('items are written to report/items.jsonl', () => {
    dir = mkdtempSync(join(tmpdir(), 'migrate-report-'));
    const sink = new ReportSink();
    sink.add({ kind: 'mapped', object: 'db', what: 'name:normalized', detail: 'p1' });
    sink.add({ kind: 'dropped', object: 'row', what: 'text:too_long', detail: 'p2' });
    const path = writeReportItems(dir, sink);
    expect(path).toBe(join(dir, 'report', 'items.jsonl'));
    expect(readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual(sink.items());
  });
});
