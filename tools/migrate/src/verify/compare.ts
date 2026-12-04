// The verification (Plan 8 Task 11, spec §14): the extract against what ErNation holds after the
// load, through the import key's read-backs (F31: `GET /api/import/manifest`, `GET
// /api/import/values/:db`). Per database its row count; per row and property the value after
// `normalize`; per row its unique number, authors and times; every formula and rollup (Notion's
// value from the extract against ErNation's `computed`); per page its body length (the search text
// ErNation stores: `content_chars`), its open threads and comments and its files. Every report item
// the transforms and the load wrote is classed (F32): `mapped` is information, `dropped` is a
// difference unless its target is in Notion's trash or gone (404), `api_unavailable` and `phase2`
// must be accepted by name (accepted.json). Values never leave this module: the report keeps ids.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TITLE, cleanName, stripInvisible, type Computed, type PropertyDef, type Schema } from '@ernation/shared';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError } from '../config';
import { INVENTORY_FILE, readInventory } from '../inventory';
import { Ledger } from '../ledger';
import { sweepStatus } from '../load/delta';
import { FileResolver, fileKeys, filePage, swapFiles } from '../load/files';
import { buildRecords, type LoadRecord } from '../load/plan';
import { CLOSE_RELATIONS_FILE, ErnationClient } from '../load/send';
import type { NotionClient } from '../notion/client';
import { REPORT_KEYS, ReportSink, kindFor, type ReportClass, type ReportItem, type ReportKey } from '../report-keys';
import { mapOptionId } from '../transform/options';
import { OWN_DATA_SOURCE, formulaTokens, propertyNames } from '../transform/formula';
import { ernationComputed, ernationValue, notionComputed, notionValue, sameCanon, type Canon, type NormalizeCtx } from './normalize';
import { commentFiles, ernStructure, expectedObjects, iconFile, propertyFiles, rawBodyText, rawCommentText, rawStructure, syncedOriginals, treeFiles, type Overrides, type RawRefs } from './raw';

export type DiffKind = 'missing' | 'extra' | 'value' | 'computed' | 'text_length' | 'count' | 'file' | 'comment' | 'unique_id' | 'author' | 'time' | 'block' | 'title' | 'parent' | 'comment_text' | 'schema';

export type Diff = {
  database?: string;
  row?: string;
  page?: string;
  property?: string;
  kind: DiffKind;
  notion: unknown;
  ernation: unknown;
  /** The report key a `dropped` item came from. */
  report?: ReportKey;
  /** Parity-sensitive formulas: the rule the mismatch is attributed to (F14). */
  rule?: ParityRule;
};

export type ParityRule = 'round' | 'not/^' | 'karşılaştırma';

/** What Notion says of an object the extract does not hold (a dropped item's target). */
export type NotionState = 'trashed' | 'gone' | 'live';
export type Probe = (id: string) => Promise<NotionState>;

export type CompareResult = {
  diffs: Diff[];
  timeDependent: Diff[];
  paritySensitive: Diff[];
  notionTruncated: { row: string; property: string }[];
  unsupported: ReportItem[];
  dropped: (ReportItem & { excused: NotionState | null })[];
  mapped: ReportItem[];
  people: { mapped: number; placeholders: number };
  counts: Record<string, { notion: number; ernation: number }>;
  /** Report-only items (listed, never silent): settle's and close's dropped relations, skipped favorites. */
  listed: { settle: { db: string; row: string; property: string; code: string }[]; closeDropped: number; skippedFavorites: string[]; pending: { id: string; code: string }[] };
  /** Formulas and rollups Notion gave no comparable value for (`incomplete`, `unsupported`). */
  uncompared: number;
  /** Rows, properties and formulas compared. */
  compared: { rows: number; values: number; computed: number; bodies: number; shapes: number };
  /**
   * Targets of lost items Notion did not show in its trash (P8-R99): a 404 is a deleted object or one
   * the connection cannot see, which look alike, so each is to be shared with the connection (or the
   * loss ruled on). Sorted ids.
   */
  toShare: string[];
  /** What Notion said of each target of a dropped item (P8-R109): in its trash, 404, or live. Targets never asked are absent. */
  states: Record<string, NotionState>;
  /** Extract notes whose key this build has no class for: verify fails on them (P8-R99). */
  unknownNotes: { key: string; id: string }[];
  /** Whether a comment sweep finished after the latest freeze (P8-R103): verify fails without it. */
  sweep: { complete: boolean; reason: string | null };
};

export type CompareOptions = {
  /** When the extract was read (epoch ms): a row the ledger has no read time for uses it. */
  referenceTime: number;
  fetch?: typeof fetch;
  /** Asks Notion about a dropped item's target; without it such a target is a difference. */
  probe?: Probe;
};

const TZ = 'Europe/Istanbul';
/** Notion cuts a list in a page object at 25 (property items carry the rest). */
const PAGE_LIST_CAP = 25;
/** The time-dependent pass: dates within this of each other agree. */
const TIME_TOLERANCE_MS = 10 * 60_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type ManifestItem = { source_id: string; kind: string; hash: string | null; content_chars: number | null; threads: number | null; comments: number | null; files: number | null; bytes: number | null; target_id: string };
type ValuesRow = {
  id: string; title: string; values: Record<string, unknown>; computed: Record<string, Computed>; unique_num: number | null; created_by: string; created_at: number;
  edited_by: string; edited_at: number; content_chars: number; trashed: boolean;
};
type NotionProp = { id: string; type: string; [k: string]: unknown };
type NotionPageFile = { id: string; created_time: string; created_by: { id: string }; last_edited_time: string; last_edited_by: { id: string }; in_trash?: boolean; properties: Record<string, NotionProp> };
type DsProp = { id: string; type: string; [k: string]: unknown };
type DataSourceFile = { id: string; properties: Record<string, DsProp> };
type ItemsEntry = { object?: string; results?: Record<string, unknown>[]; property_item?: Record<string, unknown>; [k: string]: unknown };

function readDir<T>(dir: string, kind: string): Map<string, T> {
  const folder = join(dir, 'extract', kind);
  const out = new Map<string, T>();
  if (!existsSync(folder)) return out;
  for (const f of readdirSync(folder).sort()) if (f.endsWith('.json')) out.set(f.slice(0, -5), JSON.parse(readFileSync(join(folder, f), 'utf8')) as T);
  return out;
}
const readJson = <T>(path: string, empty: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : empty);
const readLines = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as T)
    : [];

/** A property id as written, or its other URL encoding (Notion ids are URL-encoded in some places). */
function idForms(id: string): string[] {
  const forms = [id];
  try {
    const d = decodeURIComponent(id);
    if (d !== id) forms.push(d);
    const e = encodeURIComponent(id);
    if (e !== id) forms.push(e);
  } catch {
    // Not URL-encoded.
  }
  return forms;
}
const sameId = (a: string, b: string) => idForms(a).includes(b);

/** Text with string literals and property tokens taken out (what the rule patterns read). */
const bare = (expr: string) => expr.replace(/\{\{[^}]*\}\}/g, ' ').replace(/"(?:[^"\\]|\\.)*"/g, '""');

/** The parity rule a formula's own expression falls under (F14), or null. */
export function parityRule(expression: string): ParityRule | null {
  const t = bare(expression);
  if (/\bround\s*\(/.test(t)) return 'round';
  if (/\bnot\b|\^/.test(t)) return 'not/^';
  if (/==|!=|<=|>=|<|>/.test(t)) return 'karşılaştırma';
  return null;
}

/** The read-backs of one target with the run's key. */
async function readBack(client: ErnationClient) {
  const manifest: ManifestItem[] = [];
  for (let cursor = ''; ; ) {
    const res = await client.call('GET', `/api/import/manifest${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (res.status !== 200) throw new MigrateError('verify_read_failed', `ErNation manifest okunamadı (HTTP ${res.status}).`);
    manifest.push(...((res.body.items as ManifestItem[]) ?? []));
    const next = res.body.next;
    if (typeof next !== 'string' || next === '') break;
    cursor = next;
  }
  const values = async (db: string, at: number | null): Promise<ValuesRow[]> => {
    const rows: ValuesRow[] = [];
    for (let cursor = ''; ; ) {
      const q = new URLSearchParams();
      if (cursor) q.set('cursor', cursor);
      if (at !== null) {
        q.set('at', String(at));
        q.set('tz', TZ);
      }
      const res = await client.call('GET', `/api/import/values/${db}${q.size ? `?${q.toString()}` : ''}`);
      if (res.status !== 200) throw new MigrateError('verify_read_failed', `ErNation değerleri okunamadı: ${db} (HTTP ${res.status}).`);
      rows.push(...((res.body.rows as ValuesRow[]) ?? []));
      const next = res.body.next;
      if (typeof next !== 'string' || next === '') break;
      cursor = next;
    }
    return rows;
  };
  /** Run items in Notion's shape (P8-R103: POST /api/import/notion), 25 a call. */
  const notion = async (ids: string[]): Promise<Map<string, NotionItem>> => {
    const out = new Map<string, NotionItem>();
    for (let i = 0; i < ids.length; i += 25) {
      const res = await client.call('POST', '/api/import/notion', { json: { ids: ids.slice(i, i + 25) } });
      if (res.status === 404) {
        // Some of these are not run items (missing: counted as such): read them one by one.
        for (const id of ids.slice(i, i + 25)) {
          const one = await client.call('POST', '/api/import/notion', { json: { ids: [id] } });
          if (one.status === 200) for (const it of (one.body.items as NotionItem[]) ?? []) out.set(it.source_id, it);
        }
        continue;
      }
      if (res.status !== 200) throw new MigrateError('verify_read_failed', `ErNation sayfaları okunamadı (HTTP ${res.status}).`);
      for (const it of (res.body.items as NotionItem[]) ?? []) out.set(it.source_id, it);
    }
    return out;
  };
  return { manifest, values, notion };
}

/** A run item as POST /api/import/notion gives it. */
type NotionItem = {
  source_id: string; id: string; kind: string; title: string; parent: { kind: string; id: string | null };
  blocks?: unknown[]; schema?: { properties: PropertyDef[] } | null; comments: { thread: string; block: string | null; author: string; text: string }[];
};

/** Every report item of the run: what the transforms give again, the load's and the extract's notes. */
function allItems(dir: string, rebuilt: ReportSink, unknownNotes: { key: string; id: string }[] = []): ReportItem[] {
  const sink = new ReportSink();
  const add = (i: ReportItem) => {
    try {
      sink.add(i);
    } catch {
      // A key this build does not know is no item of this report.
    }
  };
  for (const i of rebuilt.items()) add(i);
  // A load item with a key (or kind) this build has no class for fails verify, never skipped (P8-R103).
  for (const i of readLines<ReportItem>(join(dir, 'report', 'load-items.jsonl'))) {
    if (!Object.hasOwn(REPORT_KEYS, i.what)) unknownNotes.push({ key: String(i.what), id: String(i.object) });
    else add(i);
  }
  const notes = [
    ...readJson<{ key: string; id: string; detail?: string }[]>(join(dir, 'report', 'extract-notes.json'), []),
    // The cutover sweep's failed reads (P8-R103): a difference until a run reads them.
    ...readJson<{ key: string; id: string; detail?: string }[]>(join(dir, 'report', 'sweep-notes.json'), []),
  ];
  for (const n of notes) {
    if (!Object.hasOwn(REPORT_KEYS, n.key)) {
      unknownNotes.push({ key: n.key, id: n.id });
      continue;
    }
    const what = n.key as ReportKey;
    // An extract note's detail is the extract's own wording (an estimate), never content: kept as is.
    add({ kind: kindFor(what), object: n.id, what, ...(n.detail ? { detail: n.detail } : {}) });
  }
  return sink.items();
}

/**
 * The Notion id a `dropped` item points at (a relation's or mention's target, a synced block's
 * original, a data source outside the extract): the id in its detail (after `→` when there is one),
 * else null.
 */
export function targetOf(item: ReportItem): string | null {
  const m = UUID.exec(item.detail?.split('→').pop() ?? '');
  return m ? m[0].toLowerCase() : null;
}

/**
 * Notion's answer for an id the extract does not hold, through the read-only client (GET only): a
 * page, database, data source or block; `trashed` when Notion has it in the trash, `gone` when no
 * kind of object answers (404, or 400 for an id of another kind), `live` otherwise.
 */
export function notionProbe(client: NotionClient): Probe {
  const ask = async (path: string): Promise<NotionState | null> => {
    try {
      const o = await client.request<{ in_trash?: boolean; archived?: boolean }>('GET', path);
      return o.in_trash || o.archived ? 'trashed' : 'live';
    } catch (e) {
      if (e instanceof MigrateError && (e.status === 404 || e.status === 400)) return null;
      throw e;
    }
  };
  return async (id) => {
    for (const kind of ['pages', 'databases', 'data_sources', 'blocks']) {
      const s = await ask(`/v1/${kind}/${id}`);
      if (s !== null) return s;
    }
    return 'gone';
  };
}

/**
 * The comparison of the run folder `dir` with `target` (its origin) through the import key `key`.
 * After a delta it runs once the delta's last answer came back (the CLI runs it after, never on a timer).
 */
export async function compare(dir: string, target: string, key: string, opts: CompareOptions): Promise<CompareResult> {
  const ledger = await Ledger.open(dir);
  const inventory = readInventory(join(dir, INVENTORY_FILE));
  const usersMap = readJson<Record<string, { user_id: string | null; status: string }>>(join(dir, 'map', 'users.json'), {});
  const people = new Map<string, string>();
  const statuses = new Map<string, 'active' | 'pending' | 'placeholder'>();
  for (const [n, v] of Object.entries(usersMap)) {
    if (!v.user_id) continue;
    people.set(n, v.user_id);
    statuses.set(v.user_id, v.status as 'active' | 'pending' | 'placeholder');
  }
  const rebuilt = new ReportSink();
  const records = buildRecords(dir, inventory, {
    people,
    statuses,
    origin: target,
    report: rebuilt,
    previousGrants: new Map(Object.entries(readJson<Record<string, string>>(join(dir, 'map', 'grants.json'), {}))),
    previousPositions: new Map(Object.entries(readJson<Record<string, string>>(join(dir, 'map', 'positions.json'), {}))),
    loaded: (k) => ledger.get(k)?.stage === 'loaded',
  });
  const files = FileResolver.open(dir);
  // The records as they were sent: their files swapped (a file that did not move is its warning callout).
  const sent = records.map((r) => (fileKeys(r).length > 0 ? swapFiles(r, (k) => files.known(k, filePage(r)), rebuilt) : r));
  const unknownNotes: { key: string; id: string }[] = [];
  const items = allItems(dir, rebuilt, unknownNotes);

  const client = new ErnationClient({ origin: target, key, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  const back = await readBack(client);
  const manifest = new Map(back.manifest.map((m) => [m.source_id, m]));

  const pages = readDir<NotionPageFile>(dir, 'pages');
  const dataSources = new Map<string, DataSourceFile>();
  for (const ds of readDir<DataSourceFile>(dir, 'data_sources').values()) dataSources.set(uuidOf(ds.id) ?? ds.id, ds);
  const propertyItems = readDir<Record<string, ItemsEntry>>(dir, 'property_items');
  const comments = readDir<{ discussion_id: string }[]>(dir, 'comments');
  const fileIndex = readJson<Record<string, { sha?: string; size?: number }>>(join(dir, 'files', 'index.json'), {});

  const diffs: Diff[] = [];
  const timeDependent: Diff[] = [];
  const paritySensitive: Diff[] = [];
  const notionTruncated: { row: string; property: string }[] = [];
  let uncompared = 0;
  const compared = { rows: 0, values: 0, computed: 0, bodies: 0, shapes: 0 };
  const counts: Record<string, { notion: number; ernation: number }> = {};
  const count = (k: string, notion: number, ernation: number) => {
    const c = (counts[k] ??= { notion: 0, ernation: 0 });
    c.notion += notion;
    c.ernation += ernation;
  };

  // Report items that excuse a value: a text left out or a title cut (by property), relation ids dropped.
  const skipped = new Set<string>();
  const droppedTargets = new Map<string, Set<string>>();
  for (const i of items) {
    if ((i.what === 'text:too_long' || i.what === 'content:cut') && i.detail) skipped.add(`${i.object}|${i.detail}`);
    if (i.what === 'relation:target_missing' && i.detail?.includes('→')) {
      const [prop, t] = i.detail.split('→') as [string, string];
      const k = `${i.object}|${prop}`;
      droppedTargets.set(k, (droppedTargets.get(k) ?? new Set()).add(t.toLowerCase()));
    }
  }

  // The Notion side from the raw extract (P8-R99, review 3): what ErNation must hold, body text, files and rich text.
  const expected_ = expectedObjects(dir, inventory);
  const expected = expected_;
  const rawRefs: RawRefs = {
    user: (id) => people.get(id) ?? null,
    page: (id) => expected.kinds.has(id) || expected.aliases.has(id),
    resolve: (id) => expected.aliases.get(id) ?? id,
    origin: target,
    tz: TZ,
  };
  const nctx: NormalizeCtx = {
    people,
    refs: { user: rawRefs.user, page: rawRefs.page, resolve: rawRefs.resolve, origin: target, tz: TZ },
    raw: rawRefs,
  };
  const rawDatabases = readDir<{ id: string; icon?: unknown; cover?: unknown }>(dir, 'databases');
  /** ErNation's schemas as it shows them (the values are compared over these, P8-R103). */
  const ernSchemas = new Map<string, Schema>();
  const originals = syncedOriginals(readDir<unknown>(dir, 'blocks').values());
  const overrides = (inventory.overrides ?? {}) as Overrides;


  // --- objects: every page, database and row Notion has live is in the manifest, and nothing else ---
  const kinds = new Map<string, string>();
  const trashedIds = new Set<string>();
  for (const r of sent) {
    if (r.kind === 'trash') trashedIds.add(r.id);
    // Comment threads by their records (their comments are counted from the raw extract below).
    if (r.kind !== 'thread' || kinds.has(r.id)) continue;
    kinds.set(r.id, r.kind);
    const m = manifest.get(r.id);
    count('threads', 1, m && m.kind === r.kind ? 1 : 0);
    if (!m || m.kind !== r.kind) diffs.push({ page: r.id, kind: 'missing', notion: r.kind, ernation: m?.kind ?? null });
  }
  for (const [id, kind] of expected.kinds) {
    kinds.set(id, kind);
    const m = manifest.get(id);
    const ok = m !== undefined && m.kind === kind;
    count(`${kind}s`, 1, ok ? 1 : 0);
    // A report item explains a missing object, never excuses it (P8-R103).
    if (!ok) diffs.push({ ...(kind === 'row' ? { row: id } : { page: id }), kind: 'missing', notion: kind, ernation: m?.kind ?? null });
  }
  for (const id of trashedIds) if (!manifest.has(id)) diffs.push({ page: id, kind: 'missing', notion: 'trash', ernation: null });
  for (const m of back.manifest) {
    if ((m.kind === 'page' || m.kind === 'database' || m.kind === 'row' || m.kind === 'thread') && !kinds.has(m.source_id) && !trashedIds.has(m.source_id)) {
      diffs.push({ page: m.source_id, kind: 'extra', notion: null, ernation: m.kind });
    }
  }

  // --- ErNation in Notion's shape: titles, parents, block structure, comments, schemas (P8-R103) ---
  const shaped = await back.notion([...expected.kinds.keys()].filter((id) => manifest.has(id)));
  const rawDbs = rawDatabases;
  const sc = { refs: rawRefs, overrides, originals, copies: expected.copies, databases: new Set([...expected.kinds].filter(([, k]) => k === 'database').map(([id]) => id)) };
  const cutBodies = new Set(items.filter((i) => i.what === 'content:cut' && /^\d+$/.test(i.detail ?? '')).map((i) => i.object));
  const plainTitle = (rt: unknown) => (Array.isArray(rt) ? rt.map((x) => (typeof x === 'object' && x !== null ? String((x as { plain_text?: unknown }).plain_text ?? '') : '')).join('') : '');
  const cleanTitle = (t: string) => Array.from(stripInvisible(t).trim()).slice(0, MAX_TITLE).join('');
  for (const [id, kind] of expected.kinds) {
    const it = shaped.get(id);
    if (!it) {
      // In the manifest but not readable in Notion's shape: nothing of it could be compared.
      if (manifest.has(id)) diffs.push({ ...(kind === 'row' ? { row: id } : { page: id }), kind: 'missing', notion: 'shape', ernation: null });
      continue;
    }
    compared.shapes++;
    // Title (pages and databases; a row's title is its title value).
    if (kind !== 'row') {
      let want: string | null = null;
      const page = pages.get(id);
      if (page) want = cleanTitle(plainTitle(Object.values(page.properties).find((p) => p.type === 'title')?.title));
      else {
        const dbObj = rawDbs.get(id) as { title?: unknown; data_sources?: { id: string; name?: string }[] } | undefined;
        const owner = dbObj ?? ([...rawDbs.values()].find((d) => ((d as { data_sources?: { id: string }[] }).data_sources ?? []).some((r) => (uuidOf(r.id) ?? r.id) === id)) as typeof dbObj);
        if (owner) {
          const title = cleanTitle(plainTitle(owner.title));
          if (kind === 'page' || (owner.data_sources ?? []).length <= 1) want = title;
          else {
            const ref = (owner.data_sources ?? []).find((r) => (uuidOf(r.id) ?? r.id) === expected.sourceOf.get(id));
            const ds = dataSources.get(expected.sourceOf.get(id) ?? '') as { title?: unknown } | undefined;
            const dsName = (ref?.name ?? '').trim() || cleanTitle(plainTitle(ds?.title)) || 'Adsız';
            want = Array.from(`${title} — ${dsName}`).slice(0, MAX_TITLE).join('');
          }
        }
      }
      if (want !== null && cleanTitle(it.title) !== want) diffs.push({ page: id, kind: 'title', notion: want, ernation: it.title });
    }
    // Parent: a root at the top of its space, anything else under its Notion parent.
    const at = expected.parents.get(id);
    if (at) {
      let ok = at.kind === 'root' ? it.parent.kind === 'teamspace' || it.parent.kind === 'private' : it.parent.kind === at.kind && it.parent.id === at.id;
      // A root sits in its own space: the teamspace it was sent to, or its owner's private space.
      if (ok && at.kind === 'root' && at.root !== undefined) {
        const root = inventory.roots.find((r) => r.id === at.root);
        const space = root ? (root.space_override ?? root.space) : null;
        if (space) {
          if (space.kind === 'teamspace') {
            const ts = inventory.teamspaces.find((t) => t.notion_id === space.teamspace);
            const want = ts ? (ts.target.mode === 'existing' ? ts.target.teamspace : ts.notion_id) : space.teamspace;
            ok = it.parent.kind === 'teamspace' && it.parent.id === want;
          } else {
            const want = people.get(space.owner);
            ok = it.parent.kind === 'private' && want !== undefined && it.parent.id === want;
          }
        }
      }
      if (!ok) diffs.push({ ...(kind === 'row' ? { row: id } : { page: id }), kind: 'parent', notion: at.kind === 'root' ? 'root' : at.id, ernation: it.parent.id ?? it.parent.kind });
    }
    // Block structure, text, links and states.
    if (kind !== 'database' && !cutBodies.has(id)) {
      const want = rawStructure(expected.bodies.get(id) ?? [], sc);
      const got = ernStructure(it.blocks ?? [], TZ);
      const first = want.findIndex((x, i) => x !== got[i]);
      if (first >= 0 || want.length !== got.length) diffs.push({ page: id, kind: 'block', notion: { blocks: want.length, at: first < 0 ? want.length : first }, ernation: { blocks: got.length } });
    }
    // Comment text and authors.
    const listed = comments.get(id) ?? [];
    const rawComments = listed.map((c) => `${people.get((c as { created_by?: { id?: string } }).created_by?.id ?? '') ?? `notion:${(c as { created_by?: { id?: string } }).created_by?.id ?? ''}`}|${rawCommentText(c, rawRefs)}`).sort();
    const ernComments = it.comments.map((c) => `${c.author}|${c.text}`).sort();
    if (JSON.stringify(rawComments) !== JSON.stringify(ernComments)) diffs.push({ page: id, kind: 'comment_text', notion: { comments: rawComments.length }, ernation: { comments: ernComments.length } });
    // Every property Notion's data source has is in ErNation's schema (P8-R103).
    if (kind === 'database') {
      const ds = dataSources.get(expected.sourceOf.get(id) ?? '');
      const have = new Set((it.schema?.properties ?? []).map((p) => p.id));
      // Names as the transform cleans them (schema.ts): an empty one is "Adsız n" in schema order, over every property.
      let emptyProps = 0;
      for (const p of Object.values(ds?.properties ?? {})) {
        const cleaned = cleanName((p as { name?: string }).name ?? '');
        const wantName = cleaned === null ? `Adsız ${++emptyProps}` : cleaned;
        const mine = (it.schema?.properties ?? []).find((q) => idForms(p.id).some((f) => f === q.id));
        if (!mine) {
          diffs.push({ database: id, property: p.id, kind: 'missing', notion: p.type, ernation: null });
          continue;
        }
        // A renamed property is a difference (P8-R103 round 3).
        if (mine.name !== wantName) diffs.push({ database: id, property: p.id, kind: 'schema', notion: `name:${wantName}`, ernation: `name:${mine.name}` });
        // Select, multi-select and status options: each by its (mapped) id, with its cleaned name.
        if (p.type === 'select' || p.type === 'multi_select' || p.type === 'status') {
          const raw = ((p[p.type] as { options?: { id: string; name: string }[] } | undefined)?.options ?? []) as { id: string; name: string }[];
          const have2 = new Map(((mine as { config?: { options?: { id: string; name: string }[] } }).config?.options ?? []).map((o) => [o.id, o.name]));
          let emptyOpts = 0;
          for (const o of raw) {
            const oc = cleanName(o.name ?? '');
            const wantOpt = oc === null ? `Adsız ${++emptyOpts}` : oc;
            const got = have2.get(mapOptionId(o.id));
            if (got === undefined) diffs.push({ database: id, property: p.id, kind: 'schema', notion: `option:${o.id}`, ernation: null });
            else if (got !== wantOpt) diffs.push({ database: id, property: p.id, kind: 'schema', notion: `option:${o.id}:${wantOpt}`, ernation: `option:${o.id}:${got}` });
          }
        }
      }
      if (it.schema) ernSchemas.set(id, { properties: it.schema.properties, sub_items: null } as Schema);
    }
  }

  // --- bodies, threads, files per page: body text and files read from Notion's own JSON -------------
  const cut = new Set(items.filter((i) => i.what === 'content:cut' && /^\d+$/.test(i.detail ?? '')).map((i) => i.object));
  for (const [id, kind] of expected.kinds) {
    const m = manifest.get(id);
    if (!m) continue;
    const tree = expected.bodies.get(id);
    const page = pages.get(id);
    if (kind !== 'database') {
      compared.bodies++;
      // A body the import cut (content:cut) is that item's difference.
      if (!cut.has(id)) {
        const want = Array.from(rawBodyText(tree ?? [], rawRefs, overrides, originals)).length;
        if (m.content_chars !== want) diffs.push({ page: id, kind: 'text_length', notion: want, ernation: m.content_chars });
      }
    }
    const keys = new Set<string>();
    if (tree) treeFiles(tree, originals, keys);
    const own = (page ?? rawDatabases.get(id)) as { icon?: unknown; cover?: unknown; properties?: unknown } | undefined;
    for (const k of [iconFile(own?.icon), iconFile(own?.cover)]) if (k) keys.add(k);
    if (kind === 'row') propertyFiles(own?.properties, keys);
    commentFiles(comments.get(id), keys);
    const bytes = [...keys].reduce((n, k) => n + (fileIndex[k]?.size ?? 0), 0);
    count('files', keys.size, m.files ?? 0);
    count('bytes', bytes, m.bytes ?? 0);
    if ((m.files ?? 0) !== keys.size || (m.bytes ?? 0) !== bytes) diffs.push({ page: id, kind: 'file', notion: { files: keys.size, bytes }, ernation: { files: m.files, bytes: m.bytes } });
    const listed = comments.get(id) ?? [];
    const threads = new Set(listed.map((c) => c.discussion_id)).size;
    count('threads_open', threads, m.threads ?? 0);
    count('comments', listed.length, m.comments ?? 0);
    if ((m.threads ?? 0) !== threads || (m.comments ?? 0) !== listed.length) {
      diffs.push({ page: id, kind: 'comment', notion: { threads, comments: listed.length }, ernation: { threads: m.threads, comments: m.comments } });
    }
  }

  // --- views per database: the extract's views of its data source against ErNation's (review 13) ---
  const viewFiles = readDir<{ source?: string | null; views?: object[] | null }>(dir, 'views');
  for (const r of records) {
    if (r.kind !== 'database') continue;
    const m = manifest.get(r.id) as (ManifestItem & { views?: number | null }) | undefined;
    if (!m || typeof m.views !== 'number') continue;
    const ds = uuidOf(r.data_source_id) ?? r.data_source_id;
    const owner = (dataSources.get(ds) as { parent?: { database_id?: string } } | undefined)?.parent?.database_id;
    const notionDb = viewFiles.has(r.id) ? r.id : owner ? (uuidOf(owner) ?? owner) : r.id;
    const list = viewFiles.get(notionDb)?.views ?? null;
    let want = 1;
    if (list !== null) {
      const named = list.filter((v) => typeof (v as { data_source_id?: unknown }).data_source_id === 'string');
      const mine = named.length > 0 ? named.filter((v) => uuidOf((v as { data_source_id: string }).data_source_id) === ds) : notionDb === r.id ? list : [];
      // Views the transform leaves out are its report's (a form, one that does not read): counted there. Only the
      // database's own views count: a linked view block shows this database too, and its skipped views are reported
      // on it as well (rehearsal 2026-12-04: +1 in three databases). An item whose view id is unknown ('?') counts.
      const own = new Set(mine.flatMap((v) => (typeof (v as { id?: unknown }).id === 'string' ? [(v as { id: string }).id, uuidOf((v as { id: string }).id) ?? (v as { id: string }).id] : [])));
      const viewOf = (i: { what: string; detail?: string }) => (i.what === 'view:form' ? (i.detail ?? '') : (i.detail ?? '').split(':skipped:')[0]!);
      const skipped = items.filter(
        (i) => i.object === r.id && (i.what === 'view:form' || (i.what === 'view:unreadable' && /:skipped:/.test(i.detail ?? ''))) && (own.has(viewOf(i)) || viewOf(i) === '?' || viewOf(i) === ''),
      ).length;
      want = Math.max(1, mine.length - skipped);
    }
    count('views', want, m.views);
    if (want !== m.views) diffs.push({ database: r.id, kind: 'count', property: 'views', notion: want, ernation: m.views });
  }

  // --- databases: rows, values, computed ----------------------------------------------------------
  const schemas = new Map<string, Schema>();
  const dsOf = new Map<string, string>();
  for (const r of records) {
    if (r.kind === 'database') {
      schemas.set(r.id, r.schema);
      dsOf.set(r.id, uuidOf(r.data_source_id) ?? r.data_source_id);
    }
    if (r.kind === 'schemas') for (const s of r.schemas) schemas.set(s.db, s.schema);
  }
  // A row sent first as a stub and again whole is one row (the last record of its id).
  const lastRow = new Map<string, Extract<LoadRecord, { kind: 'row' }>>();
  for (const r of records) if (r.kind === 'row') lastRow.set(r.id, r);
  const rowsOf = new Map<string, Extract<LoadRecord, { kind: 'row' }>[]>();
  for (const r of lastRow.values()) rowsOf.set(r.db, [...(rowsOf.get(r.db) ?? []), r]);
  // Names as Notion writes them in a formula's text: page titles, people's Notion names.
  const titleOf = new Map<string, string>();
  for (const r of records) if (r.kind === 'page' || r.kind === 'row' || r.kind === 'database') titleOf.set(r.id, r.title);
  const notionName = new Map<string, string>();
  for (const u of readDir<{ id: string; name?: string | null } | { id: string; name?: string | null }[]>(dir, 'users').values()) for (const x of Array.isArray(u) ? u : [u]) if (x.name) notionName.set(x.id, x.name);
  const notionOf = new Map([...people].map(([n, e]) => [e, n]));
  /** ErNation's page or person list as the names Notion writes for it (titles, people's Notion names), with which. */
  const asNames = (v: Canon): { kind: 'p' | 'u'; names: string[] } | null => {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : null;
    if (!list || list.length === 0 || !list.every((x) => typeof x === 'string' && /^[pu]:/.test(x))) return null;
    const kinds = new Set((list as string[]).map((x) => x[0]));
    if (kinds.size !== 1) return null;
    const kind = (list[0] as string)[0] as 'p' | 'u';
    const names = (list as string[]).map((x) => (x.startsWith('p:') ? (titleOf.get(x.slice(2)) ?? '') : (notionName.get(notionOf.get(x.slice(2)) ?? '') ?? ''))).sort();
    return { kind, names };
  };
  /**
   * Notion's text of a formula's page or person list against ErNation's list: people joined by a
   * comma, pages by a space (the rehearsal's API answers; review 10). Pages whose titles hold a space
   * cannot be split back: 'ambiguous' (counted as uncompared, never equal).
   */
  const sameAsText = (n: Canon, e: Canon): boolean | 'ambiguous' => {
    if (typeof n !== 'string') return false;
    const got = asNames(e);
    if (got === null) return false;
    const { kind, names } = got;
    if (kind === 'u') return JSON.stringify(n.split(',').map((x) => x.trim()).sort()) === JSON.stringify(names.map((x) => x.trim()));
    if (names.length === 1) return n === names[0];
    if (names.some((x) => x.includes(' ') || x === '')) return 'ambiguous';
    return JSON.stringify(n.split(' ').sort()) === JSON.stringify(names);
  };
  const dsProp = (ds: string, prop: string): DsProp | undefined => Object.values(dataSources.get(ds)?.properties ?? {}).find((p) => sameId(p.id, prop));
  /** Data source of an ErNation database id. */
  const dsOfDb = (db: string) => dsOf.get(db) ?? db;

  // Formula properties that read now() or a relation, directly or through what they read (memoised).
  const memo = new Map<string, { volatile: boolean; rule: ParityRule | null }>();
  const traits = (ds: string, prop: string, seen = new Set<string>()): { volatile: boolean; rule: ParityRule | null } => {
    const k = `${ds}|${prop}`;
    const hit = memo.get(k);
    if (hit) return hit;
    if (seen.has(k)) return { volatile: false, rule: null };
    seen.add(k);
    const p = dsProp(ds, prop);
    let out = { volatile: false, rule: null as ParityRule | null };
    if (p?.type === 'formula') {
      const expr = String((p.formula as { expression?: unknown } | undefined)?.expression ?? '');
      out = { volatile: /\bnow\s*\(\s*\)/.test(bare(expr)), rule: parityRule(expr) };
      for (const t of formulaTokens(expr, ds, propertyNames(dataSources.get(ds)?.properties ?? {}))) {
        const sub = traits(t.dataSourceId === OWN_DATA_SOURCE ? ds : t.dataSourceId, t.propId, seen);
        out = { volatile: out.volatile || sub.volatile, rule: out.rule ?? sub.rule };
      }
    } else if (p?.type === 'rollup') {
      const c = p.rollup as { relation_property_id?: string; rollup_property_id?: string } | undefined;
      const rel = c?.relation_property_id ? dsProp(ds, c.relation_property_id) : undefined;
      const target = (rel?.relation as { data_source_id?: string } | undefined)?.data_source_id;
      if (target && c?.rollup_property_id) {
        const sub = traits(uuidOf(target) ?? target, c.rollup_property_id, seen);
        out = { volatile: sub.volatile, rule: sub.rule };
      }
    }
    memo.set(k, out);
    return out;
  };
  /** The relation properties a computed property reads on its own row. */
  const relationsRead = (ds: string, prop: string): string[] => {
    const p = dsProp(ds, prop);
    if (p?.type === 'rollup') {
      const id = (p.rollup as { relation_property_id?: string } | undefined)?.relation_property_id;
      return id ? [id] : [];
    }
    if (p?.type === 'formula') {
      const expr = String((p.formula as { expression?: unknown } | undefined)?.expression ?? '');
      return formulaTokens(expr, ds, propertyNames(dataSources.get(ds)?.properties ?? {}))
        .filter((t) => t.dataSourceId === ds && ['relation', 'rollup'].includes(dsProp(ds, t.propId)?.type ?? ''))
        .flatMap((t) => (dsProp(ds, t.propId)?.type === 'relation' ? [t.propId] : relationsRead(ds, t.propId)));
    }
    return [];
  };

  type Later = { db: string; row: string; prop: PropertyDef; notion: Canon; at: number; rule: ParityRule | null };
  const later: Later[] = [];

  for (const r of records) {
    if (r.kind !== 'database') continue;
    const db = r.id;
    const schema = ernSchemas.get(db) ?? schemas.get(db)!;
    const ds = dsOfDb(db);
    const expected = (expected_.rowsOf.get(ds) ?? []).map((id) => ({ id }));
    if (!manifest.has(db)) {
      count(`rows:${db}`, expected.length, 0);
      continue;
    }
    const got = await back.values(db, null);
    count(`rows:${db}`, expected.length, got.length);
    if (got.length !== expected.length) diffs.push({ database: db, kind: 'count', notion: expected.length, ernation: got.length });
    const gotById = new Map(got.map((g) => [g.id, g]));
    const wantIds = new Set(expected.map((e) => e.id));
    for (const g of got) {
      if (trashedIds.has(g.id)) diffs.push({ database: db, row: g.id, kind: 'extra', notion: 'trash', ernation: 'live' });
      else if (!wantIds.has(g.id)) diffs.push({ database: db, row: g.id, kind: 'extra', notion: null, ernation: 'row' });
    }
    for (const want of expected) {
      const g = gotById.get(want.id);
      const page = pages.get(want.id);
      if (!g || !page) {
        if (!g && manifest.has(want.id)) diffs.push({ database: db, row: want.id, kind: 'missing', notion: 'row', ernation: 'trashed' });
        continue;
      }
      compared.rows++;
      const items = propertyItems.get(want.id) ?? {};
      const raw = (prop: string): NotionProp | undefined => Object.values(page.properties).find((p) => sameId(p.id, prop));
      const itemsOf = (prop: string): ItemsEntry | undefined => {
        for (const f of idForms(prop)) if (items[f]) return items[f];
        return undefined;
      };
      /** A list the page object cut at 25 with no property item fetched: Notion's value is not whole (F15). */
      const cutList = (prop: string): boolean => {
        const v = raw(prop);
        if (!v || itemsOf(prop)) return false;
        const list = v[v.type];
        return v.has_more === true || (Array.isArray(list) && list.length >= PAGE_LIST_CAP);
      };
      // Meta: unique number, authors, times.
      const uid = Object.values(page.properties).find((p) => p.type === 'unique_id');
      if (uid) {
        const n = (uid.unique_id as { number?: unknown } | null)?.number;
        const want_ = typeof n === 'number' ? n : null;
        if (want_ !== g.unique_num) diffs.push({ database: db, row: want.id, kind: 'unique_id', notion: want_, ernation: g.unique_num });
      }
      const by = (u: { id: string }) => people.get(u.id) ?? `notion:${u.id}`;
      if (by(page.created_by) !== g.created_by) diffs.push({ database: db, row: want.id, property: 'created_by', kind: 'author', notion: by(page.created_by), ernation: g.created_by });
      if (by(page.last_edited_by) !== g.edited_by) diffs.push({ database: db, row: want.id, property: 'edited_by', kind: 'author', notion: by(page.last_edited_by), ernation: g.edited_by });
      if (Date.parse(page.created_time) !== g.created_at) diffs.push({ database: db, row: want.id, property: 'created_at', kind: 'time', notion: Date.parse(page.created_time), ernation: g.created_at });
      if (Date.parse(page.last_edited_time) !== g.edited_at) diffs.push({ database: db, row: want.id, property: 'edited_at', kind: 'time', notion: Date.parse(page.last_edited_time), ernation: g.edited_at });

      for (const prop of schema.properties) {
        const v = raw(prop.id);
        if (prop.type === 'formula' || prop.type === 'rollup') {
          if (prop.type === 'formula' && prop.config.expression === '') continue;
          const item = itemsOf(prop.id);
          // A fetched property item (a formula's, or a rollup list's summary) is Notion's whole value.
          const source: Record<string, unknown> | undefined = item?.object === 'property_item' ? item : item?.property_item ? item.property_item : v;
          if (!source) {
            // No value from Notion at all: a gap --strict names (review 14).
            uncompared++;
            continue;
          }
          const n = notionComputed(source, nctx);
          const e = ernationComputed(g.computed?.[prop.id]);
          if (!n.comparable || !e.comparable) {
            uncompared++;
            continue;
          }
          compared.computed++;
          // A value over a list Notion cut at 25 with no property item read is not whole on either
          // side, equal or not (P8-R99): listed, and verify fails on it.
          if (!item && relationsRead(ds, prop.id).some(cutList)) {
            notionTruncated.push({ row: want.id, property: prop.id });
            continue;
          }
          if (sameCanon(n.value, e.value)) continue;
          const asText = sameAsText(n.value, e.value);
          if (asText === true) continue;
          if (asText === 'ambiguous') {
            uncompared++;
            continue;
          }
          const t = traits(ds, prop.id);
          if (t.volatile) {
            const read = ledger.get(`extract:page:${want.id}`)?.read;
            later.push({ db, row: want.id, prop, notion: n.value, at: read ? Date.parse(read) : opts.referenceTime, rule: t.rule });
            continue;
          }
          const d: Diff = { database: db, row: want.id, property: prop.id, kind: 'computed', notion: n.value, ernation: e.value };
          // A cell error in ErNation is a formula that does not run there, never a parity question.
          const failed = e.value !== null && typeof e.value === 'object' && !Array.isArray(e.value) && 'err' in e.value;
          if (t.rule && !failed) paritySensitive.push({ ...d, rule: t.rule });
          else diffs.push(d);
          continue;
        }
        if (prop.type === 'unique_id' || prop.type === 'created_time' || prop.type === 'created_by' || prop.type === 'last_edited_time' || prop.type === 'last_edited_by') continue;
        if (skipped.has(`${want.id}|${prop.id}`)) continue;
        compared.values++;
        const notionType = prop.type === 'phone' ? 'phone_number' : prop.type;
        const item = itemsOf(prop.id);
        let n = v ? notionValue(v.type, v, item?.results, nctx) : notionValue(notionType, {}, undefined, nctx);
        // Relation ids the transform dropped are the report's (relation:target_missing), not this value's.
        const gone = droppedTargets.get(`${want.id}|${prop.id}`);
        if (gone && Array.isArray(n)) {
          const kept = (n as string[]).filter((x) => !gone.has(String(x).toLowerCase()));
          n = kept.length > 0 ? kept : null;
        }
        const e = ernationValue(prop.type, prop.type === 'title' ? g.title : g.values?.[prop.id]);
        if (cutList(prop.id)) {
          notionTruncated.push({ row: want.id, property: prop.id });
          continue;
        }
        if (sameCanon(n, e)) continue;
        diffs.push({ database: db, row: want.id, property: prop.id, kind: 'value', notion: n, ernation: e });
      }
    }
  }

  // --- time-dependent formulas: recomputed at the row's read time ----------------------------------
  const byDbMinute = new Map<string, Later[]>();
  for (const l of later) {
    const minute = Math.floor(l.at / 60_000) * 60_000;
    const k = `${l.db}|${minute}`;
    byDbMinute.set(k, [...(byDbMinute.get(k) ?? []), l]);
  }
  for (const [k, list] of byDbMinute) {
    const [db, minute] = k.split('|') as [string, string];
    const rows = new Map((await back.values(db, Number(minute))).map((g) => [g.id, g]));
    for (const l of list) {
      const e = ernationComputed(rows.get(l.row)?.computed?.[l.prop.id]).value;
      if (sameCanon(l.notion, e, TIME_TOLERANCE_MS)) continue;
      timeDependent.push({ database: l.db, row: l.row, property: l.prop.id, kind: 'computed', notion: l.notion, ernation: e, ...(l.rule ? { rule: l.rule } : {}) });
    }
  }

  // --- report items by class ----------------------------------------------------------------------
  const unsupported: ReportItem[] = [];
  const dropped: (ReportItem & { excused: NotionState | null })[] = [];
  const mapped: ReportItem[] = [];
  const asked = new Map<string, NotionState>();
  const toShare = new Set<string>();
  const lost: ReportItem[] = [];
  for (const i of items) {
    const cls: ReportClass = REPORT_KEYS[i.what];
    if (cls === 'mapped') mapped.push(i);
    else if (cls === 'api_unavailable' || cls === 'phase2') unsupported.push(i);
    else lost.push(i);
  }
  const excuseOf = new Map<ReportItem, NotionState | null>();
  for (const i of lost) {
    const t = targetOf(i);
    let excused: NotionState | null = null;
    if (t !== null) {
      const extracted = pages.get(t);
      if (extracted?.in_trash) {
        excused = 'trashed';
        asked.set(t, 'trashed');
      } else if (!extracted && opts.probe) {
        if (!asked.has(t)) asked.set(t, await opts.probe(t));
        // Only Notion's trash excuses: a 404 is a deleted object or one not shared, alike (P8-R99).
        excused = asked.get(t) === 'trashed' ? 'trashed' : null;
      }
      if (excused === null && !extracted) toShare.add(t);
    }
    excuseOf.set(i, excused);
  }
  // A property dropped because it reads a dropped property (`<prop>:<what it reads>`) goes with that one.
  for (const i of lost) {
    if (excuseOf.get(i) !== null || targetOf(i) !== null || !i.detail?.includes(':')) continue;
    const read = i.detail.slice(i.detail.indexOf(':') + 1);
    const cause = lost.find((c) => c !== i && c.object === i.object && (c.what === i.what || i.what === 'formula:reads_dropped') && (c.detail?.startsWith(`${read}→`) || c.detail?.startsWith(`${read}:`)));
    if (cause) excuseOf.set(i, excuseOf.get(cause) ?? null);
  }
  for (const i of lost) {
    const excused = excuseOf.get(i) ?? null;
    dropped.push({ ...i, excused });
    if (excused === null) diffs.push({ page: i.object, kind: dropKind(i.what), notion: targetOf(i), ernation: null, report: i.what });
  }

  // --- what is listed, never silent ---------------------------------------------------------------
  const settle = readJson<{ db: string; row: string; property: string; code: string }[]>(join(dir, 'report', 'settle-problems.json'), []);
  const close = readJson<{ count?: number }>(join(dir, 'report', CLOSE_RELATIONS_FILE), {});
  const pending = readJson<{ id: string; code: string }[]>(join(dir, 'report', 'load-pending.json'), []);
  const placeholders = [...statuses.values()].filter((s) => s === 'placeholder').length;
  return {
    diffs,
    timeDependent,
    paritySensitive,
    notionTruncated,
    unsupported,
    dropped,
    mapped,
    people: { mapped: statuses.size - placeholders, placeholders },
    counts,
    listed: { settle, closeDropped: close.count ?? 0, skippedFavorites: pending.filter((p) => p.code === 'skipped').map((p) => p.id), pending: pending.filter((p) => p.code !== 'skipped') },
    uncompared,
    compared,
    toShare: [...toShare].sort(),
    states: Object.fromEntries([...asked].sort(([a], [b]) => (a < b ? -1 : 1))),
    unknownNotes,
    sweep: sweepStatus(dir),
  };
}

/** The difference kind a lost item is counted as. */
function dropKind(what: ReportKey): DiffKind {
  if (what === 'relation:target_missing' || what === 'mention:unmigrated' || what === 'link:unsafe' || what === 'formula:unsupported' || what === 'formula:reads_dropped' || what === 'path_refused') return 'value';
  if (what === 'file:failed' || what === 'file:too_large' || what === 'icon:insecure_url' || what === 'block:media_unknown') return 'file';
  if (what === 'comment:cut' || what === 'comment:anchor_page' || what === 'thread:gone' || what === 'comment:sweep_failed') return 'comment';
  if (what === 'content:cut' || what === 'text:too_long' || what === 'linked_view:cut' || what === 'block:synced_missing') return 'text_length';
  return 'missing';
}

