// The report keys (F32): every item a transform reports names one of these keys, and each key has
// one class. `api_unavailable` and `phase2` items may be accepted by name in `accepted.json`;
// `mapped` items are informational and never a difference; `dropped` items are a difference
// unless the target is in Notion's trash or answers 404.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ReportClass = 'api_unavailable' | 'phase2' | 'mapped' | 'dropped';

export const REPORT_KEYS = {
  // The API does not give it.
  'comment:resolved': 'api_unavailable',
  'comment:block_unscanned': 'api_unavailable',
  'block:button': 'api_unavailable',
  'block:ai': 'api_unavailable',
  'block:unsupported': 'api_unavailable',
  'block:meeting_notes': 'api_unavailable',
  'block:transcription': 'api_unavailable',
  'block:tab': 'api_unavailable',
  'block:form': 'api_unavailable',
  'view:form': 'api_unavailable',
  'view:unreadable': 'api_unavailable',
  'database:template': 'api_unavailable',
  'page:layout': 'api_unavailable',
  'page:history': 'api_unavailable',
  'page:options': 'api_unavailable',
  'lock:unknown': 'api_unavailable',
  'icon:notion': 'api_unavailable',
  'cover:notion_gallery': 'api_unavailable',
  // ErNation has it in phase 2.
  'view:timeline': 'phase2',
  'view:map': 'phase2',
  'view:feed': 'phase2',
  'view:dashboard': 'phase2',
  /**
   * Verify's own key, never a transform's (P8-R103): a Notion property ErNation's schema does not
   * hold is a difference unless accepted.json names it by `<database id>:<property id>`.
   */
  'property:dropped': 'phase2',
  /** A view's quick filters (the filter bar): ErNation has no place for them yet (review 13). */
  'view:quick_filters': 'phase2',
  'block:synced_link': 'phase2',
  'block:template': 'phase2',
  'icon:custom_emoji': 'phase2',
  'property:button': 'phase2',
  'property:verification': 'phase2',
  'property:place': 'phase2',
  'rollup:unknown_function': 'phase2',
  /** A property type Notion added that ErNation does not know (P8-R64 minor 4). */
  'property:unknown': 'phase2',
  'code:language': 'phase2',
  // Carried in another form (informational).
  'name:normalized': 'mapped',
  'name:empty': 'mapped',
  'option:id_mapped': 'mapped',
  'schema:default': 'mapped',
  'icon:emoji_fallback': 'mapped',
  'uid:prefix_changed': 'mapped',
  /** ErNation has no embed block: a bookmark keeps the address and shows it (Task 11b, P8-R95 b). */
  'block:embed': 'mapped',
  'block:link_preview': 'mapped',
  /** An empty media placeholder (no file, no address): nothing to lose (Task 11b, P8-R95 e). */
  'block:empty_media': 'mapped',
  /** A Notion Google Drive block (the API gives no address): a label and an empty bookmark the designer fills in (P8-R108). */
  'block:drive': 'mapped',
  // Lost: a difference unless the target is trashed or gone in Notion.
  'relation:target_missing': 'dropped',
  'mention:unmigrated': 'dropped',
  'file:too_large': 'dropped',
  'file:failed': 'dropped',
  'icon:insecure_url': 'dropped',
  'formula:unsupported': 'dropped',
  'content:cut': 'dropped',
  'comment:cut': 'dropped',
  'linked_view:cut': 'dropped',
  'text:too_long': 'dropped',
  // Task 9's fix rounds (blocks, links, comment threads).
  'block:synced_missing': 'dropped',
  'link:unsafe': 'dropped',
  'comment:anchor_page': 'dropped',
  'comment:anchor_table': 'mapped',
  'comment:anchor_parent': 'mapped',
  'comment:anchor_column': 'mapped',
  'comment:time_invalid': 'mapped',
  // Task 10's review round 1 (M5): what the import cannot carry after a delta.
  /** Notion restored an item a delta had sent to ErNation's trash (the import has no restore). */
  'item:restored': 'dropped',
  /** A comment thread Notion no longer lists (deleted or resolved) stays open in ErNation. */
  'thread:gone': 'dropped',
  // Task 11 review round 1 (P8-R99): every extract warning has a class, and a formula blanked because
  // it reads a property that goes has its own key (never accepted under that property's key).
  /** A formula kept without its expression: it reads a property the import does not keep. */
  'formula:reads_dropped': 'dropped',
  /** A row the extract skipped (Notion gave it an id that is no id). */
  'row:bad_id': 'dropped',
  /** A `child_database` block Notion would not serve (not shared, or a linked view with no override). */
  'database:linked_without_override': 'dropped',
  /** A property item the client refused to ask for (an id that decodes to a separator). */
  path_refused: 'dropped',
  /** A media block in a payload type the import does not know: its file is lost, never acceptable (P8-R103). */
  'block:media_unknown': 'dropped',
  /** A linked database over several data sources, only some of them held by an extracted original (P8-R103). */
  'database:partial_copy': 'dropped',
  /** A page whose comments the cutover sweep could not read (retried by the next run, P8-R103). */
  'comment:sweep_failed': 'dropped',
} as const satisfies Record<string, ReportClass>;

export type ReportKey = keyof typeof REPORT_KEYS;

export type ReportItem = {
  kind: 'unsupported' | 'dropped' | 'mapped' | 'manual';
  /** The Notion id of the object the item is about. */
  object: string;
  what: ReportKey;
  /** Ids or type names only, never content. */
  detail?: string;
};

/** The kinds an item of each class may have: `mapped` and `dropped` keys only as themselves. */
const KINDS: Record<ReportClass, readonly ReportItem['kind'][]> = {
  api_unavailable: ['unsupported', 'manual'],
  phase2: ['unsupported', 'manual'],
  mapped: ['mapped'],
  dropped: ['dropped'],
};

/** The kind an item of `what` takes by default: its class's own (`mapped`, `dropped`), else `unsupported`. */
export function kindFor(what: ReportKey): ReportItem['kind'] {
  const cls = REPORT_KEYS[what];
  return cls === 'mapped' ? 'mapped' : cls === 'dropped' ? 'dropped' : 'unsupported';
}

export class ReportRefused extends Error {}

/**
 * Collects report items. `add` refuses a key outside REPORT_KEYS and a kind its class does not
 * take; an item equal to one already added is kept once.
 */
export class ReportSink {
  private readonly list: ReportItem[] = [];
  private readonly seen = new Set<string>();

  add(item: ReportItem): void {
    const cls = Object.hasOwn(REPORT_KEYS, item.what) ? REPORT_KEYS[item.what] : undefined;
    if (cls === undefined) throw new ReportRefused(`unknown report key: ${String(item.what)}`);
    if (!KINDS[cls].includes(item.kind)) throw new ReportRefused(`report key ${item.what} (${cls}) cannot be ${item.kind}`);
    const clean: ReportItem = { kind: item.kind, object: item.object, what: item.what, ...(item.detail === undefined ? {} : { detail: item.detail }) };
    const key = JSON.stringify(clean);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push(clean);
  }

  items(): ReportItem[] {
    return [...this.list];
  }
}

/** Writes the items to `<run>/report/items.jsonl` (one JSON object per line), replacing the file. */
export function writeReportItems(runDir: string, sink: ReportSink): string {
  const dir = join(runDir, 'report');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'items.jsonl');
  writeFileSync(path, sink.items().map((i) => JSON.stringify(i) + '\n').join(''), { mode: 0o600 });
  return path;
}
