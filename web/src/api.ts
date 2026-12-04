import { deriveClientKey, newSalt, type CalcFunction, type Capability, type SearchInput, type SearchResult, type ThreadMeta, type Computed, type FType, type FullView, type InlineContent, type RowLayout, type RowMove, type Schema, type ViewOp } from '@ernation/shared';
import { messages, serverError } from './i18n';
import type { HistoryRow } from './history/storage';

// The web app's only door to the Worker: /auth/* and /api/*. Every error the
// server sends is JSON {"error": "<Turkish>", "code": "<code>"}; users see the
// code's text in their language (src/i18n), or the server's text for a code
// this build does not know.

export type Role = 'owner' | 'membership_admin' | 'member' | 'guest';
export type Prefs = {
  theme?: 'light' | 'dark' | 'system'; week_start?: 'monday' | 'sunday'; time_zone?: string; lang?: 'tr' | 'en';
  /** Inbox kinds left out of the list and the count: comma-separated notification kinds (Plan 6 Task 7, F33). */
  inbox_hidden?: string;
};
/** The signed-in user; avatar, prefs and has_password come from GET /auth/me (sign-in answers leave them out). */
export type User = { id: string; email: string; name: string; role: Role; avatar?: string | null; prefs?: Prefs; has_password?: boolean; has_google?: boolean; status?: 'active' | 'pending' };
export type Level = 'none' | 'view' | 'comment' | 'edit_content' | 'edit' | 'full';

export type Teamspace = { id: string; name: string; icon: string | null; access: 'open' | 'closed' | 'private'; role: string | null };
export type TreePage = {
  id: string;
  parent_id: string | null;
  parent_kind: 'teamspace' | 'private' | 'page' | 'database' | null;
  kind: 'page' | 'database' | 'row';
  title: string;
  icon: string | null;
  position: string;
  space_kind: 'teamspace' | 'private';
  space_id: string | null;
  level: Level;
  /** Made by the open Notion import (Plan 8): read-only (`level` at most view) until the move ends. */
  imported?: boolean;
};
/** GET /api/tree, with the change log's epoch and seq it was read at (R15). */
export type Workspace = { name: string | null; icon: string | null; signup_open?: boolean; max_file_mb?: number; pending_signups?: number | null };
/** GET /api/signups rows: people waiting for approval. */
/** `claimed`: the request took over a person of the Notion import (a placeholder; rejecting turns it back). */
export type Signup = { id: string; email: string; name: string; via: 'password' | 'google'; created_at: number; claimed?: boolean };
export type Tree = {
  teamspaces: Teamspace[]; pages: TreePage[]; favorites: string[]; shared: string[]; epoch: string; seq: number; role?: Role; workspace?: Workspace;
};
export type PageFull = TreePage & { cover: string | null; locked: boolean };
export type PageFont = 'default' | 'serif' | 'mono';
/** GET /api/pages/:id: the page with its view options and the body's own edit time (content_edited_at, else the creation). */
export type PageDetail = PageFull & {
  font: PageFont;
  small_text: boolean;
  full_width: boolean;
  edited_at: number;
  edited_by: string | null;
  trashed_at: number | null;
  /** A database template's page (Plan 6 Task 8). */
  template?: boolean;
  /**
   * Backlinks (Plan 6 Task 6, F35): how the page shows them and, when shown, the visible count and
   * the newest BACKLINKS_FIRST in the GET answer. A PATCH answers `{ mode }` only; `stale`: the
   * count and list were not read (the mode changed from 'off' here), the list is loaded on show.
   */
  backlinks?: { mode: BacklinksMode; count?: number; first?: BacklinkPage[]; stale?: boolean };
  /** A page under a template (P6-R68): its body and comments need `edit` too. */
  under_template?: boolean;
  /** In the trash under a parent that is in the trash too, when the reader can see it (Plan 6 Task 13). */
  trashed_parent?: string;
  /** "Sayfa tartışmaları" (Plan 6 Task 5): the page threads under the title, or none (the panel still lists them). */
  comments_top?: CommentsTop;
  /** "Satır içi yorumlar": open text and block threads beside the text, or a count bubble per block. */
  comments_inline?: CommentsInline;
};
export type CommentsTop = 'show' | 'off';
export type CommentsInline = 'margin' | 'minimal';
export type BacklinksMode = 'expanded' | 'popover' | 'off';
/** A page that links to the open one (GET /api/pages/:id/backlinks). */
export type BacklinkPage = { id: string; title: string; icon: string | null; kind: 'page' | 'database' | 'row' };
export type PagePatch = {
  title?: string; icon?: string | null; cover?: string | null; locked?: boolean; font?: PageFont; small_text?: boolean; full_width?: boolean; backlinks?: BacklinksMode;
  comments_top?: CommentsTop; comments_inline?: CommentsInline;
  /** A database's description (P7-R78): rich text, null removes it. */
  description?: InlineContent[] | null;
};
export type TrashPage = Omit<TreePage, 'position' | 'level'> & { trashed_at: number };
/** `inbox`: the caller's Inbox sequence (users.inbox_seq), in every answer; a rise means "refetch the Inbox" (Plan 6 Task 7). */
export type Changes = { epoch: string; seq: number; more: boolean; inbox?: number; changes: { seq: number; page_id: string; kind: string }[] };
export type InboxKind = 'mention' | 'comment' | 'reply' | 'assigned' | 'share';
export type InboxView = 'inbox' | 'archive';
/** The page an Inbox item is about; `parent_id`/`parent_title` only when the reader can see the parent. */
export type InboxPageRef = { id: string; title: string; icon: string | null; kind: 'page' | 'database' | 'row'; parent_id: string | null; parent_title: string | null };
/**
 * One Inbox item on a page (GET /api/inbox, Plan 6 Task 7): a notification of the caller on a page
 * they can see now. `property_name` for an assignment; `resolved` and `can_reply` for comment kinds.
 */
export type PageInboxItem = {
  id: string;
  kind: InboxKind;
  page: InboxPageRef;
  thread_id: string | null;
  comment_id: string | null;
  block_id: string | null;
  property_id: string | null;
  property_name: string | null;
  /** `via`: the agent connection a comment came through (a token's label, an OAuth client), null from the browser. */
  actor: { id: string; name: string; avatar: string | null; via?: string | null };
  snippet: string;
  created_at: number;
  read: boolean;
  archived: boolean;
  resolved: boolean;
  can_reply: boolean;
};
/**
 * An owner's backup alert (Plan 9 Task 3, P9-R75): no page, no actor; `snippet` is `<code>:<n>`
 * (`backup_stale:<hours>`, `backup_failed:<code>`, `drill_due:<days>`). It opens Settings › Yedekler.
 */
export type SystemInboxItem = {
  id: string;
  kind: 'system';
  page: null;
  thread_id: null;
  comment_id: null;
  block_id: null;
  property_id: null;
  property_name: null;
  actor: null;
  snippet: string;
  created_at: number;
  read: boolean;
  archived: boolean;
  resolved: boolean;
  can_reply: boolean;
};
/** One Inbox item (GET /api/inbox): a page item, or an owner's page-less `system` item. */
export type InboxItem = PageInboxItem | SystemInboxItem;
export type InboxPage = { items: InboxItem[]; unread: number; next_cursor: string | null };
export type ParentRef = { kind: 'teamspace' | 'private' | 'page'; id: string };
/** undefined: at the end; null: first; an id: right after that sibling. */
export type After = string | null | undefined;

/** The Notion import run (Plan 8): opened once, closed for good at cutover. */
/** `closing`: a close started and did not finish; "Taşımayı bitir" again finishes it (P8-R73). */
/** `discarding`/`discarded`: the owner threw the open run away (Plan 8 Task 12); a discarded run never reopens, a new one may start. */
export type ImportRun = { id: string; state: 'open' | 'closing' | 'closed' | 'discarding' | 'discarded'; created_at: number; closed_at?: number | null };
/** GET /api/import/status: the run (null before one), its items by kind, its files' bytes and the pages it holds read-only. */
export type ImportStatus = {
  run: ImportRun | null;
  counts: { users: number; teamspaces: number; pages: number; databases: number; rows: number; threads: number; files: number };
  files_bytes: number;
  locked_pages: number;
  /** After close: the relation ids it dropped (their row never arrived), kept on the run; null before (Plan 8 Task 4). */
  relations_dropped: ImportDropped | null;
};
/** What a close dropped: the count, and the first 200 as `{ row, property, id }`. */
export type ImportDropped = { count: number; items: { row: string; property: string; id: string }[] };
/**
 * GET /api/backup/status (Plan 9 Task 3; the owner only): the newest nightly backup, the newest failed
 * one, the newest restore drill, and D1 Time Travel's window in days. `configured`: the backup tool
 * has reported at least once.
 */
export type BackupStatus = {
  configured: boolean;
  last_ok: { at: number; manifest: string | null; bytes: number | null; files: number | null } | null;
  last_failure: { at: number; code: string | null } | null;
  last_drill: { at: number; ok: boolean } | null;
  time_travel_days: number;
  /** A restore is open (`RESTORE_MODE`): the workspace is read-only until it closes. */
  restoring: boolean;
};
/** A new import key: shown once (the server keeps only its SHA-256). */
export type ImportKey = { key: string; key_expires_at: number };

/** GET /api/pages/:id/share; `teamspace` and `pending` only for callers with full access. */
export type ShareState = {
  custom: boolean;
  inherited_from: { kind: 'teamspace' | 'page' | 'private'; id: string; name: string | null } | null;
  grants: { principal: string; level: Level; name: string | null }[];
  teamspace?: { id: string; name: string; access: 'open' | 'closed' | 'private' } | null;
  /** `u:<id>` of a private page's owner (always full; their row is read-only), null on teamspace pages. */
  owner?: string | null;
  pending?: { id: string; email: string; level: Level }[];
  /**
   * A row page whose database has people properties that grant row access, in schema order: the
   * property names and levels, never the people in them. A reader who sees the row only through a
   * grant gets `inherited_from: null` and no `grants` of the database.
   */
  row_access?: { property: string; level: Level }[];
};
export type Person = { id: string; name: string; email: string; role: Role; avatar?: string | null };
/**
 * A comment thread as the thread routes answer it: BlockNote's ThreadData with ISO times
 * (comments/thread-store.ts turns them into Dates).
 */
export type ThreadWire = {
  id: string;
  comments: { id: string; [key: string]: unknown }[];
  [key: string]: unknown;
};
/** GET /api/users/manage rows (owner and membership admins). */
export type ManagedPerson = Person & { disabled: boolean; pages: { id: string; title: string; icon: string | null; level: Level }[] };
/** GET /api/users/manage `placeholders` (owner only): people of the Notion import without an account, with the email each waits for. */
export type ImportedPerson = { id: string; name: string; claim_email?: string | null; role: Role };
/** GET /api/invites rows. */
export type PendingInvite = {
  id: string; email: string; role: Role; page_id: string | null; page_title: string | null; level: Level | null; created_by: string | null; expires_at: number;
};
export type AccessToken = { id: string; label: string; created_at: number; last_used_at: number | null; capabilities: Capability[] };
/** An app connected through OAuth (the AI connector, Task 17): its self-chosen name and use. */
export type ConnectedApp = { id: string; name: string; created_at: number; last_used_at: number | null };
export type UserPatch = Partial<{ role: Role; disabled: boolean; name: string; avatar: string | null; prefs: { [K in keyof Prefs]: Prefs[K] | null } }>;
export type TeamspaceAccess = 'open' | 'closed' | 'private';
/** GET /api/teamspaces rows. */
export type TeamspaceInfo = {
  id: string; name: string; icon: string | null; description: string | null; access: TeamspaceAccess;
  is_default: number; created_at: number; archived_at: number | null; role: 'owner' | 'member' | null;
};
/** GET /api/teamspaces/:id, the settings screen. */
export type TeamspaceDetail = {
  teamspace: TeamspaceInfo & { can_manage: boolean };
  members: { id: string; name: string; email: string; role: 'owner' | 'member' }[];
  levels: { owners: Level; members: Level; everyone: Level };
};
export type TeamspacePatch = Partial<{ name: string; icon: string | null; description: string | null; access: TeamspaceAccess; levels: Partial<TeamspaceDetail['levels']> }>;

/** A database view (Plan 4 Task 5); Plan 4's table reads only `id` and `name` ('' is the default view). */
export type DbView = { id: string; name: string; type: string };
/**
 * A view as the server stores it (Plan 5): a FullView once a view write normalized it; a view
 * written by Plan 4 keeps Plan 4's fields only (the server does not upgrade stored sets), so every
 * reader runs it through `normalizeView` (db-store.ts) before using any other field.
 */
export type StoredView = DbView & Partial<FullView>;
/** The `database` object of GET /api/databases/:id. */
/**
 * `version` moves with every row write; `schema_version` only when the schema changes (the base of a
 * schema edit, P4-R82); `views_version` with every view write (Plan 5, F7). `inline`, `layout` and
 * `views_version` are Plan 5's: the server always sends them; they are optional only for Plan 4's
 * test fixtures.
 */
export type DatabaseInfo = {
  id: string; title: string; icon: string | null; level: Level; locked: boolean; schema: Schema; views: StoredView[]; version: number; schema_version: number;
  inline?: boolean; layout?: unknown; views_version?: number;
  /** Its description under the title (P7-R78), null for none; a page mention the reader cannot see has no id or label. */
  description?: InlineContent[] | null;
  /** In the trash (a trashed database stays readable). */
  trashed?: boolean;
  /** Made by the open Notion import (Plan 8): read-only until the move ends. */
  imported?: boolean;
  /** With `api.database(id, { host })`: whether the database is that page's child (a database block's host, Plan 5 Task 10). */
  in_page?: boolean;
  /**
   * Result types of this database's formulas as the server types them with its relation targets'
   * schemas (only when it has a formula and a relation; Plan 5 Task 13): the browser alone knows
   * only this schema (db-store `formulaTypesOf`).
   */
  formula_types?: Record<string, FType>;
};
/** A linked view block's own view set (GET /api/linked-views/:id). */
export type LinkedViews = { id: string; host: string; block: string; database: string; views: StoredView[] };
/**
 * A row as the API shows it (`format: 'ids'`): stored values and Computed results by property id
 * (title, unique ID, times and authors are the row's own fields). A relation list may end with
 * `{ hidden: n }`: n related rows the reader cannot see.
 */
export type DbRow = {
  id: string;
  title: string;
  icon: string | null;
  level: Level;
  position: string;
  parent_item: string | null;
  unique_id: string | null;
  created_at: number;
  created_by: string;
  edited_at: number;
  edited_by: string;
  props_edited_at: number | null;
  /** The row page's cover (F12: board and gallery card previews); absent from old fixtures. */
  cover?: string | null;
  /** The row page is locked: its values are not written here. */
  locked: boolean;
  values: Record<string, unknown>;
};
/** GET /api/pages/:id/history/:vid of a database. */
export type DbVersion = { schema: Schema; views: DbView[]; rows: { id: string; title: string }[]; row_count: number };
/**
 * A group of a query's answer: its rows' calculations and, with `per_group`, where its next rows
 * start (Plan 5 Task 2); with `cells`, its rows split by sub-group (a stacked chart, Task 7).
 */
export type QueryGroup = {
  key: string;
  value?: unknown;
  count: number;
  calculations?: Record<string, Computed>;
  next_cursor?: string | null;
  cells?: { key: string; count: number; calculations?: Record<string, Computed> }[];
};
/**
 * POST /api/databases/:id/query. `titles`: the titles of the related pages the rows and the page
 * group keys name, all of which the reader can see (also rows of a database they cannot open, P4-R76). `calculations`: over
 * every row the filter and search keep, not only the page; `people`: names of the people the answer
 * names that the reader cannot list (never their emails, F29).
 */
export type QueryResult = {
  version: number;
  total: number;
  rows: (DbRow & { group?: string; sub_group?: string; context?: true })[];
  next_cursor: string | null;
  titles?: Record<string, string>;
  calculations?: Record<string, Computed>;
  people?: Record<string, string>;
  groups?: QueryGroup[];
  sub_groups?: QueryGroup[];
  groups_truncated?: true;
  /** With `groups_truncated`: the number of groups before the cut. */
  groups_total?: number;
  sub_groups_truncated?: true;
  sub_groups_total?: number;
  /** With a group cap's cut: the entries listed (the pages page over these; `total` counts every match). */
  entries_listed?: number;
};
export type QueryBody = {
  view_id?: string | null;
  /** A linked view block showing this database: `view_id` then names a view of its set. */
  link?: string;
  cursor?: string | null;
  page_size?: number;
  /** Up to 500 ids, answered in one call. */
  ids?: string[];
  filter?: unknown;
  /** A personal draft's sorts in place of the view's (the server's QUERY_PARTS). */
  sorts?: unknown;
  properties?: string[];
  tz?: string;
  locale?: 'tr' | 'en';
  week_start?: 'monday' | 'sunday';
  /** In-view search, at most 200 characters (trimmed). */
  search?: string;
  /** Property id ('title' too) → function; the view's when left out. */
  calculations?: Record<string, CalcFunction>;
  /**
   * At most this many rows of each group (1..100), in group order, each group with its next_cursor;
   * the server answers at most 200 groups (`groups_truncated`) and 500 rows, fewer a group when needed.
   */
  per_group?: number;
  /** One group's rows (with `cursor`: its next ones). */
  group?: string;
  /** Charts: at most 200 groups and 50 sub-groups. */
  max_groups?: number;
  max_sub_groups?: number;
  /** With a sub-group: each group's `cells` (a stacked chart). */
  cells?: boolean;
  /** The view's grouping replaced (null: none; a calendar reads its rows ungrouped). */
  group_by?: unknown;
  sub_group_by?: unknown;
  /** A calendar's window (Plan 5 Task 13): the rows whose date overlaps `from`…`to` (ISO days, ≤ 62), up to 500 in one call. */
  range?: { property: string; from: string; to: string };
  /** Only the rows whose calendar date property (the view's) is empty: "Tarihsiz". */
  no_date?: true;
};
/**
 * GET /api/pages/:id/properties: the row and its database (`title` null for a reader who sees only
 * the row); `layout`: the database's row page layout (Plan 5 Task 9; normalize with `normalizeLayout`).
 */
export type RowProperties = {
  database: { id: string; title: string | null; schema: Schema; layout?: unknown };
  row: DbRow;
  titles?: Record<string, string>;
  /** Relation property → its database, for relations whose database the schema leaves unnamed but which hold rows the reader sees (F19). */
  relation_targets?: Record<string, string>;
  /** Names of the people the row names whom the reader may not list (as a query's `people`). */
  people?: Record<string, string>;
};
/** POST /api/databases/:id/rows/read: the rows of those ids the reader can see (F19). */
export type RowsRead = { database: { id: string; title: string | null; schema: Schema; layout?: unknown }; rows: DbRow[]; titles?: Record<string, string> };
export type NewRow = { title?: string; values?: Record<string, unknown>; after?: string | null };
/** A database template as its menu lists it (Plan 6 Task 8). */
export type TemplateInfo = { id: string; title: string; icon: string | null; position: string };
/** A row made from a template: the template (absent: the view's default, else the database's; 'none': an empty row), the view, values over the template's, the slot and the user's zone. */
export type TemplateUse = { template?: string | null; view?: string | null; values?: Record<string, unknown>; after?: string | null; tz: string };

/** GET /api/link-preview: `url` is the address asked for; image and icon are absolute http(s) addresses or null. */
/** POST /api/export/plan rows (Plan 6 Task 9). */
export type ExportPlanPage = { id: string; parent_id: string | null; kind: 'page' | 'database' | 'row'; title: string; icon: string | null };
/**
 * POST /api/export/workspace/plan (Plan 9 Task 7, the owner only): one call's pages in id order
 * (≤ 2,000 and ≤ about 1.5 MB), the spaces with the first call. A parent or space the owner may not know is null;
 * `bytes`: the body as Markdown plus the page's files, what a ZIP part is packed by.
 */
export type WorkspacePlanPage = {
  id: string;
  parent_id: string | null;
  kind: 'page' | 'database' | 'row';
  title: string;
  icon: string | null;
  space_id: string | null;
  bytes: number;
  /** The files' part of `bytes` and their number (packing without files and by ZIP entries). */
  file_bytes: number;
  files: number;
  /** A row: whether its body holds something (Plan 6's `has_body`); null for other kinds. */
  has_body: boolean | null;
};
export type WorkspacePlanSpace = { id: string; kind: 'teamspace' | 'private'; name: string; archived: boolean };
export type WorkspacePlan = { spaces?: WorkspacePlanSpace[]; pages: WorkspacePlanPage[]; next: string | null };
/** POST /api/databases/:id/export: CSV lines without the header, the header on the first call only. */
export type ExportCsvAnswer = {
  header: string[] | null;
  csv: string;
  /** `has_body`: the row's body holds something; `has_pages`: a page the reader can see is under it. */
  rows: { id: string; title: string; has_body: boolean; has_pages: boolean }[];
  next_cursor: string | null;
  /** Rows changed since the cursor: the answer starts the database again (header included). */
  restarted?: true;
};
export type LinkPreview = { url: string; title: string | null; description: string | null; image: string | null; icon: string | null };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's error code (shared/src/errors.ts); null for network and non-JSON failures. */
    readonly code: string | null = null,
    /** The numbers or names the code's text is filled with. */
    readonly params: Record<string, unknown> | null = null,
    /** The server's own (Turkish) text, shown for a code this build does not know. */
    readonly serverText: string | null = null,
    /** The whole error body (a conflict's `current_properties`, for one). */
    readonly body: Record<string, unknown> | null = null,
    /** Seconds the server asks to wait (Retry-After of a 429), when it said. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

/** Called on every 401 from /api (the session ended): the app shows the sign-in page. */
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};
/** A 401 from a request made outside `request` (a file upload): the app shows the sign-in page. */
export const setUnauthorized = () => onUnauthorized();

export type WorkspaceUsage = { d1: { bytes: number; limit: number; warn_at: number }; files: { bytes: number; limit: number } };

/** A Retry-After header in seconds (its date form as the seconds until then); null when absent. */
export function retryAfterOf(v: string | null): number | null {
  if (!v) return null;
  const n = /^\d+$/.test(v.trim()) ? Number(v) : (Date.parse(v) - Date.now()) / 1000;
  return Number.isFinite(n) ? Math.max(0, Math.ceil(n)) : null;
}

/**
 * A create the user waits on (a page, a row: its button is busy and the keys typed meanwhile wait for
 * its title, Plan 6 Task 13) gives up after this long, so a request that never answers never holds
 * them: the button frees and the error says so. The server may still make it after the client gave
 * up (the Worker does not see the abort), so the error says it may exist (`timedOut`), and the caller
 * reads the tree or rows again rather than let a retry make a second one. The Worker takes no
 * client-made ids for pages or rows (the Workspace DO makes a row's), so a retry cannot be made
 * idempotent here without a new server path; P6-R71 N2 takes this fallback.
 */
export const CREATE_TIMEOUT_MS = 20_000;
/** ApiError code of a request that gave up waiting (CREATE_TIMEOUT_MS), before or while its answer was read. */
export const TIMED_OUT = 'timed_out';

/**
 * `signal`: the caller stops it on purpose ("İptal", Plan 6 Tasks 2 and 9): the abort goes up as it
 * is. `timeoutMs`: it gives up by itself (TIMED_OUT, with `timedOut` as its message).
 */
async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  opts: { timeoutMs?: number; timedOut?: string } = {},
): Promise<T> {
  const timer = opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
  const both = timer && signal ? AbortSignal.any([signal, timer]) : (timer ?? signal);
  const gaveUp = () => new ApiError(0, opts.timedOut ?? messages().timedOut, TIMED_OUT);
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(both ? { signal: both } : {}),
    });
  } catch (e) {
    // Stopped on purpose ("İptal"): the abort goes up as it is.
    if (signal?.aborted) throw e;
    if (timer?.aborted) throw gaveUp();
    throw new ApiError(0, messages().offline);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch (e) {
    if (signal?.aborted) throw e;
    // Given up while the answer was being read: a timeout, never an empty success.
    if (timer?.aborted) throw gaveUp();
    // an empty or non-JSON body: only the status speaks
  }
  if (!res.ok) {
    if (res.status === 401 && path.startsWith('/api/')) onUnauthorized();
    const body = (data && typeof data === 'object' ? data : {}) as { error?: unknown; code?: unknown; params?: unknown };
    throw new ApiError(
      res.status,
      serverError(data) ?? messages().unexpected,
      typeof body.code === 'string' ? body.code : null,
      body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>) : null,
      typeof body.error === 'string' ? body.error : null,
      data && typeof data === 'object' ? (data as Record<string, unknown>) : null,
      retryAfterOf(res.headers.get('retry-after')),
    );
  }
  return data as T;
}

export const api = {
  me: () => request<{ user: User }>('GET', '/auth/me').then((r) => r.user),
  salt: (email: string) => request<{ salt: string }>('GET', `/auth/salt?email=${encodeURIComponent(email)}`).then((r) => r.salt),
  login: (email: string, key: string) => request<{ user: User }>('POST', '/auth/login', { email, key }).then((r) => r.user),
  join: (token: string, name: string, key: string, salt: string) =>
    request<{ user: User }>('POST', '/auth/join', { token, name, key, salt }).then((r) => r.user),
  /** Self sign-up with a password: a pending account and its session cookie (an invited address answers 409 invite_use_link). */
  signup: async (email: string, name: string, password: string) => {
    const salt = newSalt();
    const key = await deriveClientKey(password, salt);
    return request<{ status: 'active' | 'pending' }>('POST', '/auth/signup', { email, name, key, salt }).then((r) => r.status);
  },
  signups: () => request<{ signups: Signup[] }>('GET', '/api/signups').then((r) => r.signups),
  approveSignup: (id: string, role: Role) => request<{ user: { id: string; role: Role } }>('POST', `/api/signups/${id}/approve`, { role }),
  rejectSignup: (id: string) => request<{ ok: true }>('POST', `/api/signups/${id}/reject`, {}),
  logout: () => request<{ ok: true }>('POST', '/auth/logout', {}),
  googleStart: (next: string) => `/auth/google/start?next=${encodeURIComponent(next)}`,

  tree: () => request<Tree>('GET', '/api/tree'),
  /** A copy of another page's file under `page` (a block, icon or cover carried there): the copy's address. */
  copyFile: (url: string, page: string) => request<{ file: { url: string } }>('POST', '/api/files/copy', { url, page }).then((r) => r.file.url),
  /** A web page's title, description, image and icon (Plan 3 Task 8); 422 link_preview_failed when it cannot be read. */
  linkPreview: (url: string) => request<LinkPreview>('GET', `/api/link-preview?url=${encodeURIComponent(url)}`),
  changes: (since: number) => request<Changes>('GET', `/api/changes?since=${since}`),
  createPage: (parent: ParentRef, opts: { title?: string; icon?: string; after?: After; subpage_block?: boolean } = {}) =>
    request<{ page: PageFull }>('POST', '/api/pages', { parent, ...opts }, undefined, { timeoutMs: CREATE_TIMEOUT_MS, timedOut: messages().pageMayExist }).then((r) => r.page),
  getPage: (id: string) => request<{ page: PageDetail }>('GET', `/api/pages/${id}`).then((r) => r.page),
  /** PUT /api/pages/:id/content: replace or append the body (blocks in BlockNote JSON, or ErNation markdown). */
  putContent: (id: string, body: { mode: 'replace' | 'append'; blocks?: unknown[]; markdown?: string }) =>
    request<{ edited_at: number }>('PUT', `/api/pages/${id}/content`, body),
  patchPage: (id: string, fields: PagePatch) => request<{ page: PageDetail }>('PATCH', `/api/pages/${id}`, fields).then((r) => r.page),
  /** The pages linking to this one that the reader can see, newest first, at most 200 (Plan 6 Task 6). */
  backlinks: (id: string) => request<{ pages: BacklinkPage[] }>('GET', `/api/pages/${id}/backlinks`).then((r) => r.pages),
  movePage: (id: string, parent: ParentRef, after?: After) =>
    request<{ page: PageFull }>('POST', `/api/pages/${id}/move`, after === undefined ? { parent } : { parent, after }).then((r) => r.page),
  /** A copy of the page right after it (body, sub-pages, child databases, files); `subpage_block: false` when the caller writes the parent's block itself. */
  /** `rewrite_incomplete`: some copied bodies still point at the original's sub-pages and files (P4-R83 m4). */
  duplicatePage: (id: string, opts: { subpage_block?: boolean } = {}) =>
    request<{ page: PageFull; rewrite_incomplete?: true }>('POST', `/api/pages/${id}/duplicate`, opts).then(
      (r): PageFull & { rewrite_incomplete?: true } => (r.rewrite_incomplete ? { ...r.page, rewrite_incomplete: true } : r.page),
    ),
  trashPage: (id: string) => request<unknown>('DELETE', `/api/pages/${id}`),
  /** `subpageBlock: false`: the caller put the page's subpage block back itself (the editor's ⌘Z); the server then adds none. */
  restorePage: (id: string, opts: { subpageBlock?: boolean } = {}) =>
    request<unknown>('POST', `/api/pages/${id}/restore`, opts.subpageBlock === false ? { subpage_block: false } : {}),
  trash: () => request<{ pages: TrashPage[] }>('GET', '/api/trash').then((r) => r.pages),
  /** "Kalıcı olarak sil": a trashed page and its subtree, for good (404 page_not_found, 409 not_in_trash, 413 purge_too_large). */
  purgePage: (id: string) => request<{ ok: true; pages: number }>('DELETE', `/api/trash/${id}`),
  favorite: (id: string, after?: After) => request<{ ok: true }>('PUT', `/api/favorites/${id}`, after === undefined ? {} : { after }),
  unfavorite: (id: string) => request<{ ok: true }>('DELETE', `/api/favorites/${id}`),

  share: (id: string) => request<ShareState>('GET', `/api/pages/${id}/share`),
  /** principal: u:<id>, w, tm:/to:<teamspace> or an email; an unknown email answers with a guest invite url. */
  putShare: (id: string, principal: string, level: Level) => request<{ ok: true } | { url: string }>('PUT', `/api/pages/${id}/share`, { principal, level }),
  deleteShare: (id: string, principal: string) => request<{ ok: true }>('DELETE', `/api/pages/${id}/share/${encodeURIComponent(principal)}`),
  resetShare: (id: string) => request<{ ok: true }>('POST', `/api/pages/${id}/share/reset`, {}),
  users: () => request<{ users: Person[] }>('GET', '/api/users').then((r) => r.users),
  /** POST /api/search (Plan 6 Task 1): pages, databases and rows the caller can see whose title, body or values match. */
  search: (input: SearchInput, signal?: AbortSignal) => request<SearchResult>('POST', '/api/search', input, signal),
  managedUsers: () => request<{ users: ManagedPerson[]; placeholders?: ImportedPerson[] }>('GET', '/api/users/manage'),
  patchUser: (id: string, fields: UserPatch) => request<{ user: Person & { disabled: boolean } }>('PATCH', `/api/users/${id}`, fields).then((r) => r.user),
  invites: () => request<{ invites: PendingInvite[] }>('GET', '/api/invites').then((r) => r.invites),
  invite: (email: string, role: Role) => request<{ url: string }>('POST', '/auth/invite', { email, role }).then((r) => r.url),
  resetLink: (email: string) => request<{ url: string }>('POST', '/auth/reset', { email }).then((r) => r.url),
  revokeInvite: (id: string) => request<{ ok: true }>('DELETE', `/api/invites/${id}`),
  logoutAll: () => request<{ ok: true }>('POST', '/auth/logout-all', {}),
  removePassword: (currentKey: string) => request<{ ok: true }>('POST', '/auth/password/remove', { current_key: currentKey }),
  /** The owner's storage view (Ayarlar › Çalışma alanı): D1 size against its limit, file bytes against theirs. */
  workspaceUsage: () => request<WorkspaceUsage>('GET', '/api/workspace/usage'),
  patchWorkspace: (fields: Partial<Pick<Workspace, 'name' | 'icon' | 'signup_open' | 'max_file_mb'>>) => request<{ workspace: Workspace }>('PATCH', '/api/workspace', fields).then((r) => r.workspace),
  changePassword: (body: { current_key?: string; key: string; salt: string }) => request<{ ok: true }>('POST', '/auth/password', body),
  importStatus: () => request<ImportStatus>('GET', '/api/import/status'),
  backupStatus: () => request<BackupStatus>('GET', '/api/backup/status'),
  openImport: () => request<ImportKey & { run: ImportRun }>('POST', '/api/import/runs', {}),
  newImportKey: (run: string) => request<ImportKey>('POST', `/api/import/runs/${run}/keys`, {}),
  closeImport: (run: string) => request<{ run: ImportRun }>('POST', `/api/import/runs/${run}/close`, {}),
  /** One step of throwing the open run away; call again until `done` (Plan 8 Task 12). */
  /**
   * One step of the discard (Plan 8 Task 12); call again until `done`. `paused`: the day's D1 budget
   * for it is spent; the next call after `resume_at` (00:00 UTC) goes on where it stopped (P8-R105).
   * `rooms_more`: more rooms are left than `rooms_left` counts.
   */
  discardImport: (run: string) =>
    request<{ done: boolean; paused?: boolean; resume_at?: number; pages_left: number; rooms_left: number; rooms_more?: boolean; deleted: number; drained: number }>('POST', `/api/import/runs/${run}/discard`, {}),
  /** One step of the room reset after a D1 restore (maintenance on); call again until `done`. The server keeps its place (P8-R101). */
  resetRooms: () => request<{ done: boolean; cursor: string | null; reset: number }>('POST', '/api/workspace/rooms/reset', {}),
  maintenance: () => request<{ on: boolean }>('GET', '/api/workspace/maintenance'),
  setMaintenance: (on: boolean) => request<{ on: boolean }>('POST', '/api/workspace/maintenance', { on }),
  /** One step of the chunk reconcile after a D1 restore (maintenance on); call again until `done`. */
  reconcileFiles: () => request<{ done: boolean; scanned: number; deleted: number }>('POST', '/api/workspace/files/reconcile', {}),
  tokens: () => request<AccessToken[]>('GET', '/api/tokens'),
  createToken: (label: string, capabilities: Capability[]) => request<{ token: string; id: string }>('POST', '/api/tokens', { label, capabilities }),
  revokeToken: (id: string) => request<{ ok: true }>('DELETE', `/api/tokens/${id}`),
  connections: () => request<ConnectedApp[]>('GET', '/api/connections'),
  revokeConnection: (id: string) => request<{ ok: true }>('DELETE', `/api/connections/${encodeURIComponent(id)}`),

  teamspaces: () => request<{ teamspaces: TeamspaceInfo[] }>('GET', '/api/teamspaces').then((r) => r.teamspaces),
  teamspace: (id: string) => request<TeamspaceDetail>('GET', `/api/teamspaces/${id}`),
  createTeamspace: (name: string, access: TeamspaceAccess) =>
    request<{ teamspace: TeamspaceInfo }>('POST', '/api/teamspaces', { name, access }).then((r) => r.teamspace),
  patchTeamspace: (id: string, fields: TeamspacePatch) => request<{ ok: true }>('PATCH', `/api/teamspaces/${id}`, fields),
  joinTeamspace: (id: string) => request<{ ok: true }>('POST', `/api/teamspaces/${id}/join`, {}),
  putMember: (id: string, userId: string, role: 'owner' | 'member') => request<{ ok: true }>('POST', `/api/teamspaces/${id}/members`, { user_id: userId, role }),
  removeMember: (id: string, userId: string) => request<{ ok: true }>('DELETE', `/api/teamspaces/${id}/members/${userId}`),
  archiveTeamspace: (id: string, archived: boolean) => request<{ ok: true }>('POST', `/api/teamspaces/${id}/${archived ? 'archive' : 'restore'}`, {}),

  // Databases (Plan 4 Tasks 5–7).
  /** A full-page database under `parent`; `subpage_block: false` when the caller writes the parent's block itself. */
  createDatabase: (
    parent: ParentRef,
    opts: { title?: string; title_name?: string; after?: After; subpage_block?: boolean; inline?: boolean; properties?: { name: string; type: string }[] } = {},
  ) => request<{ page: PageFull; database: { schema: Schema } }>('POST', '/api/databases', { parent, ...opts }).then((r) => ({ ...r.page, schema: r.database.schema })),
  /** A database's schema and views; `host`: a page whose database block reads it (`in_page` says whether it is that page's child). */
  database: (id: string, opts: { host?: string } = {}) =>
    request<{ database: DatabaseInfo }>('GET', `/api/databases/${id}${opts.host ? `?host=${encodeURIComponent(opts.host)}` : ''}`).then((r) => r.database),
  /** An inline database becomes a full page or back (POST /api/databases/:id/placement; Plan 5 Task 10). */
  placeDatabase: (id: string, inline: boolean) => request<{ inline: boolean }>('POST', `/api/databases/${id}/placement`, { inline }),
  /** Up to 200 rows at the end of a database (a table turned into one; 413 import_too_large, 429 import_limited). */
  importRows: (id: string, rows: { title: string; values?: Record<string, unknown> }[]) =>
    request<{ created: number }>('POST', `/api/databases/${id}/rows/import`, { rows }),
  /** A CSV's rows as text cells (Plan 6 Task 10): `columns[i]` is the property cell i fills ('title', or null to skip); the server converts each cell. */
  importCells: (id: string, columns: (string | null)[], cells: string[][]) =>
    request<{ created: number; problems: ImportProblem[] }>('POST', `/api/databases/${id}/rows/import`, { columns, cells }),
  queryDatabase: (id: string, body: QueryBody) => request<QueryResult>('POST', `/api/databases/${id}/query`, body),
  createRows: (id: string, rows: NewRow[]) =>
    request<{ rows: DbRow[] }>('POST', `/api/databases/${id}/rows`, { rows }, undefined, rows.length === 1 ? { timeoutMs: CREATE_TIMEOUT_MS, timedOut: messages().rowMayExist } : {}).then((r) => r.rows),
  // Database templates (Plan 6 Task 8): writes need the web session.
  /** The database's templates in order and its default (`view` on the database). */
  templates: (id: string) => request<{ templates: TemplateInfo[]; default_template: string | null }>('GET', `/api/databases/${id}/templates`),
  /** A new template (`edit`): empty, or with `from` a copy of that template (400 template_limit). */
  createTemplate: (id: string, body: { title?: string; from?: string } = {}) =>
    request<{ template: TemplateInfo }>('POST', `/api/databases/${id}/templates`, body).then((r) => r.template),
  /** The default template of the database, or with `view` of that view (its answer is the view set then). */
  setDefaultTemplate: (id: string, template: string | null, view?: string) =>
    request<{ default_template?: string | null; views?: StoredView[]; views_version?: number }>('PUT', `/api/databases/${id}/default-template`, view ? { template, view } : { template }),
  /** One row made from a template ("Yeni" and every "+"). */
  rowsFromTemplate: (id: string, body: TemplateUse) =>
    request<{ rows: DbRow[] }>('POST', `/api/databases/${id}/rows/from-template`, body, undefined, { timeoutMs: CREATE_TIMEOUT_MS, timedOut: messages().rowMayExist }).then((r) => r.rows),
  /** A template applied to an empty row page (409 row_not_empty). */
  applyTemplate: (rowId: string, template: string, tz: string) => request<{ row: DbRow }>('POST', `/api/pages/${rowId}/apply-template`, { template, tz }).then((r) => r.row),
  /** A form view's answers as a new row (Plan 5 Task 8): only its id comes back. */
  submitForm: (id: string, viewId: string, answers: Record<string, unknown>) =>
    request<{ row: { id: string } }>('POST', `/api/databases/${id}/forms/${encodeURIComponent(viewId)}/responses`, { answers }).then((r) => r.row),
  /**
   * Schema ops (PATCH /api/databases/:id/schema), `edit` on the database: the new schema and views.
   * `ifVersion`: the databases.schema_version the ops were built on; another answers 409
   * schema_conflict with `current_schema` and `schema_version` in the error body (P4-R81, P4-R82).
   */
  /**
   * A database's description (PATCH /api/databases/:id/description, P7-R78/R92): rich text whose
   * id-less page mentions are the placeholders GET gave; `ifSchemaVersion` the version this tab read
   * (a newer one → 409 schema_conflict). Answers the description as the caller reads it now.
   */
  describeDatabase: (id: string, description: InlineContent[] | null, ifSchemaVersion?: number) =>
    request<{ description: InlineContent[] | null; schema_version: number }>(
      'PATCH',
      `/api/databases/${id}/description`,
      ifSchemaVersion === undefined ? { description } : { description, if_schema_version: ifSchemaVersion },
    ),
  patchSchema: (id: string, ops: unknown[], ifVersion?: number) =>
    request<{ schema: Schema; views: DbView[]; version: number; schema_version: number }>('PATCH', `/api/databases/${id}/schema`, ifVersion === undefined ? { ops } : { ops, if_schema_version: ifVersion }),
  /** A database's versions (GET /api/pages/:id/history, `edit`), newest first; `before`: the `next` of the page before. */
  dbHistory: (id: string, before?: number | null) =>
    request<{ versions: HistoryRow[]; next: number | null }>('GET', `/api/pages/${id}/history${before ? `?before=${before}` : ''}`),
  /** One database version as the Workspace DO previews it: its schema, views, the rows the reader may see and how many rows it held. */
  dbVersion: (id: string, vid: string) => request<DbVersion>('GET', `/api/pages/${id}/history/${vid}`),
  /** Restores a database version (409 page_locked or conversion_restricted, 429 restore_limited with Retry-After). */
  restoreDbVersion: (id: string, vid: string) =>
    request<{ restored: number; trashed: number; recreated: number; skipped: number; left: number }>('POST', `/api/pages/${id}/history/${vid}/restore`, {}),
  /** View operations (PATCH /api/databases/:id/views, `edit`): the new set and its views_version. */
  updateViews: (id: string, ops: ViewOp[]) => request<{ views: StoredView[]; views_version: number }>('PATCH', `/api/databases/${id}/views`, { ops }),
  /** Moves rows (a board card, a dragged table row): new positions and group values; refused whole (POST /api/databases/:id/rows/move). */
  moveRows: (id: string, moves: RowMove[]) => request<{ rows: DbRow[] }>('POST', `/api/databases/${id}/rows/move`, { moves }),
  /** Linked view blocks (Plan 5 Task 1): one block's own view set of a database. */
  linkedViews: {
    get: (id: string, database: string) =>
      request<{ link: LinkedViews; database: DatabaseInfo }>('GET', `/api/linked-views/${id}?database=${encodeURIComponent(database)}`),
    create: (input: { host: string; block: string; database: string; copy_from?: string }) => request<{ link: LinkedViews }>('POST', '/api/linked-views', input).then((r) => r.link),
    update: (id: string, ops: ViewOp[]) => request<{ views: StoredView[]; version: number }>('PATCH', `/api/linked-views/${id}`, { ops }),
    /** A linked view block deleted in the editor soft-deletes its own row: only the row of that block on that page (P5-R77). */
    remove: (id: string, at: { block: string; host: string }) =>
      request<{ ok: true }>('DELETE', `/api/linked-views/${id}?block=${encodeURIComponent(at.block)}&host=${encodeURIComponent(at.host)}`),
  },
  /**
   * Comment threads of a page (Plan 6 Task 3, `/api/pages/:id/threads`, BlockNote's
   * RESTYjsThreadStore paths): every write answers the thread as the room stored it (ISO times);
   * ids are made by the caller (`crypto.randomUUID()`), so a retry finds what the first try wrote.
   * Writes need the web session; the room applies them to the page's `threads` map.
   */
  threads: {
    create: (pageId: string, input: { id: string; initialComment: { id: string; body: unknown }; metadata: ThreadMeta; reaction?: string }) =>
      request<ThreadWire>('POST', `/api/pages/${pageId}/threads`, input),
    addToDocument: (pageId: string, threadId: string, selection: { prosemirror: { anchor: number; head: number }; yjs: { anchor: unknown; head: unknown } }) =>
      request<ThreadWire>('POST', `/api/pages/${pageId}/threads/${threadId}/addToDocument`, { selection }),
    add: (pageId: string, threadId: string, input: { id: string; comment: { body: unknown } }) => request<ThreadWire>('POST', `/api/pages/${pageId}/threads/${threadId}/comments`, input),
    edit: (pageId: string, threadId: string, commentId: string, body: unknown) =>
      request<ThreadWire>('PUT', `/api/pages/${pageId}/threads/${threadId}/comments/${commentId}`, { comment: { body } }),
    deleteComment: (pageId: string, threadId: string, commentId: string, soft: boolean) =>
      request<ThreadWire>('DELETE', `/api/pages/${pageId}/threads/${threadId}/comments/${commentId}?soft=${soft}`),
    deleteThread: (pageId: string, threadId: string) => request<ThreadWire>('DELETE', `/api/pages/${pageId}/threads/${threadId}`),
    resolve: (pageId: string, threadId: string) => request<ThreadWire>('POST', `/api/pages/${pageId}/threads/${threadId}/resolve`),
    unresolve: (pageId: string, threadId: string) => request<ThreadWire>('POST', `/api/pages/${pageId}/threads/${threadId}/unresolve`),
    react: (pageId: string, threadId: string, commentId: string, emoji: string) =>
      request<ThreadWire>('POST', `/api/pages/${pageId}/threads/${threadId}/comments/${commentId}/reactions`, { emoji }),
    unreact: (pageId: string, threadId: string, commentId: string, emoji: string) =>
      request<ThreadWire>('DELETE', `/api/pages/${pageId}/threads/${threadId}/comments/${commentId}/reactions/${encodeURIComponent(emoji)}`),
    /** The thread from the D1 copy, with its quote (`view`; the Inbox opens a thread with it). */
    get: (pageId: string, threadId: string) => request<{ thread: ThreadWire & { quote: string } }>('GET', `/api/pages/${pageId}/threads/${threadId}`).then((r) => r.thread),
  },
  /** The first ~2 KB of each body the caller may read and the body's own edit time (≤ 50 ids; a page out of reach is absent): board and gallery card previews (Plan 5 Task 6, F12). */
  /**
   * The Inbox (Plan 6 Task 7; web session only): a page of items, the unread count (at most 100,
   * the badge shows "99+" past 99), and marking items read / archived (only the caller's own).
   */
  inbox: {
    list: (view: InboxView, unreadOnly: boolean, cursor?: string | null) =>
      request<InboxPage>('GET', `/api/inbox?view=${view}&unread=${unreadOnly ? 1 : 0}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
    count: () => request<{ unread: number }>('GET', '/api/inbox/count').then((r) => r.unread),
    /** The newest unread items among the newest 300 unread rows (desktop notifications; no cursor). */
    peek: () => request<InboxPage>('GET', '/api/inbox?view=inbox&unread=1&peek=1'),
    /** Both answer the caller's new Inbox sequence (`inbox`). */
    read: (body: { ids: string[]; read: boolean } | { all: true; read: true }) => request<{ ok: true; inbox: number }>('POST', '/api/inbox/read', body),
    archive: (body: { ids: string[]; archived: boolean } | { scope: 'read' | 'all'; archived: true }) => request<{ ok: true; inbox: number }>('POST', '/api/inbox/archive', body),
  },
  /** The title and icon of each page this session may see, rows and pages under rows included (≤ 50 ids; a page out of reach, in the trash or unknown is absent): references the tree lacks (P5b-R46). */
  pageTitles: (ids: string[]) => request<{ pages: { id: string; title: string; icon: string | null }[] }>('POST', '/api/pages/titles', { ids }).then((r) => r.pages),
  pagePreviews: (ids: string[]) => request<{ previews: { id: string; edited_at: number; blocks: unknown[] }[] }>('POST', '/api/pages/previews', { ids }).then((r) => r.previews),
  /** The row page layout (PATCH /api/databases/:id/layout, `edit`, unlocked): the layout as stored (normalized) and the views_version. */
  setLayout: (id: string, layout: RowLayout) => request<{ layout: RowLayout; views_version: number }>('PATCH', `/api/databases/${id}/layout`, { layout }),
  /** Up to 100 rows of a database by id, each as its own visibility allows (a relation table on a row page, F19); 404 when none is visible. */
  readRows: (id: string, ids: string[], opts: { tz?: string; locale?: 'tr' | 'en' } = {}) => request<RowsRead>('POST', `/api/databases/${id}/rows/read`, { ids, ...opts }),
  rowProperties: (id: string, opts: { tz?: string; locale?: 'tr' | 'en' } = {}) =>
    request<RowProperties>('GET', `/api/pages/${id}/properties?${new URLSearchParams(Object.entries(opts).filter(([, v]) => !!v) as [string, string][])}`),
  /**
   * Writes property values of a row (keys are property ids, 'title' the title); with
   * `ifUnchangedSince` (ms) a write after a newer one is refused: 409 page_conflict with
   * `current_properties` in the error body.
   */
  writeProperties: (id: string, values: Record<string, unknown>, ifUnchangedSince?: number | null) =>
    request<{ row: DbRow }>('PATCH', `/api/pages/${id}/properties`, ifUnchangedSince == null ? { values } : { values, if_unchanged_since: ifUnchangedSince }).then((r) => r.row),
  /** A row address (`GOREV-12`) → the row's id; 404 when the caller cannot see it. */
  resolve: (ref: string) => request<{ id: string }>('GET', `/api/resolve/${encodeURIComponent(ref)}`).then((r) => r.id),
  /** Export (Plan 6 Task 9; the web session only): what web/src/io/export-run.ts builds files from. */
  export: {
    /** The root and (with `subpages`) the live descendants the caller sees, breadth-first (≤ 5,000: 413 export_too_large). */
    plan: (root: string, subpages: boolean, signal?: AbortSignal) =>
      request<{ pages: ExportPlanPage[] }>('POST', '/api/export/plan', { root, subpages }, signal).then((r) => r.pages),
    /** The pages under ≤ 1,000 rows (those a CSV call flagged `has_pages`). */
    planRows: (roots: string[], signal?: AbortSignal) =>
      request<{ pages: ExportPlanPage[] }>('POST', '/api/export/plan', { roots }, signal).then((r) => r.pages),
    /** The whole workspace's plan (the owner only), ≤ 2,000 pages a call after `cursor` (≤ 50,000 in all: 413 export_too_large). */
    workspacePlan: (cursor: string | null, signal?: AbortSignal) => request<WorkspacePlan>('POST', '/api/export/workspace/plan', cursor ? { cursor } : {}, signal),
    /**
     * Bodies (`content`: the blocks) of ≤ 50 pages in id order, ≤ 1.5 MB a call; `next`: the first id left. Ids the caller
     * may not export are absent (a guest's without full access; template content unless `root`, the export's root, is one).
     */
    pages: (ids: string[], root: string | null, signal?: AbortSignal) =>
      request<{ pages: { id: string; title: string; content: unknown[] | null }[]; next: string | null }>('POST', '/api/export/pages', root === null ? { ids } : { ids, root }, signal),
    /** Which of ≤ 1,000 ids the caller may export (as `pages`), with their titles (a body names pages by id only, P5b-R45). */
    visible: (ids: string[], root: string | null, signal?: AbortSignal) =>
      request<{ visible: string[]; titles?: Record<string, string> }>('POST', '/api/export/visible', root === null ? { ids } : { ids, root }, signal),
    /** 1,000 rows of a database as CSV lines (the header with the first call). */
    csv: (db: string, body: { view?: string; link?: string; cursor?: string; stale_ok?: boolean; tz: string; locale: 'tr' | 'en' }, signal?: AbortSignal) =>
      request<ExportCsvAnswer>('POST', `/api/databases/${db}/export`, body, signal),
    /** A file's bytes (GET /api/files/…); a refusal or a network failure throws. */
    file: async (url: string, signal?: AbortSignal) => {
      const res = await fetch(url, { credentials: 'same-origin', ...(signal ? { signal } : {}) });
      if (!res.ok) throw new ApiError(res.status, messages().unexpected);
      return new Uint8Array(await res.arrayBuffer());
    },
  },
};

/** The thread routes (comments/thread-store.ts takes them as a parameter, so its tests can stand in for the server). */
export type ThreadsApi = typeof api.threads;
/** A cell the server could not convert (left empty) or cut (rows/import text-cell form; row and column in the call). */
export type ImportProblem = { row: number; column: number; code: 'invalid_property_value' | 'cut' };
