// An in-memory ErNation `/api/import/*` for the load tests (Plan 8 Task 10). It applies records the
// way Task 3's Workspace DO does, with the shared rules the DO itself runs: every line passes
// `validateImportRecord`, a batch over IMPORT_MAX_RECORDS or IMPORT_MAX_STATEMENTS (shared
// `estimateStatements`) is 413, `schemas` records validate with `validateSchema` against their whole
// component, row values pass `normalizeValue`, the take cap defers what comes after 1 MB of records,
// a record whose parent or database is not there yet is `deferred`, the same hash is `unchanged`.
// Task 4's pieces (`thread` records, `/file`, `/settle`) answer as the merged server does (409
// import_file_pending for an upload in flight, `created` and `rows_written` on a stored file, 503
// import_retry for a settle step to send again, `{ row, property, code }` problems): a file is stored once per (page, source key) and its name travels
// in a multipart body. Moves follow Task 3: one move a batch (the rest deferred), a move under the
// moved page's own subtree refused `import_move_cycle`, a row whose database changed moves to it.
// An option named by a name its property lacks refuses the whole batch (400 naming the record).
// Nothing here talks to a network: `fetch` is a function the loader is given.
import {
  bodyFits,
  estimateStatements,
  IMPORT_MAX_BATCH_BYTES,
  IMPORT_MAX_RECORDS,
  IMPORT_MAX_STATEMENTS,
  importRecordKey,
  normalizeValue,
  parseBlocks,
  READ_ONLY_TYPES,
  validateImportRecord,
  validateSchema,
  type ImportRecord,
  type Schema,
} from '@ernation/shared';

export const FAKE_IMPORT_KEY = 'imp_fake-key'; // fake; never a real key
export const FAKE_ORIGIN = 'http://localhost:8799';

/** The take cap of one call (worker/src/import/apply.ts IMPORT_TAKE_BYTES). */
const TAKE_BYTES = 1_000_000;

type Status = 'applied' | 'unchanged' | 'deferred' | 'refused' | 'skipped';
export type LogEntry = { batch: number; key: string; kind: string; status: Status; code?: string };
type Node = { id: string; kind: 'page' | 'database' | 'row'; parent: string | null; trashedAt: number | null; record: Record<string, unknown> };
type Fault = { status: number; code: string; times: number };

export type Account = { id: string; email: string };

export type FakeErnationOptions = {
  /** Accounts that exist before the load: email (any case) → user id. */
  accounts?: Account[];
  /** The run's owner (a private section the run may write). */
  owner?: string;
  /** Wall time each batch reports (batch number from 1). */
  wallMs?: (batch: number) => number;
  /** D1 rows written per applied record. */
  rowsWritten?: (r: { kind: string }) => number;
  /** Keys answered `deferred` the first time they arrive. */
  deferOnce?: string[];
  /** Keys always answered `deferred`. */
  deferAlways?: string[];
  /** Largest file the server stores. */
  maxFileBytes?: number;
  /** Rows a settle call computes. */
  settlePerCall?: number;
  /** The server's clock (trash stamps). */
  now?: () => number;
  /** More lines than this in one batch: 413 import_batch_too_large (a server whose limit shrank). */
  maxLines?: number;
  /** Favorites answered `skipped` (their person cannot see the page). */
  skipFavorites?: string[];
  /** The first this many uploads answer 409 import_file_pending (an upload of the file still in flight, Task 4). */
  fileBusy?: number;
  /** The settle call with this number (from 1) answers 503 import_retry and computes nothing (Task 4). */
  settleRetryAt?: number;
  /**
   * Rows a settle pass of `db` changes (pass from 1: a call without a cursor starts one); default: the
   * rows of the call in the first pass, none afterwards (values settle in one pass, as most do).
   */
  settleWrites?: (db: string, pass: number, rows: number) => number;
  /** Problems every settle call lists (`relation_target_missing` until close, Task 4). */
  settleProblems?: { row: string; property: string; code: string }[];
  /** The run `GET /api/import/status` answers (Task 12's preflight); default an open run. */
  run?: { id: string; state: 'open' | 'closing' | 'closed' } | null;
  /** Accounts waiting for the owner's approval: email (any case) → user id (`status: 'pending'`). */
  pending?: Account[];
};

const enc = new TextEncoder();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8' } });
const error = (status: number, code: string, params?: Record<string, unknown>) => json(status, { error: `fake ${code}`, code, ...(params ? { params } : {}) });

/** A deterministic placeholder id for a Notion user (what the server would create). */
const placeholderId = (notion: string) => `fa000000-0000-4000-8000-${notion.replace(/-/g, '').slice(-12)}`;

const DEFAULT_ROWS: Record<string, number> = { teamspace: 3, page: 12, database: 10, schemas: 2, row: 12, linked_view: 2, thread: 3, favorite: 1, trash: 2, share: 3 };

export function fakeErnation(o: FakeErnationOptions = {}) {
  const accounts = new Map((o.accounts ?? []).map((a) => [a.email.toLowerCase(), a.id]));
  /** Notion user → { ErNation user, status }. */
  const people = new Map<string, { user_id: string; status: 'active' | 'placeholder' }>();
  const items = new Map<string, { kind: string; hash: string }>();
  const nodes = new Map<string, Node>();
  const dbs = new Map<string, { schema: Schema; prefix: string | null }>();
  const teamspaces = new Set<string>();
  const links = new Map<string, Record<string, unknown>>();
  const threads = new Map<string, Record<string, unknown>>();
  const favorites = new Map<string, Record<string, unknown>>();
  const grants = new Map<string, unknown>();
  /** Stored files by `<page>:<source key>` (once per owner page, M4). */
  const files = new Map<string, { id: string; page: string; url: string; ref: string; size: number; name: string }>();
  const uploads: { url: string; name: string | null }[] = [];
  const settled = new Map<string, number>();
  /** Settle passes started per database. */
  const settlePasses = new Map<string, number>();
  const log: LogEntry[] = [];
  const requests: { method: string; path: string; status: number }[] = [];
  const batchSizes: number[] = [];
  const faults = new Map<string, Fault>();
  const deferredOnce = new Set(o.deferOnce ?? []);
  const deferAlways = new Set(o.deferAlways ?? []);
  const skipFavorites = new Set(o.skipFavorites ?? []);
  let batches = 0;
  /** Moves applied in the batch being answered (Task 3: one a batch). */
  let movesThisBatch = 0;
  let fileBusy = o.fileBusy ?? 0;
  let settleCalls = 0;
  /** The cursor each settle call carried (null for none). */
  const settleBodies: (string | null)[] = [];
  /** Unique numbers by database. */
  const numbers = new Map<string, string>();
  let roomCalls = 0;
  let killAfter: { path: string; n: number } | null = null;
  let seen = new Map<string, number>();

  const userKnown = (id: string) => [...people.values()].some((p) => p.user_id === id) || id === o.owner;
  const activeUser = (id: string) => id === o.owner || [...people.values()].some((p) => p.user_id === id && p.status === 'active');

  const pending = new Map((o.pending ?? []).map((a) => [a.email.toLowerCase(), a.id]));
  /** Requests to `/api/import/users` with `dry_run` (they write nothing, as Task 2's server). */
  const dryRuns: number[] = [];

  function users(body: unknown): Response {
    const list = (body as { users?: unknown }).users;
    const dry = (body as { dry_run?: unknown }).dry_run === true;
    if (!Array.isArray(list) || list.length > 100) return error(400, 'invalid_request');
    if (dry) dryRuns.push(list.length);
    const map: Record<string, { user_id: string | null; status: string }> = {};
    for (const u of list as Record<string, unknown>[]) {
      const notion = String(u.notion_id);
      const known = people.get(notion);
      if (known) {
        map[notion] = known;
        continue;
      }
      const email = typeof u.email === 'string' && !u.bot ? u.email.toLowerCase() : undefined;
      const byEmail = email ? accounts.get(email) : undefined;
      const over = typeof u.user_id === 'string' ? u.user_id : undefined;
      const id = over ?? byEmail;
      let out: { user_id: string | null; status: 'active' | 'placeholder' | 'pending' | 'unmatched' };
      if (id) out = { user_id: id, status: 'active' };
      else if (email && pending.has(email)) out = { user_id: pending.get(email)!, status: 'pending' };
      else if (u.bot === true || u.accept_placeholder === true || u.email === null) out = { user_id: dry ? null : placeholderId(notion), status: 'placeholder' };
      else out = { user_id: null, status: 'unmatched' };
      if (!dry && (out.status === 'active' || out.status === 'placeholder')) people.set(notion, out as { user_id: string; status: 'active' | 'placeholder' });
      map[notion] = out;
    }
    return json(200, { map });
  }

  function status(): Response {
    const run = o.run === undefined ? { id: 'fa000000-0000-4000-8000-00000000f001', state: 'open' as const } : o.run;
    return json(200, { run: run && { ...run, created_at: 1, closed_at: run.state === 'closed' ? 2 : null }, counts: {}, files_bytes: 0, locked_pages: 0, relations_dropped: null });
  }

  /** Any `ernfile:` placeholder left in a record: the server would store a dead address. */
  const hasPlaceholder = (line: string) => line.includes('ernfile:');

  type Outcome = { status: Status; code?: string };
  const refused = (code: string): Outcome => ({ status: 'refused', code });
  const DEFERRED: Outcome = { status: 'deferred' };

  function item(key: string, kind: string, hash: string): Outcome | 'new' | 'update' {
    const it = items.get(key);
    if (!it) return 'new';
    if (it.kind !== kind) return refused('invalid_import_record');
    if (it.hash === hash) return { status: 'unchanged' };
    return 'update';
  }

  function parentOf(p: { kind: string; id?: string; owner?: string }): Outcome | string {
    if (p.kind === 'teamspace') return teamspaces.has(p.id!) ? `t:${p.id}` : DEFERRED;
    if (p.kind === 'private') return userKnown(p.owner!) ? `p:${p.owner}` : refused('import_parent_forbidden');
    if (p.kind === 'database') return refused('invalid_import_record');
    const n = nodes.get(p.id!);
    if (!n) return DEFERRED;
    if (n.kind === 'database') return refused('invalid_import_record');
    return n.id;
  }

  /** Whether `id` is `ancestor` or under it. */
  const under = (id: string | null, ancestor: string): boolean => {
    for (let x = id, depth = 0; x && depth < 200; x = nodes.get(x)?.parent ?? null, depth++) if (x === ancestor) return true;
    return false;
  };
  /** A changed parent of an existing node: one move a batch, never under itself. */
  function move(n: Node, parent: string | null): Outcome | null {
    if (n.parent === parent) return null;
    if (parent !== null && under(parent, n.id)) return refused('import_move_cycle');
    if (movesThisBatch > 0) return DEFERRED;
    movesThisBatch++;
    return null;
  }

  function apply(key: string, r: ImportRecord | ThreadIn, now: number): Outcome | { batch: Response } {
    if (deferAlways.has(key)) return DEFERRED;
    if (deferredOnce.has(key)) {
      deferredOnce.delete(key);
      return DEFERRED;
    }
    const state = item(key, r.kind, r.hash);
    if (typeof state === 'object') return state;
    switch (r.kind) {
      case 'teamspace':
        teamspaces.add(r.id);
        break;
      case 'page':
      case 'database': {
        const parent = parentOf(r.parent);
        if (typeof parent === 'object') return parent;
        if (r.kind === 'page' && r.content && !bodyFits(r.content)) return refused('content_too_large');
        const before = nodes.get(r.id);
        if (before && state === 'new') return refused('import_target_exists');
        const parentId = r.parent.kind === 'page' ? r.parent.id : null;
        if (before) {
          const moved = move(before, parentId);
          if (moved) return moved;
        }
        if (before && r.kind === 'page' && JSON.stringify(before.record.content) !== JSON.stringify(r.content)) roomCalls++;
        nodes.set(r.id, { id: r.id, kind: r.kind, parent: parentId, trashedAt: before?.trashedAt ?? null, record: r as unknown as Record<string, unknown> });
        if (r.kind === 'database') dbs.set(r.id, { schema: dbs.get(r.id)?.schema ?? r.schema, prefix: r.uid_prefix });
        if (state === 'new' && r.acl !== 'inherit') grants.set(r.id, r.acl.grants);
        break;
      }
      case 'schemas': {
        for (const s of r.schemas) if (nodes.get(s.db)?.kind !== 'database') return nodes.has(s.db) ? refused('invalid_import_record') : DEFERRED;
        const raw = new Map(r.schemas.map((s) => [s.db, s.schema]));
        const valid = new Map<string, Schema>();
        for (const s of r.schemas) {
          const checked = validateSchema(s.schema, raw);
          if (!checked.ok) return refused('invalid_schema');
          const uid = checked.schema.properties.find((p) => p.type === 'unique_id');
          if ((uid?.type === 'unique_id' ? uid.config.prefix : null) !== dbs.get(s.db)!.prefix) return refused('invalid_schema');
          valid.set(s.db, checked.schema);
        }
        for (const [db, schema] of valid) dbs.get(db)!.schema = schema;
        break;
      }
      case 'row': {
        const db = dbs.get(r.db);
        if (!db || nodes.get(r.db)?.kind !== 'database') return DEFERRED;
        for (const [id, value] of Object.entries(r.props)) {
          const prop = db.schema.properties.find((p) => p.id === id);
          if (!prop || prop.type === 'title' || READ_ONLY_TYPES.has(prop.type)) return refused('invalid_import_record');
          const checked = normalizeValue(prop, value, { newId: () => '\u0000no-option', isUser: userKnown });
          // An option by a name its property lacks refuses the whole batch (Task 3, P8-R82).
          if (checked.ok && checked.newOptions) return { batch: error(400, 'invalid_import_record', { reason: 'option', record: key, property: prop.name }) };
          if (!checked.ok) return refused('invalid_import_record');
        }
        // Unique numbers only where the database has a unique id, never two rows with one number (F11).
        if (r.unique_num !== null) {
          if (!db.schema.properties.some((p) => p.type === 'unique_id')) return refused('invalid_import_record');
          const holder = numbers.get(`${r.db}:${r.unique_num}`);
          if (holder !== undefined && holder !== r.id) return refused('invalid_import_record');
        }
        if (r.content && !bodyFits(r.content)) return refused('content_too_large');
        const before = nodes.get(r.id);
        if (before && state === 'new') return refused('import_target_exists');
        if (before && before.kind !== 'row') return refused('invalid_import_record');
        if (before) {
          const moved = move(before, r.db);
          if (moved) return moved;
        }
        if (r.unique_num !== null) numbers.set(`${r.db}:${r.unique_num}`, r.id);
        if (before && JSON.stringify(before.record.content) !== JSON.stringify(r.content)) roomCalls++;
        nodes.set(r.id, { id: r.id, kind: 'row', parent: r.db, trashedAt: before?.trashedAt ?? null, record: r as unknown as Record<string, unknown> });
        break;
      }
      case 'linked_view':
        if (!nodes.has(r.host) || !dbs.has(r.database)) return DEFERRED;
        links.set(r.id, r as unknown as Record<string, unknown>);
        break;
      case 'thread': {
        const page = nodes.get(r.page);
        if (!page) return DEFERRED;
        if (!r.comments.every((c) => userKnown(c.author) && parseBlocks(c.body) !== null)) return refused('invalid_import_record');
        threads.set(r.id, r as unknown as Record<string, unknown>);
        roomCalls++;
        break;
      }
      case 'favorite':
        if (!activeUser(r.user)) return refused('invalid_import_record');
        if (!nodes.has(r.page)) return DEFERRED;
        if (skipFavorites.has(key)) return { status: 'skipped' };
        favorites.set(key, r as unknown as Record<string, unknown>);
        break;
      case 'share':
        if (!nodes.has(r.page)) return DEFERRED;
        grants.set(r.page, r.grants);
        break;
      case 'trash': {
        const n = nodes.get(r.id);
        if (!n) return DEFERRED;
        if (n.trashedAt === null) n.trashedAt = now;
        break;
      }
    }
    items.set(key, { kind: r.kind, hash: r.hash });
    return { status: 'applied' };
  }

  async function batch(req: Request): Promise<Response> {
    if (!(req.headers.get('content-type') ?? '').startsWith('application/x-ndjson')) return error(415, 'json_required');
    const text = await req.text();
    if (enc.encode(text).byteLength > IMPORT_MAX_BATCH_BYTES) return error(413, 'import_batch_too_large');
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    if (lines.length > IMPORT_MAX_RECORDS) return error(413, 'import_batch_too_large', { max: IMPORT_MAX_RECORDS });
    if (o.maxLines !== undefined && lines.length > o.maxLines) return error(413, 'import_batch_too_large', { max: o.maxLines });
    type Parsed = { key: string; record: ImportRecord | ThreadIn | null; reason?: string; bytes: number };
    const parsed: Parsed[] = lines.map((line, i) => {
      const bytes = enc.encode(line).byteLength + 1;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return { key: `line:${i + 1}`, record: null, reason: 'json', bytes };
      }
      const r = raw as Record<string, unknown>;
      if (hasPlaceholder(line)) return { key: String(r.id ?? `line:${i + 1}`), record: null, reason: 'ernfile', bytes };
      if (r.kind === 'thread') {
        const t = checkThread(r);
        return t ? { key: t.id, record: t, bytes } : { key: String(r.id), record: null, reason: 'thread', bytes };
      }
      const checked = validateImportRecord(raw, { bytes });
      return checked.ok ? { key: importRecordKey(checked.record), record: checked.record, bytes } : { key: String(r.id ?? `line:${i + 1}`), record: null, reason: checked.reason, bytes };
    });
    const statements = parsed.reduce((n, p) => n + (p.record ? (p.record.kind === 'thread' ? 2 : estimateStatements(p.record)) : 0), 0);
    if (statements > IMPORT_MAX_STATEMENTS) return error(413, 'import_batch_too_large', { max: IMPORT_MAX_STATEMENTS });
    batches++;
    batchSizes.push(lines.length);
    movesThisBatch = 0;
    // The real DO writes nothing of a batch it refuses whole: work on copies, keep them if it answers.
    const saved = { items: new Map(items), nodes: new Map([...nodes].map(([k, n]) => [k, { ...n }])), dbs: new Map([...dbs].map(([k, d]) => [k, { ...d }])), numbers: new Map(numbers) };
    const now = o.now?.() ?? Date.now();
    const results: { id: string; status: Status; code?: string }[] = [];
    let taken = 0;
    let takenBytes = 0;
    let rowsWritten = 0;
    for (const p of parsed) {
      if (!p.record) {
        results.push({ id: p.key, status: 'refused', code: p.reason === 'content_too_large' ? 'content_too_large' : 'invalid_import_record' });
        log.push({ batch: batches, key: p.key, kind: '?', status: 'refused', code: 'invalid_import_record' });
        continue;
      }
      if (taken > 0 && takenBytes >= TAKE_BYTES) {
        results.push({ id: p.key, status: 'deferred' });
        log.push({ batch: batches, key: p.key, kind: p.record.kind, status: 'deferred' });
        continue;
      }
      taken++;
      takenBytes += p.bytes;
      const out = apply(p.key, p.record, now);
      if ('batch' in out) {
        for (const [m, copy] of [[items, saved.items], [nodes, saved.nodes], [dbs, saved.dbs], [numbers, saved.numbers]] as [Map<string, unknown>, Map<string, unknown>][]) {
          m.clear();
          for (const [k, v] of copy) m.set(k, v);
        }
        log.push({ batch: batches, key: p.key, kind: p.record.kind, status: 'refused', code: 'batch_option' });
        return out.batch;
      }
      if (out.status === 'applied') rowsWritten += (o.rowsWritten ?? ((r) => DEFAULT_ROWS[r.kind] ?? 1))(p.record);
      results.push({ id: p.key, status: out.status, ...(out.code ? { code: out.code } : {}) });
      log.push({ batch: batches, key: p.key, kind: p.record.kind, status: out.status, ...(out.code ? { code: out.code } : {}) });
    }
    const count = (s: Status) => results.filter((r) => r.status === s).length;
    return json(200, {
      applied: count('applied'),
      unchanged: count('unchanged'),
      deferred: count('deferred'),
      skipped: count('skipped'),
      rows_written: rowsWritten,
      subrequests: 3,
      wall_ms: o.wallMs?.(batches) ?? 40,
      results,
    });
  }

  async function file(req: Request, url: URL): Promise<Response> {
    const page = url.searchParams.get('page') ?? '';
    const key = url.searchParams.get('source_key') ?? '';
    // The file's name travels in the body (a multipart field), never in the query string (M11).
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return error(400, 'invalid_request');
    }
    const name = form.get('name');
    const blob = form.get('file');
    uploads.push({ url: url.search, name: typeof name === 'string' ? name : null });
    if (!/^[0-9a-f]{64}$/.test(key) || typeof name !== 'string' || name === '' || !(blob instanceof Blob)) return error(400, 'invalid_request');
    const n = nodes.get(page);
    if (!n || n.trashedAt !== null) return error(404, 'page_not_found');
    // Once per owner page (M4): another page's copy is its own file.
    const have = files.get(`${page}:${key}`);
    if (have) return json(200, { file: { id: have.id, url: have.url, ref: have.ref }, created: false, rows_written: 0 });
    if (fileBusy > 0) {
      fileBusy--;
      return error(409, 'import_file_pending');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength > (o.maxFileBytes ?? 20 * 1024 * 1024)) return error(413, 'file_too_large');
    const id = `f1000000-0000-4000-8000-${String(files.size + 1).padStart(12, '0')}`;
    const stored = { id, page, url: `/api/files/${page}/${id}`, ref: `file:${page}/${id}`, size: bytes.byteLength, name };
    files.set(`${page}:${key}`, stored);
    return json(201, { file: { id, url: stored.url, ref: stored.ref }, created: true, rows_written: 4 });
  }

  function settle(db: string, body: { cursor?: string | null }): Response {
    if (nodes.get(db)?.kind !== 'database') return error(404, 'page_not_found');
    settleCalls++;
    settleBodies.push(body.cursor ?? null);
    if (settleCalls === o.settleRetryAt) return error(503, 'import_retry');
    const rows = [...nodes.values()].filter((n) => n.kind === 'row' && n.parent === db).map((n) => n.id).sort();
    const start = body.cursor ? rows.indexOf(body.cursor) + 1 : 0;
    const step = o.settlePerCall ?? 2;
    const slice = rows.slice(start, start + step);
    for (const r of slice) settled.set(r, (settled.get(r) ?? 0) + 1);
    const done = start + step >= rows.length;
    if (!body.cursor) settlePasses.set(db, (settlePasses.get(db) ?? 0) + 1);
    const pass = settlePasses.get(db) ?? 1;
    const written = o.settleWrites ? o.settleWrites(db, pass, slice.length) : pass === 1 ? slice.length : 0;
    return json(200, { done, cursor: done ? null : slice[slice.length - 1] ?? null, rows_written: written, steps_used: slice.length * 10, wall_ms: 20, problems: o.settleProblems ?? [] });
  }

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(String(input), init);
    const url = new URL(req.url);
    if (url.origin !== FAKE_ORIGIN) throw new Error('the fake only plays the local ErNation');
    const path = url.pathname;
    const fault = [...faults.entries()].find(([k]) => path.startsWith(k))?.[1];
    let res: Response;
    if (fault && fault.times > 0) {
      fault.times--;
      res = error(fault.status, fault.code);
    } else if (req.headers.get('authorization') !== `Bearer ${FAKE_IMPORT_KEY}`) {
      res = error(401, 'import_key_invalid');
    } else if (req.method === 'GET' && path === '/api/import/status') {
      res = status();
    } else if (req.method === 'POST' && path === '/api/import/users') {
      res = users(await req.json());
    } else if (req.method === 'POST' && path === '/api/import/batch') {
      res = await batch(req);
    } else if (req.method === 'POST' && path === '/api/import/file') {
      res = await file(req, url);
    } else if (req.method === 'POST' && path.startsWith('/api/import/settle/')) {
      res = settle(path.slice('/api/import/settle/'.length), (await req.json()) as { cursor?: string | null });
    } else {
      res = error(404, 'not_found');
    }
    requests.push({ method: req.method, path, status: res.status });
    seen.set(path, (seen.get(path) ?? 0) + 1);
    // A process killed after the server answered, before the loader read the answer.
    if (killAfter && path === killAfter.path && seen.get(path) === killAfter.n) {
      killAfter = null;
      throw Object.assign(new Error('killed'), { name: 'Killed' });
    }
    return res;
  }) as typeof globalThis.fetch;

  return {
    fetch,
    log,
    requests,
    batchSizes,
    people,
    items,
    nodes,
    dbs,
    links,
    threads,
    favorites,
    grants,
    files,
    uploads,
    settled,
    settleBodies,
    dryRuns,
    get roomCalls() {
      return roomCalls;
    },
    /** The next `times` requests whose path starts with `path` answer `status` with `code`. */
    fail(path: string, status: number, code: string, times = Number.POSITIVE_INFINITY) {
      faults.set(path, { status, code, times });
    },
    heal(path: string) {
      faults.delete(path);
    },
    /** The `n`th request to `path` (counted from now) is applied, then the process dies before reading the answer. */
    killAfter(path: string, n: number) {
      seen = new Map();
      killAfter = { path, n };
    },
    /** What the server holds, without times that depend on the clock: for comparing two runs. */
    snapshot() {
      const sortObj = <T>(m: Map<string, T>) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)));
      return {
        items: sortObj(items),
        nodes: sortObj(new Map([...nodes].map(([k, n]) => [k, { kind: n.kind, parent: n.parent, trashed: n.trashedAt !== null, record: n.record }]))),
        links: sortObj(links),
        threads: sortObj(threads),
        favorites: sortObj(favorites),
        grants: sortObj(grants),
        files: sortObj(files),
      };
    },
  };
}

export type FakeErnation = ReturnType<typeof fakeErnation>;

/** Task 4's thread record (not in shared yet), checked as the plan's interface describes it. */
type ThreadIn = {
  kind: 'thread';
  id: string;
  page: string;
  anchor: { kind: 'page' } | { kind: 'block'; block: string };
  resolved_at: number | null;
  comments: { id: string; author: string; body: unknown[]; created_at: number; edited_at: number | null }[];
  hash: string;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function checkThread(r: Record<string, unknown>): ThreadIn | null {
  const t = r as unknown as ThreadIn;
  if (typeof t.id !== 'string' || !UUID.test(t.id) || typeof t.page !== 'string' || !UUID.test(t.page)) return null;
  if (typeof t.hash !== 'string' || !/^[0-9a-f]{64}$/.test(t.hash) || !Array.isArray(t.comments) || t.comments.length === 0) return null;
  if (!t.comments.every((c) => typeof c.author === 'string' && Array.isArray(c.body) && Number.isSafeInteger(c.created_at))) return null;
  return t;
}
