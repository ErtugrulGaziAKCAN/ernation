# ErNation Plan 5 — Veritabanı görünümleri Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-01-ernation-05-views.md`. Execution method: **subagent-driven** (Tasks 1–2 fix the server interfaces every web task consumes; a shipped mistake in a view or permission rule reaches every database).

**Goal:** Databases get Notion's views: view tabs; table, board, list, gallery, calendar, chart and form; filter, sort and group menus with advanced groups and "save for everyone"; property visibility and order; bottom calculations; virtual scrolling; side, center and full-page peek; the row page layout with relation views; the database settings menu and lock; inline databases, linked views and conversions; and a person property that grants row access — inside the free plan.

**Scope decision (stated up front; controller rulings in `.superpowers/sdd/plan5-rulings.md`).** Spec §16 names Plan 5 "Görünümler (tablo, pano, liste, grafik, form, bağlı görünümler)". **P5-R1:** the user asked for full Notion parity ("Notionla birebir ... her özelliğiyle"), so **gallery and calendar views are in this plan** although spec §4/§6/§16 and parity §2.11 put them in Aşama 2; timeline (with dependencies), map, feed and dashboard stay Aşama 2 (Plan 10+). Task 14 updates spec §16 and §6 and the parity rows. **P5-R2:** database templates go to Plan 6 with page templates (spec §16), not here. **P5-R3:** only the person-property row grant; Notion's Business database access rules stay Aşama 2. **P5-R4:** this plan extends Plan 4's `View`; Task 1 replaces Plan 4's view pruning and types its calculations. **P5-R5:** automations stay out of the settings menu (Aşama 2). Comments on properties are Plan 6.

**Architecture:**
- Views stay where Plan 4 put them: `databases.views` (JSON), written only by the `Workspace` DO under its lock. Linked views live in a new D1 table `linked_views` (one row per linked block, holding that block's own views), also written only by the DO. One shared module, `shared/src/views`, validates every view shape on both sides.
- Every list the UI draws comes from Plan 4's `POST /api/databases/:id/query`, extended here with in-view search, bottom and per-group calculations, per-group paging (board columns), linked views and chart group caps. The DO does the work; the Worker passes JSON text through.
- The web app keeps one store per shown view (`createViewStore`), one live socket per database (pooled), and renders tables with its own windowing (no new dependency). Filter and sort edits are personal drafts in the browser until "Herkes için kaydet".
- A person property can grant row access: the DO keeps a `row_access` table in step with the property's values, and the one permission rule (`pageAccess`, `rankOnPageSql`) reads it.

**Tech Stack:** Existing only — Hono 4.13.18, D1, Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, zod 4.6.7, React 19.1.10, Vite, BlockNote 0.57.0, Playwright 1.65.1, `lucide-react` 1.73.0. **No new dependencies**: windowing, drag and drop (pointer events, the pattern of `web/src/shell/dnd.ts`) and charts (SVG) are our own code.

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md`: §4 (view shape, linked views), §6 (Veritabanı), §7 (levels; "İçerik düzenleyebilir (yalnız veritabanı satırları ve değerleri; yapı, görünüm, filtre değil)"), §9 (Workspace DO notices), §12, §15, §16, §17.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md`: every row with Plan = 5 (§2.8, §2.9, §2.11, §2.12, §2.17, §2.22) and §3.3; Plan 4 ruling P4-R6 (person property row access); Plan 3 ruling R2 (simple table → database). Coverage table below.
- Plan 4 (`docs/superpowers/plans/2026-12-01-ernation-04-database.md`; draft `.superpowers/sdd/plan4-draft.md`): every name this plan consumes. Facts: `.superpowers/sdd/plan5-facts.md`.

## Global Constraints

**Carried over from Plans 3–4**
- Public repo: no secrets, personal data, Notion data or Chairman schema. Fixtures use invented text (Turkish is fine).
- Every new error has a stable `code` in `shared/src/errors.ts` (Turkish) and English in `web/src/i18n/en.ts`; the task that introduces a code lists it.
- Every UI string exists in `tr` and `en` (new keys under the `database` section Plan 4 adds); new screens get Sweep entries in `e2e/sweep/screens.ts`; new (text, background) and (graphic, background) pairs go into `web/test/contrast-lib.ts` (WCAG 2.1 AA: text ≥ 4.5:1, icons, chart marks and focus rings ≥ 3:1, light and dark). Icons are Lucide. Colours and sizes are `web/src/theme.css` tokens.
- Each task ends with `npm run typecheck && npm test` green; web tasks also run `npm run build -w web && npx playwright test --project database`, and UI tasks `SWEEP_MATRIX=reduced npm run sweep` (Task 14 runs the full matrix).
- Copy labelled **N** is Notion's English wording (unverified against a live workspace: parity §5), **O** is ours. Notion has no Turkish interface, so every Turkish string is ours.

**Free plan (spec §2, §4, §12, §17)**
- Worker: 10 ms CPU per invocation, 50 subrequests; each D1 call ≈ 1 ms CPU → batch. The Worker never parses or re-encodes row lists or view JSON: the DO returns JSON text.
- D1: **500 MB per database** (5 GB is the account total), 5,000,000 rows read and 100,000 rows written a day, 2,000,000 bytes per value, 100 bound parameters per statement (bulk writes pass one JSON parameter through `json_each`).
- DO: every RPC and WebSocket upgrade counts toward 100,000 requests a day, WebSocket messages 20:1. The web app opens **one** live socket per database however many views of it are on screen.
- Idle paths add no D1 reads; the idle `/api/changes` poll stays at 5 rows read. Opening a view is one Worker request and one DO call.

**Views (spec §4, §7)**
- Migration numbers are re-checked by each implementer at dispatch (P5-R6: Plan 3 used 0015–0017, Plan 4 0018); this plan writes 0019 (Task 1) and 0020 (Task 11) and renumbers both if the tree has moved on.
- View types in this plan: `table | board | list | gallery | calendar | chart | form`. A database or linked view set holds 1–100 views; the stored JSON of one set is at most 256 KB.
- Changing a view (add, rename, duplicate, delete, reorder, any setting) needs `edit` on the database (linked views: `edit` on the host page and `view` on the database) and is refused on a locked database (409 `page_locked`; parity: "Görünüm ve alanlar donar, veri düzenlenebilir"). `edit_content` and below change nothing in views.
- Filter and sort changes are **personal drafts** for everyone (browser `localStorage`, key `ern:view-draft:<viewId>`, read and written inside try/catch) until "Herkes için kaydet" (needs `edit`) or "Sıfırla". Every other view control is hidden below `edit`.
- Every view write logs one `changes` row `kind 'schema'` (page id = the database, or the host page for linked views) and moves `databases.version`; live clients get a notice, never data.

**Row access (P4-R6)**
- One permission rule: `pageAccess` and `rankOnPageSql` take the highest of the ACL level and the `row_access` level; no second visibility rule anywhere. A grant applies to the row page itself, not to pages inside its body (ours; Notion's exact rule is unverified, parity §5).

## Review Focus

1. **Someone below `edit` (or anyone on a locked database) changes a filter, sort or view.** Expected: filter and sort changes apply for them alone and survive a reload; nobody else's view changes; every view write route answers 403 `forbidden` (409 `page_locked` when locked) and the UI offers no such control. → Task 1 test `edit_content and view cannot change views; a locked database refuses with page_locked`; Task 4 test `a viewer's filter is a personal draft that survives reload and is not saved`.
2. **Two people change the same view at the same moment** (one renames the tab, the other adds a sort; or two add views). Expected: both changes kept, no view lost or duplicated. → Task 1 test `concurrent updates of two fields of one view keep both`.
3. **A card is dragged to a column the user cannot write** (a formula or created-time group, a row with its own ACL below `edit_content`, a locked row, a sorted board). Expected: the move is refused with a stable code, the card returns to its column, a toast says why, nothing else moves. → Task 2 test `moving into a read-only group is refused with group_not_writable and nothing is written`; Task 6 e2e `a refused drop returns the card and shows a toast`.
4. **An inline database or linked view on a page points at a database the reader cannot see, or one that is trashed.** Expected: the block shows "Erişiminiz olmayan bir veritabanı" with no title, id or row; the 404 is an expected answer, not a console error; the host page works. → Task 1 test `a linked view of an invisible database answers page_not_found and the response names neither`; Task 10 e2e `a member who cannot see Görevler sees "Erişiminiz olmayan bir veritabanı" and no title`.
5. **A person is removed from a person property that granted them row access** (or the property's row access is turned off, or the property is deleted). Expected: their access to that row ends with the same write; the row disappears from their search and URL access unless another grant covers it. → Task 11 test `removing a person from the property removes their access in the same write`.

## Parity coverage (rows with Plan = 5, P4-R6 and R2)

| Parity section | Rows → task |
|---|---|
| §2.8 | Kısayollar: veritabanı peek → T9 |
| §2.9 Yapı | Satır içi ve tam sayfa veritabanı, dönüşüm, Bağlantılı veritabanı → T10 · Veritabanı ayar menüsü → T9 (otomasyonlar: Aşama 2) · Veritabanı içi arama → T2 (server), T3 (UI) · Satır sayfası, özel düzen, ilişki görünümleri → T9 |
| §2.10 | Kişi "satır erişimi verebilir" (P4-R6) → T11 |
| §2.11 Görünümler | Tablo, Tablo ayarları → T5 · Pano, Pano ayarları → T6 · Liste → T6 · Grafik → T7 · Form, koşullu mantık → T8 · Görünüm sekmeleri, Alan görünürlüğü ve sırası, Görünüm bağlantısını kopyalama, Yükleme sınırı → T3 · Sayfa açma biçimi → T9 · Bağlantılı görünüm → T10 · Galeri → T12 (P5-R1) · Takvim → T13 (P5-R1; "sürükleyerek gün değiştirme ve aralık uzatma", "hafta sonu göster") · Zaman çizelgesi, bağımlılık okları, akış, harita, pano (dashboard) → Aşama 2 (unchanged) |
| §2.12 | Herkes için kaydet, Hızlı filtre çipleri, Grup ayarları → T4 · Alt satır hesapları (her alan, sayı, tarih, onay kutusu) → T2 (engine), T5 (table), T6 (board column) |
| §2.15 | Veritabanı şablonu, Varsayılan şablon, ilişki ön ayarı, Şablon düzenleme → **Plan 6 (P5-R2)** |
| §2.17 | Veritabanı kilidi → T1 (server), T9 (UI) |
| §2.22 / §3.3 | Seçim etiket renkleri (Plan 4 tokens, board columns) → T6 · Tablo, pano, galeri ölçüleri → T5, T6, T12 (measured values replace the "topluluk" rows of §3.3) |
| Plan 3 R2 | Basit tabloyu veritabanına çevirme → T10 |

---

### Task 1: View model and view API (`shared/src/views`, migration 0019, DO view ops)

**Files:**
- Create: `shared/src/views/types.ts`, `shared/src/views/validate.ts`, `shared/src/views/defaults.ts`, `shared/src/views/ops.ts`, `shared/src/views/index.ts`, `worker/migrations/0017_views.sql`, `worker/src/databases/views.ts`, `worker/src/databases/linked.ts`
- Create tests: `shared/test/views.test.ts`, `worker/test/views.test.ts`, `worker/test/linked-views.test.ts`
- Modify: `shared/src/index.ts`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, `worker/src/databases/workspace-do.ts` (`updateViews`, `createLinkedView`, cache gains linked view sets), `worker/src/databases/cache.ts`, `worker/src/databases/schema-ops.ts` (view pruning uses `pruneViews`), `worker/src/databases/routes.ts`, `worker/src/databases/live.ts` (`views` notice), `worker/src/index.ts` (mount `/api/linked-views`), `worker/src/pages/write.ts` (`purgeTrash` deletes `linked_views` of purged hosts and databases), `worker/bench/db-cpu.mjs`, spec §4 and §12

**Migration 0019:**

```sql
CREATE TABLE linked_views (
  id TEXT PRIMARY KEY,            -- UUID v4; the database block's linkId
  host_id TEXT NOT NULL,          -- the page whose body holds the block
  database_id TEXT NOT NULL,
  views TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER NOT NULL
);
CREATE INDEX linked_views_host ON linked_views (host_id);
CREATE INDEX linked_views_database ON linked_views (database_id);
ALTER TABLE databases ADD COLUMN inline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE databases ADD COLUMN layout TEXT NOT NULL DEFAULT '{}';
```

**Interfaces:**
- Consumes (P5-R4: this task replaces Plan 4's view pruning in `schema-ops.ts` with `pruneViews` and narrows Plan 4's `View.calculations: Record<string, string>` to `Record<string, CalcFunction>`; Plan 4's tests that seed views keep passing through `normalizeView`): Plan 4 `View` (other fields kept as they are), `Schema`, `Filter`, `Sort`, `GroupBy`, `validateQuery`, `OptionColor`, `RollupFunction`, `ROLLUP_FUNCTIONS_BY_TYPE`; DO `lock`, `ensure`, `Caller`, `DbResult`, `insertChangesSql`, `bumpSeq`, `rankOnPageSql`, `pageAccess`.
- Produces (`@ernation/shared`):
  - `VIEW_TYPES = ['table', 'board', 'list', 'gallery', 'calendar', 'chart', 'form'] as const` (`View.type` widens to `ViewType`), `MAX_VIEWS = 100`, `MAX_VIEWS_BYTES = 262_144`, `LOAD_LIMITS = [10, 25, 50, 100] as const`.
  - `type CalcFunction = Exclude<RollupFunction, 'show_original' | 'show_unique' | 'count_per_group' | 'percent_per_group'>` (Plan 4 names: `count` = Notion's "Count all", …).
  - `type GroupSettings = { hidden: string[]; hide_empty: boolean; sort: 'manual' | 'ascending' | 'descending'; manual: string[]; colored: boolean }` (defaults `[]`, `false`, `'manual'`, `[]`, `true`).
  - `type ChartSettings = { kind: 'bar_v' | 'bar_h' | 'line' | 'donut' | 'number'; y: { fn: CalcFunction; property: string }; colors: 'auto' | OptionColor; title: string | null; data_labels: boolean; hide_empty: boolean; legend: boolean }` (x axis = `group_by`, stack = `sub_group_by`; defaults `bar_v`, `{ fn: 'count', property: 'title' }`, `'auto'`, `null`, `false`, `true`, `true`).
  - `type FormQuestion = { property: string; label: string | null; description: string | null; required: boolean; show_if: { property: string; any_of: string[] } | null }`; `type FormSettings = { title: string; description: string; questions: FormQuestion[]; submit_label: string | null; confirmation: string | null }` (≤ 200 questions; `show_if.property` must be an earlier question of type select, status, multi_select or checkbox; `any_of` are option ids, or `"true"`/`"false"`).
  - `type FullView = View & { icon: string | null; load_limit: 10 | 25 | 50 | 100 | null; calculations: Record<string, CalcFunction>; group_settings: GroupSettings; sub_group_settings: GroupSettings; table: { wrap: boolean; vertical_lines: boolean; frozen: 0 | 1 | 2 | 3 | 4 | 5 }; board: { preview: CardPreview; files_property: string | null; size: CardSize; fit_image: boolean; column_calc: { fn: CalcFunction; property: string } | null }; gallery: { preview: CardPreview; files_property: string | null; size: CardSize; fit_image: boolean; show_title: boolean }; calendar: { date_property: string | null; mode: 'month' | 'week'; show_weekends: boolean }; chart: ChartSettings | null; form: FormSettings | null }` with `type CardPreview = 'none' | 'cover' | 'content' | 'files'`, `type CardSize = 'small' | 'medium' | 'large'` (defaults: `icon null`, `load_limit null`, table `{ false, true, 1 }`, board `{ 'cover', null, 'medium', false, { fn: 'count', property: 'title' } }`, gallery `{ 'content', null, 'medium', false, true }`, calendar `{ <first date property> | null, 'month', true }`, `open_in 'side'`; `files_property` must name a files property, `date_property` a date-like property (date, created_time, last_edited_time, formula with a date result), else `invalid_view`).
  - `defaultView(type: ViewType, schema: Schema, opts: { id: string; name: string }): FullView` — board groups by the first status, else select, multi_select or people property (none → `group_by: null`); chart groups by the same; form asks the title plus every writable property in schema order, none required; gallery hides every property but the title; calendar shows by the first date property (else `date_property: null`).
  - `normalizeView(schema: Schema, input: unknown): { ok: true; view: FullView } | { ok: false; code: 'invalid_view'; params?: { field: string } }` — fills defaults for every field Plan 4 rows lack (Plan 4 views load unchanged); filter/sorts/groups through `validateQuery`; drops hidden/order/widths/calculations/questions that name unknown properties; widths 32–2000 px; calculations only where `ROLLUP_FUNCTIONS_BY_TYPE` allows.
  - `pruneViews(schema: Schema, views: FullView[]): FullView[]` — `normalizeView` for each (Plan 4's schema ops call it in place of their own pruning).
  - `type ViewOp = { op: 'add'; view: { type: ViewType; name: string } & Partial<FullView>; after?: string | null } | { op: 'update'; id: string; patch: Partial<Omit<FullView, 'id'>> } | { op: 'duplicate'; id: string; name: string } | { op: 'delete'; id: string } | { op: 'move'; id: string; after: string | null }`; `applyViewOps(schema, views, ops, newId): { ok: true; views: FullView[] } | { ok: false; code; params? }` — ≤ 20 ops, applied in order; `update` replaces only the top-level fields in `patch`; `duplicate` copies right after the original; deleting the last view → `last_view`; a 101st view → `view_limit {max: 100}`; serialised over 256 KB → `views_too_large`.
- Produces (worker):
  - `Workspace.updateViews(by: Caller, target: { db: string } | { link: string }, ops: ViewOp[]): Promise<DbResult<string /* { views, version } */>>` — under `lock`, reads the current set from the cache, `applyViewOps`, writes in one batch guarded in SQL (database: `rankOnPageSql(db) >= edit AND locked = 0 AND trashed_at IS NULL`; link: `edit` on the host, `view` on the database, host not locked, both live), `databases.version + 1` (or `linked_views.version + 1`), one `changes` row `kind 'schema'`, `bumpSeq`; then broadcasts `{"t":"schema","db":"<id>","v":<version>}` (database) or `{"t":"views","db":"<database>","link":"<id>"}` (link) to the database's sockets.
  - `Workspace.createLinkedView(by: Caller, input: { host: string; database: string; copy_from?: string }): Promise<DbResult<string /* { link: { id, host, database, views } } */>>` — first view = a copy of the database's first view with a new id (`copy_from`: a copy of that link's set, used when a block is pasted onto another page); needs `edit` on the host and `view` on the database.
  - REST (JSON bodies ≤ 64 KB): `PATCH /api/databases/:id/views { ops }` → `{ views, version }`; `POST /api/linked-views { host, database, copy_from? }` → 201 `{ link }`; `GET /api/linked-views/:id` (`view` on both; one D1 batch with both `pageAccess` reads, JSON built by D1) → `{ link: { id, host, database, views }, database: <GET /api/databases/:id shape> }`; `PATCH /api/linked-views/:id { ops }` → `{ views, version }`. An invisible host or database → 404 `page_not_found` (the hidden one is never named).
  - `GET /api/databases/:id` gains `inline` (boolean) and `layout` (JSON, Task 9 fills it).
- New error codes (Turkish): `invalid_view` 400 "Görünüm ayarı geçersiz."; `view_not_found` 404 "Görünüm bulunamadı."; `last_view` 400 "Son görünüm silinemez."; `view_limit` 400 "Bir veritabanında en çok {max} görünüm olabilir."; `views_too_large` 413 "Görünüm ayarları çok büyük."

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/views.test.ts`: `a Plan 4 view normalizes to a FullView with every default`; `defaultView board groups by the status property`; `defaultView gallery hides every property but the title`; `defaultView calendar picks the first date property, and null without one`; `a calendar date_property naming a text property → invalid_view {field: "calendar"}`; `a Plan 4 view with calculations {Sayı: "sum"} keeps them typed; {Sayı: "bogus"} drops that entry`; `defaultView form asks every writable property and skips formula, rollup and created_time`; `update replaces only the patched fields`; `duplicate puts the copy right after the original with a new id`; `move with after null puts the view first`; `deleting the last view → last_view`; `the 101st view → view_limit {max: 100}`; `a set over 256 KB → views_too_large`; `a filter on an unknown property → invalid_view {field: "filter"}`; `a show_if pointing at a later question → invalid_view {field: "form"}`; `pruneViews drops a deleted property from hidden, order, widths, calculations and questions`.
  - `worker/test/views.test.ts`: `PATCH views adds a board, renames it, duplicates it, moves it first and deletes the copy`; `edit_content and view cannot change views; a locked database refuses with page_locked`; `concurrent updates of two fields of one view keep both` (Promise.all: rename + add sort; final view has both); `two concurrent adds keep both views`; `a view write logs one 'schema' change, moves databases.version and sends {"t":"schema"} to a subscribed socket`; `GET /api/databases/:id returns full views, inline and layout`; `a property delete prunes it from every view's hidden, order and calculations`; rows read/written per `PATCH views` (record: target ≤ 15 read, ≤ 4 written).
  - `worker/test/linked-views.test.ts`: `POST linked-views copies the database's first view`; `copy_from copies another link's set`; `PATCH a linked view changes it and leaves the database's views untouched`; `edit on the host and view on the database is enough; view on the host → 403`; `a linked view of an invisible database answers page_not_found and the response names neither`; `purging the host deletes its linked views`; `a linked view write sends {"t":"views","db","link"}`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- views && npm test -w worker -- views linked-views`. Expected: FAIL (module and routes missing).
- [ ] **Step 3: Implement** the shared module, migration, DO methods and routes.
- [ ] **Step 4: Run.** `npm run typecheck && npm test`. Expected: PASS. Add `PATCH views` to `node worker/bench/db-cpu.mjs` (Worker side, DO stubbed). Expected: Worker estimate ≤ 5 ms; record rows and CPU in spec §12 ("Görünümler").
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): view model, view API and linked view storage"`

### Task 2: Query additions — search, calculations, board columns, row moves

**Files:**
- Create: `shared/src/query/search.ts`, `shared/src/query/calculate.ts`, `shared/src/query/moves.ts`, `worker/src/databases/moves.ts`
- Create tests: `shared/test/query-search-calc.test.ts`, `shared/test/query-moves.test.ts`, `worker/test/query-views.test.ts`, `worker/test/row-moves.test.ts`
- Modify: `shared/src/query/run.ts`, `shared/src/query/index.ts`, `worker/src/databases/query.ts`, `worker/src/databases/workspace-do.ts` (`moveRows`), `worker/src/databases/routes.ts`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, `worker/test/quota.test.ts`, `worker/bench/db-cpu.mjs`, spec §12

**Interfaces:**
- Consumes: Plan 4 `runQuery`, `QueryInput`, `QueryRow`, `rollup`, `displayText`, `normalizeForSearch`, DO cache, `writeValues` internals (value merge, relation `mirror`, recompute); Task 1 `CalcFunction`, `FullView`, linked view sets.
- Produces:
  - `matchesSearch(schema: Schema, row: QueryRow, q: string, ctx: QueryCtx): boolean` — `normalizeForSearch(q)` contained in the folded title or in the folded `displayText` of any property (computed values by their text); `q` trimmed, ≤ 200 characters.
  - `calculate(fn: CalcFunction, prop: PropertyDef | 'title', rows: readonly QueryRow[], ctx: QueryCtx): Computed` — Plan 4 `rollup` over the rows' values of `prop` (title counts as text).
  - `QueryInput` gains: `search?: string`; `link?: string` (with `view_id`, the view comes from that linked set; the caller needs `view` on the database, the Worker also checks `view` on the host); `calculations?: Record<string, CalcFunction>` (default: the view's); `per_group?: number` (1..100: at most this many rows per group, in group order); `group?: string` with `cursor` (one group's next rows); `max_groups?: number` (≤ 200) and `max_sub_groups?: number` (≤ 50) (chart, parity "200 grup, 50 alt grup").
  - Result gains: `calculations: Record<string, Computed>` over the whole filtered set (not only the page), `groups[i].calculations` and `sub_groups[i].calculations`, `groups[i].next_cursor` (per-group paging), `groups_truncated?: true`, and applies the view's `group_settings` (hidden groups removed, `hide_empty`, manual/ascending/descending order).
  - `type RowMove = { id: string; after: string | null; group?: { property: string; from: string | null; to: string | null }; sub_group?: { property: string; from: string | null; to: string | null } }`.
  - `groupChange(prop: PropertyDef, value: unknown, from: string | null, to: string | null): { ok: true; value: unknown } | { ok: false; code: 'group_not_writable' }` — select/status: `to` (null clears); multi_select/people/relation: remove `from`, add `to`; checkbox: `to === 'true'`; any other type → `group_not_writable`.
  - `Workspace.moveRows(by: Caller, dbId: string, moves: RowMove[]): Promise<DbResult<string /* { rows: RowOut[] } */>>` — ≤ 50; new `position` between `after` and its next row in database order (`betweenRandom`; `after: null` = first); group values through `groupChange` then the normal value path (relations mirrored, formulas recomputed); one D1 batch guarded per row by `edit_content`, `locked = 0`, live; any refused move refuses the whole call (nothing written).
  - REST: `POST /api/databases/:id/rows/move { moves }` → `{ rows }`.
- New error codes: `group_not_writable` 400 "Bu gruba taşımak için “{property}” alanı elle değiştirilebilir olmalı."; `invalid_search` 400 "Arama metni en çok 200 karakter olabilir."

- [ ] **Step 1: Write the failing tests.**
  - `query-search-calc.test.ts` (Plan 4 fixtures): `search "istanbul" finds a row whose Metin is "İstanbul'da toplantı"`; `search matches a select option name and a formula result`; `search with a filter returns the intersection`; `calculate sum, average, median, min, max, range over a number property with an empty value`; `count, count_values, unique, empty, not_empty, percent_empty, percent_not_empty`; `earliest_date, latest_date, date_range`; `checked, unchecked, percent_checked, percent_unchecked`; `per-group calculations under a status group`; `group_settings hide a group, hide empty groups and order descending`; `per_group 2 returns two rows per group with each group's next_cursor`; `max_groups 3 truncates and sets groups_truncated`.
  - `query-moves.test.ts`: `select move sets to`; `multi_select move replaces from with to`; `people move adds and removes`; `checkbox move to "true"`; `formula or created_time → group_not_writable`.
  - `worker/test/query-views.test.ts`: `a query with view_id applies the view's calculations over all 250 rows, not the first page`; `a link + view_id query uses the linked view's filter, not the database's`; `a link query needs view on the host (404 otherwise)`; `a group cursor walks one board column`; `a search over 201 characters → invalid_search`.
  - `worker/test/row-moves.test.ts`: `moving a row after another changes only its position`; `moving a card from Yapılacak to Tamamlandı sets status`; `moving a multi_select card swaps the tag and keeps the others`; `moving into a read-only group is refused with group_not_writable and nothing is written`; `a move that includes a row the caller cannot edit refuses the whole call (403)`; `a locked row → 409 page_locked`; `a move logs one 'row' change per moved row and sends one changed notice`.
  - `quota.test.ts`: `a warm query with search, 3 calculations and a group over 500 rows reads ≤ 30 rows`; `moving 50 rows is 2 D1 calls in the Worker and 1 DO call; rows written ≤ 50 × 6`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- query-search-calc query-moves && npm test -w worker -- query-views row-moves quota`. Expected: FAIL.
- [ ] **Step 3: Implement.** Search filters before grouping; calculations run on the filtered (and searched) set; per-group paging slices each group after sorting.
- [ ] **Step 4: Run the tests and the bench.** `npm run typecheck && npm test`. Expected: PASS. `node worker/bench/db-cpu.mjs` gains: warm query on 3,000 rows with search + 3 calculations + status group + `per_group: 25`; `moveRows` of 50 rows. Expected: DO warm query median ≤ 100 ms, moveRows ≤ 50 ms, Worker estimate ≤ 10 ms. Record in spec §12.
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): in-view search, calculations, per-group paging and row moves"`

### Task 3: Web — view tabs, toolbar, view store, properties panel, search, view links

**Files:**
- Create: `web/src/database/views/ViewTabs.tsx`, `web/src/database/views/AddViewMenu.tsx`, `web/src/database/views/ViewMenu.tsx` (rename, icon, duplicate, delete, copy link), `web/src/database/views/Toolbar.tsx`, `web/src/database/views/PropertiesPanel.tsx`, `web/src/database/views/LayoutMenu.tsx` (view type switch, open_in, load limit; type-specific sections added by Tasks 5–8), `web/src/database/views/SearchBox.tsx`, `web/src/database/view-store.ts`, `web/src/database/views/views.css`
- Create tests: `web/test/view-store.test.ts`, `e2e/database-views.spec.ts`
- Modify: `web/src/database/DatabaseView.tsx` (tabs + toolbar + the active view's renderer; `?v=` selects the view), `web/src/database/live.ts` (`liveFor(dbId, onMessage): () => void`: one socket per database, reference-counted), `web/src/database/db-store.ts` (write/addRow helpers shared with `view-store`), `web/src/api.ts` (`updateViews`, `linkedViews.get/create/update`, `moveRows`, query types of Task 2), `web/src/router.ts` (`Route` page gains `view?: string; peek?: string` from `?v=` and `?peek=`), `web/test/router.test.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.ts` + `seed.setup.ts` ("Görevler" gains a board view "Pano" and a list view "Liste")

**Interfaces:**
- Consumes: Task 1 REST and `FullView`, `defaultView`, `ViewOp`; Task 2 query fields; Plan 4 `createDbStore` internals, live messages.
- Produces:
  - `createViewStore(src: { db: string; link?: string; viewId: string }, deps: { query(body: object): Promise<QueryResult>; live(onMessage: (m: LiveMessage) => void): () => void; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null; now(): number }): ViewStore`; `ViewStore` = subscribable state `{ view: FullView; draft: { filter: Filter | null; sorts: Sort[] } | null; search: string; rows; groups; calculations; total; loading; error }` + `setView(v)`, `setDraft(d)`, `resetDraft()`, `saveDraft(): Promise<void>` (one `update` op), `setSearch(q)` (re-query 250 ms after the last keystroke), `loadMore(group?: string)`, `refresh()`. Every query carries a sequence number; an answer older than the newest sent is dropped. `changed`, `schema` and matching `views` notices re-query after 300 ms (one in flight, one queued, as Plan 4).
  - View tabs (parity "Görünüm sekmeleri"): icon + name (empty name shows the type name), active tab underlined; click switches (URL `?v=` replaced); drag to reorder (`move`); "+" opens `AddViewMenu` (7 types, a name field prefilled with the type name); right-click or the tab's "⋯" opens `ViewMenu`; more tabs than fit collapse into "{n} daha". Tab controls appear only with `edit`.
  - Toolbar (right side, Notion order): Filtre, Sırala, (Grupla in the Layout menu for board/table/list), Ara (magnifier, shown when `total ≥ 3`, parity "En az 3 sayfada görünür"), "⋯" (Layout, Özellikler, Grup, Kopya bağlantı), "Yeni" (blue split button; the arrow is Plan 6 templates and is not drawn).
  - `PropertiesPanel`: every property with an eye toggle (`hidden`) and a drag handle (`order`), "Tümünü gizle"/"Tümünü göster"; title cannot be hidden.
  - Copy link: `/p/<db>?v=<view>`; for a linked view `/p/<host>?v=<view>#b-<blockId>`.
  - `LayoutMenu` load limit: 10, 25, 50, 100, "Tümü" (`null`); full-page tables default `null` (infinite scroll, Task 5), inline and linked default 25 (O).
- Copy (tr / en):

  | Key | tr (O) | en |
  |---|---|---|
  | view types | Tablo, Pano, Liste, Galeri, Takvim, Grafik, Form | Table, Board, List, Gallery, Calendar, Chart, Form (N) |
  | add view | "Görünüm ekle", "Görünüm adı" | "Add a view" (N), "View name" (O) |
  | view menu | "Yeniden adlandır", "Simge", "Çoğalt", "Sil", "Görünüm bağlantısını kopyala", "Bağlantı kopyalandı" | "Rename", "Icon", "Duplicate", "Delete", "Copy link to view" (N), "Link copied" (O) |
  | delete confirm | "“{name}” görünümü silinsin mi?" | "Delete the “{name}” view?" (O) |
  | more tabs | "{n} daha" | "{n} more" (N) |
  | toolbar | "Filtre", "Sırala", "Ara", "Yeni", "Görünüm ayarları" | "Filter", "Sort", "Search", "New" (N), "View settings" (O) |
  | search placeholder | "Bu görünümde ara…" | "Type to search…" (N) |
  | properties | "Özellikler", "Tabloda gösterilenler", "Gizli özellikler", "Tümünü gizle", "Tümünü göster" | "Properties", "Shown in table", "Hidden in table", "Hide all", "Show all" (N) |
  | layout | "Düzen", "Görünüm türü", "Sayfaları şurada aç", "Yan panel", "Orta panel", "Tam sayfa", "Yükleme sınırı", "Tümü" | "Layout", "View type" (O), "Open pages in", "Side peek", "Center peek", "Full page", "Load limit" (N), "All" (O) |
  | empty search | "Aramanızla eşleşen satır yok." | "No results match your search." (O) |
  | load more | (Plan 4) "Daha fazla yükle" | "Load more" |

- [ ] **Step 1: Write the failing tests.**
  - `view-store.test.ts` (fake timers): `an older answer arriving after a newer one is dropped`; `setSearch re-queries once 250 ms after the last keystroke`; `a views notice for this link re-queries; one for another link does not`; `setDraft writes ern:view-draft:<id> and a new store reads it back`; `saveDraft sends one update op with filter and sorts and clears the draft`; `storage that throws leaves the draft in memory only`.
  - `router.test.ts`: `/p/<id>?v=<view>&peek=<row> parses view and peek`.
  - `e2e/database-views.spec.ts`: `add a Pano view, rename it "Durum panosu", duplicate, drag it first, delete the copy; reload keeps the order`; `copy link to view opens that view in a new tab`; `hide Etiketler from Properties and drag Tarih before Sayı; the member sees the same after reload`; `search "toplantı" leaves the matching rows and the count in the toolbar`; `a member with edit_content sees no tab menu, no "+" and no Properties toggles`; `two views of the same database on screen open one live socket` (count WebSocket requests).
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- view-store router && npx playwright test --project database e2e/database-views.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `views-tabs` (Görevler with 3 views), `views-tabs-overflow` (12 views at 1280 px), `views-add-menu`, `views-view-menu`, `views-delete-confirm`, `views-properties-panel`, `views-layout-menu`, `views-search` (typed, with results), `views-search-empty`, `views-readonly` (member, edit_content). Run `npm test && npm run build -w web && npx playwright test --project database && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): view tabs, toolbar, view store, properties panel, in-view search and view links"`

### Task 4: Web — filter, sort and group menus, quick filter chips, "save for everyone"

**Files:**
- Create: `web/src/database/views/FilterMenu.tsx`, `web/src/database/views/FilterRule.tsx` (property, condition, value editor per type), `web/src/database/views/FilterChips.tsx`, `web/src/database/views/SortMenu.tsx`, `web/src/database/views/GroupMenu.tsx`, `web/src/database/filter-model.ts`
- Create tests: `web/test/filter-model.test.ts`, `e2e/database-filters.spec.ts`
- Modify: `web/src/database/views/Toolbar.tsx`, `web/src/database/view-store.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`

**Interfaces:**
- Consumes: Plan 4 `Filter`, `Condition`, condition names per type, `GroupBy` options, `validateQuery`; Task 3 `ViewStore.setDraft/saveDraft/resetDraft`, `setView`; Task 1 `GroupSettings`.
- Produces:
  - `filter-model.ts`: `conditionsFor(prop: PropertyDef, computedType?: FType): ConditionName[]`; `chipsOf(f: Filter | null): { kind: 'simple'; index: number; condition: Condition } [] | { kind: 'advanced'; rules: number }` (an `and` of plain conditions = one chip each; any `or` or nested group = one "advanced" chip); `addRule(f, path: number[], c)`, `addGroup(f, path)`, `removeAt(f, path)`, `setJoin(f, path, 'and' | 'or')`, `depthOf(f)`; adding a 4th nesting level is refused in the model (the button is disabled; parity "arayüzde 3 seviye iç içe").
  - Filter menu: a simple rule popover per chip; "Gelişmiş filtre ekle" opens the advanced editor (rows "Nerede / Ve / Veya", "Kural ekle", "Filtre grubu ekle", per-rule "⋯" with "Sil", "Gruba dönüştür"); value editors reuse Plan 4 cell pickers (option, person with "Ben", relation, date with relative choices of Plan 4's condition list, checkbox).
  - Sort menu: rules with property + Artan/Azalan, drag to set priority, "Sıralama ekle", "Sıralamayı sil".
  - Group menu (table, board, list; chart uses it for its axes in Task 7): property, `by` choices Plan 4 supports for that type (status: "Grup"/"Seçenek"; date: Göreli, Gün, Hafta, Ay, Yıl; text: Tam değer, Baş harf; number: aralık start/end/step), "Alt gruplama", group settings (`GroupSettings`: per-group eye, "Boş grupları gizle", order Elle/Artan/Azalan, "Renkli sütunlar"), "Gruplamayı kaldır". Group changes need `edit` and save at once (not drafts).
  - Draft bar: when a draft differs from the saved view, the chip row shows "Sıfırla" and, with `edit`, "Herkes için kaydet".
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | filter | "Filtre ekle", "Gelişmiş filtre ekle", "Kural ekle", "Filtre grubu ekle", "Filtreyi sil", "Gruba dönüştür", "Nerede", "Ve", "Veya", "{n} kural", "Değer girin…" | "Add filter", "Add advanced filter", "Add filter rule", "Add filter group", "Delete filter", "Turn into group", "Where", "And", "Or", "{n} rules" (N), "Type a value…" (O) |
  | conditions | "eşittir", "eşit değil", "içerir", "içermez", "ile başlar", "ile biter", "boş", "boş değil", "büyüktür", "büyük veya eşit", "küçüktür", "küçük veya eşit", "önce", "sonra", "aynı gün veya önce", "aynı gün veya sonra", "arasında", "geçen hafta", "bu hafta", "gelecek hafta", "geçen ay", "bu ay", "gelecek ay", "geçen yıl", "bu yıl", "gelecek yıl", "bugün", "yarın", "dün", "bir hafta önce", "bir hafta sonra", "bir ay önce", "bir ay sonra", "Herhangi biri", "Hepsi", "Hiçbiri", "Ben" | "Is", "Is not", "Contains", "Does not contain", "Starts with", "Ends with", "Is empty", "Is not empty", ">", "≥", "<", "≤", "Is before", "Is after", "Is on or before", "Is on or after", "Is between", "Past week", "This week", "Next week", "Past month", "This month", "Next month", "Past year", "This year", "Next year", "Today", "Tomorrow", "Yesterday", "One week ago", "One week from now", "One month ago", "One month from now", "Any", "Every", "None", "Me" (N) |
  | sort | "Sıralama ekle", "Sıralamayı sil", "Artan", "Azalan" | "Add sort", "Delete sort", "Ascending", "Descending" (N) |
  | group | "Grupla", "Alt grupla", "Gruplamayı kaldır", "Boş grupları gizle", "Grup sırası", "Elle", "Artan", "Azalan", "Renkli sütunlar", "Gizli gruplar", "Göreli", "Gün", "Hafta", "Ay", "Yıl", "Tam değer", "Baş harf", "Başlangıç", "Bitiş", "Aralık", "Grup", "Seçenek", "Boş" | "Group", "Sub-group", "Remove grouping", "Hide empty groups", "Sort", "Manual", "Ascending", "Descending", "Color columns", "Hidden groups", "Relative", "Day", "Week", "Month", "Year", "Exact", "Alphabetical", "Start", "End", "Every", "Group", "Option", "No {property}" (N) |
  | drafts | "Sıfırla", "Herkes için kaydet", "Bu değişiklikleri yalnız siz görüyorsunuz." | "Reset", "Save for everyone" (N), "Only you can see these changes." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `filter-model.test.ts`: `conditionsFor status includes the group values; checkbox only equals/does_not_equal`; `an and of two conditions shows two chips`; `an or shows one advanced chip with its rule count`; `addGroup at depth 3 is refused`; `removeAt of the last rule in a group removes the group`; `setJoin turns and into or for that group only`.
  - `e2e/database-filters.spec.ts`: `a status filter chip "Durum: Tamamlandı" leaves 3 rows`; `an advanced filter (Etiketler contains Acil) or (Sayı > 10 and Tarih this week) gives the expected rows`; `a fourth nesting level cannot be added`; `two sorts dragged into another order change the row order`; `a viewer's filter is a personal draft that survives reload and is not saved` (member with view; owner's view unchanged); `the owner saves for everyone and the member sees it after reload`; `Sıfırla restores the saved filter`; `group by Durum, hide "Sürüyor", hide empty groups, order descending`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- filter-model && npx playwright test --project database e2e/database-filters.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `filters-chips`, `filters-simple-rule`, `filters-advanced` (3 levels), `filters-date-relative`, `filters-person-me`, `sorts-menu`, `group-menu`, `group-settings`, `filters-draft-bar` (owner), `filters-draft-viewer` (member, no save button). Run as in Task 3. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): filter, sort and group menus with advanced groups, chips and save for everyone"`

### Task 5: Web — the full table: virtual scrolling, keyboard, widths, groups, calculations, sub-items

**Files:**
- Create: `web/src/database/table/virtual-rows.ts`, `web/src/database/table/table-keys.ts`, `web/src/database/table/TableGroups.tsx`, `web/src/database/table/CalcRow.tsx`, `web/src/database/table/ColumnResize.tsx`, `web/src/database/table/row-dnd.ts`
- Create tests: `web/test/virtual-rows.test.ts`, `web/test/table-keys.test.ts`, `web/test/row-dnd.test.ts`, `e2e/database-table.spec.ts`
- Modify: `web/src/database/Table.tsx` (rebuilt on these modules), `web/src/database/views/LayoutMenu.tsx` (table section), `web/src/database/database.css`, `web/src/theme.css` (table tokens from the measurement), `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §3.3 (measured values), `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/test/contrast-lib.ts`, `e2e/sweep/screens.ts`, `e2e/helpers.ts` (`seedLargeDatabase(who, parent, n): Promise<string>`: a "Büyük tablo" database of `n` rows "Satır 1…n" through `POST …/rows`, 20 per call), `e2e/sweep/seed.setup.ts` (calls it with 3,000)

**Interfaces:**
- Consumes: Task 3 `ViewStore` (rows, groups, calculations, `loadMore`, `setView`), Task 2 `RowMove` + `POST …/rows/move`, Plan 4 cells and `write`.
- Produces:
  - `virtual-rows.ts`: `windowOf(input: { heights: Float64Array | number; count: number; scrollTop: number; viewport: number; overscan: number }): { start: number; end: number; offsetTop: number; total: number }` — a fixed height (33 px rows, wrap off) or per-row measured heights (wrap on; unmeasured rows count 33 px until a `ResizeObserver` measures them; prefix sums rebuilt lazily); `overscan` 10 rows. Group headers and sub-item children are items of the same flat list (`flatten(entries, groups, collapsed): Item[]`).
  - Infinite loading: when the window's end is within 20 items of the loaded end and more exist, `loadMore()` (one in flight). With a load limit, a "Daha fazla yükle" row instead.
  - `table-keys.ts`: `nextCell(pos: { row: number; col: number }, key: string, mods: { shift; meta; ctrl }, bounds): { row; col } | null` and `cellAction(key, mods, editing): 'edit' | 'stop' | 'clear' | 'open' | 'copy' | null`. Keys (O, Notion-like): arrows move; Tab / Shift+Tab next/previous cell (wraps to the next row); Home/End row ends; ⌘/Ctrl+↑/↓ first/last row (loads all first); Enter or typing a character edits (typing replaces); Esc leaves editing, then the selection; Backspace/Delete clears (not title); ⌘/Ctrl+C copies the cell's `displayText`; Space on a title cell opens the row in the view's `open_in`. Focus is a roving `tabindex` cell with `aria-selected`; the table has `role="grid"`, `aria-rowcount` = `total`.
  - Columns: drag the header edge to resize (`widths`, saved on pointer up, `edit` only, 32 px minimum); drag a header to reorder (`order`); "Sütunları dondur" up to the column (parity "sütun dondurma": `table.frozen` columns `position: sticky`); "Bütün sütunları kaydır" (`table.wrap`); "Dikey çizgileri göster" (`table.vertical_lines`).
  - Groups in the table: collapsible group headers with name, colour tag and count, sub-groups nested, collapsed state per view in `localStorage` (try/catch); "Yeni" inside a group creates the row with that group's value (Task 2 `groupChange` on create).
  - Calculation row: under each column (and each group), "Hesapla" menu with the functions `ROLLUP_FUNCTIONS_BY_TYPE` allows for that type (Task 1 `CalcFunction`), values from the query's `calculations`; saved to `calculations` (`edit`).
  - Sub-items: with `schema.sub_items`, rows nest under their parent with a disclosure triangle (parity "iç içe ya da düz"; `sub_items` scope from the view; "Alt öğeleri göster: İç içe / Düz / Kapalı" in the Layout menu).
  - Row drag (handle at the row's left, `edit_content`): `row-dnd.ts` `dropTarget(items, overIndex, offsetY, height): { after: string | null; group?: …} | null` — refused (null) when the view has sorts (toast "Sıralama açıkken satırlar elle taşınamaz."), between groups it sets the group (Task 2 `RowMove.group`).
  - Measurement: before styling, measure in a live Notion table at 100 % zoom (owner's browser; parity §3.3 "Plan 5'te ölçülecek"): header height, row height, cell padding, calculation row height, group header height. Without a session, keep Plan 4's 33 px / 6 px 8 px and mark §3.3 "topluluk, ölçülemedi".
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | table layout | "Bütün sütunları kaydır", "Dikey çizgileri göster", "Sütunları buraya kadar dondur", "Dondurmayı kaldır", "Alt öğeler", "İç içe", "Düz", "Kapalı" | "Wrap all columns", "Show vertical lines", "Freeze up to column", "Unfreeze columns", "Sub-items", "Nested", "Flattened", "Off" (N) |
  | calculate | "Hesapla", "Yok"; functions = Plan 4 rollup names (Tümünü say …), plus "Bütün satırlar: {value}" in the tooltip | "Calculate", "None" (N); Plan 4 names |
  | groups | "{n} satır", "Grubu daralt", "Grubu genişlet", "Gizle" | "{n}", "Collapse group", "Expand group", "Hide" (N/O) |
  | row drag | "Sürükleyerek taşı", "Sıralama açıkken satırlar elle taşınamaz." | "Drag to move" (N), "Rows can’t be moved by hand while the view is sorted." (O) |
  | keyboard help (aria) | "{row}. satır, {column} sütunu" | "Row {row}, column {column}" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `virtual-rows.test.ts`: `3,000 fixed rows at scrollTop 33,000 render items 990–1029 plus overscan`; `measured heights shift the window`; `total height equals the sum of heights`; `flatten puts group headers before their rows and hides collapsed groups' rows`.
  - `table-keys.test.ts`: `ArrowDown on the last row stays`; `Tab on the last column goes to the next row's first cell`; `Enter edits, Esc stops, Esc again clears the selection`; `Delete clears, but not on the title column`; `Cmd+ArrowDown goes to the last row`.
  - `row-dnd.test.ts`: `dropping in the upper half places before`; `a sorted view refuses`; `dropping into another group returns the group change`.
  - `e2e/database-table.spec.ts` (`beforeAll`: `seedLargeDatabase(OWNER, …, 3000)`): `Büyük tablo: the DOM holds at most 80 rows while scrolling to row 3,000; Cmd+ArrowDown reaches "Satır 3000"`; `typing fast in search on Büyük tablo shows only the last query's rows`; `arrow keys, Enter to edit, Tab, Esc across 3 cells`; `resize Sayı to 200 px; reload keeps it; the member sees 200 px`; `freeze 2 columns: they stay while scrolling right`; `wrap on shows a long Metin on several lines`; `sum under Sayı equals the sum of all 250 rows, not the loaded ones`; `group by Durum, collapse one group, add a row inside "Sürüyor"`; `drag a row above another; reload keeps the order`; `sub-items nest under their parent`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- virtual-rows table-keys row-dnd && npx playwright test --project database e2e/database-table.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Measure and run.** In `e2e/database-table.spec.ts` record (console, not a gate): time from navigation to the first painted row of Büyük tablo, and the count of long tasks (> 50 ms) during a 3,000-row scroll; write both in spec §12. Add Sweep screens: `table-full` (Görevler, wrap off, lines on), `table-wrapped`, `table-frozen` (scrolled right), `table-grouped` (one collapsed), `table-calculations` (menu open), `table-large` (Büyük tablo mid-scroll), `table-subitems`, `table-keyboard-focus`. Run as in Task 3. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): full table view with virtual scrolling, keyboard navigation, column settings, groups and calculations"`

### Task 6: Web — board and list views

**Files:**
- Create: `web/src/database/board/Board.tsx`, `web/src/database/board/BoardColumn.tsx`, `web/src/database/board/Card.tsx`, `web/src/database/board/card-preview.ts`, `web/src/database/board/board-dnd.ts`, `web/src/database/list/List.tsx`, `web/src/database/board/board.css`
- Create tests: `web/test/board-dnd.test.ts`, `web/test/card-preview.test.ts`, `e2e/database-board.spec.ts`
- Modify: `web/src/database/DatabaseView.tsx` (renderers by type), `web/src/database/views/LayoutMenu.tsx` (board section), `web/src/theme.css` (board tokens: column 260 / 180 / 320 px by card size, card radius 8 px, gap 8 px; colored column backgrounds `--<c>-bg` per option colour), `web/test/contrast-lib.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`

**Interfaces:**
- Consumes: Task 3 `ViewStore` with `per_group` (= `load_limit ?? 25`) and per-group `loadMore(group)`; Task 2 `RowMove`, `group_settings`, `groups[i].calculations`; Task 1 board settings; Plan 4 cells (card properties render as read-only chips; click opens the row), `GET /api/pages/:id/content` (content preview).
- Produces:
  - Board: one column per visible group (`group_settings`), column header = tag (coloured when `colored`), count or `column_calc` value, "+" (new row in that group), "⋯" (Gizle, Hesapla); hidden groups listed at the end as "Gizli gruplar"; sub-group = horizontal swimlanes with collapsible headers. "Yeni" at a column's foot.
  - `board-dnd.ts`: `cardDrop(state: BoardState, card: string, over: { column: string; index: number; swimlane?: string }): RowMove | { refused: 'sorted' | 'not_writable' } ` and `columnDrop(order: string[], dragged: string, over: number): string[]` (writes `group_settings.manual`, sets `sort: 'manual'`). Card drops apply optimistically and roll back with a toast on a refused answer (`group_not_writable`, `page_locked`, `forbidden`). Pointer events; keyboard: a focused card moves with ⌘/Ctrl+Shift+arrows (O).
  - `cardPreviewSrc(row: RowOut, settings: { preview: CardPreview; files_property: string | null }, ctx): { kind: 'image'; url: string } | { kind: 'content'; pageId: string } | null` — cover = the row's page cover; files = the first image in `files_property` (null = the first files property); content = the first 6 blocks of the body rendered read-only (fetched once per card when visible, cached per `edited_at`). `fit_image` = contain vs cover.
  - Card size small/medium/large = column width 180/260/320 px (parity §3.3; measured with Task 5's method if a session exists).
  - List view: one line per row — icon, title, then the shown properties right-aligned as compact chips; groups and sub-items as in the table; no column headers; `open_in` on click.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | board layout | "Kart önizlemesi", "Yok", "Sayfa kapağı", "Sayfa içeriği", "Dosyalar ve medya", "Kart boyutu", "Küçük", "Orta", "Büyük", "Görseli sığdır", "Renkli sütunlar", "Sütun hesabı" | "Card preview", "None", "Page cover", "Page content", "Files & media", "Card size", "Small", "Medium", "Large", "Fit image", "Color columns" (N), "Column calculation" (O) |
  | board | "Gizli gruplar", "Yeni sayfa", "Grup yok", "Bu pano gruplanmadı. Gruplamak için bir alan seçin." | "Hidden groups", "New page", "No group" (N), "This board isn’t grouped. Choose a property to group by." (O) |
  | refused drop | "Bu karta “{property}” alanından dolayı taşınamaz.", "Sıralama açıkken kartlar sütun içinde taşınamaz." | "This card can’t be moved because of “{property}”.", "Cards can’t be reordered while the board is sorted." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `board-dnd.test.ts`: `a drop into another status column returns a RowMove with from/to`; `a drop within a column returns after = the card above`; `a sorted board refuses an in-column reorder but allows a column change`; `a drop into a formula-grouped board is refused before any request`; `columnDrop reorders and switches sort to manual`.
  - `card-preview.test.ts`: `cover mode uses the page cover`; `files mode uses the first image of files_property, skipping a PDF`; `none returns null`.
  - `e2e/database-board.spec.ts`: `drag a card from "Başlanmadı" to "Tamamlandı"; the table view shows the new status; the member sees it within 2 s`; `a refused drop returns the card and shows a toast` (board grouped by a formula text); `drag the "Sürüyor" column first; reload keeps it`; `hide a column; it appears under Gizli gruplar`; `"+" in a column creates a row with that status`; `card preview: cover, content and files`; `column sum of Sayı under each status`; `sub-group by Sorumlu shows swimlanes`; `25 cards per column then "Daha fazla yükle" loads the next 25`; `list view: groups and opening a row`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- board-dnd card-preview && npx playwright test --project database e2e/database-board.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `board`, `board-colored-columns`, `board-card-preview-content`, `board-card-preview-cover`, `board-large-cards`, `board-swimlanes`, `board-hidden-groups`, `board-ungrouped`, `board-column-menu`, `board-readonly` (member, view), `list`, `list-grouped`. Run as in Task 3. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): board and list views with card drag, column settings and card previews"`

### Task 7: Web — chart view

**Files:**
- Create: `web/src/database/chart/chart-model.ts`, `web/src/database/chart/layout.ts`, `web/src/database/chart/Chart.tsx`, `web/src/database/chart/ChartSettings.tsx`, `web/src/database/chart/export.ts`, `web/src/database/chart/chart.css`
- Create tests: `web/test/chart-model.test.ts`, `web/test/chart-layout.test.ts`, `e2e/database-chart.spec.ts`
- Modify: `web/src/database/DatabaseView.tsx`, `web/src/theme.css` (chart tokens: axis, grid, label; series palette = the 9 `--<c>-text` colours plus `--blue-text` first), `web/test/contrast-lib.ts` (every series colour ≥ 3:1 on `--bg` light and dark; data labels ≥ 4.5:1), `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (a chart view "Durum grafiği" on Görevler)

**Interfaces:**
- Consumes: Task 2 query with `group_by` (x), `sub_group_by` (stack), `calculations` per group (`chart.y`), `max_groups: 200`, `max_sub_groups: 50`; Task 1 `ChartSettings`; Task 4 group menu for the axes.
- Produces:
  - `chartSeries(result: QueryResult, view: FullView, schema: Schema, labels: (key: string) => string): { categories: { key: string; label: string; color: OptionColor | null }[]; series: { key: string; label: string; color: OptionColor | null; values: (number | null)[] }[]; total: number | null; truncated: boolean }` — y values from each group's (sub-group's) calculation `chart.y` (count by default; numeric functions only for y); `hide_empty` drops the empty group; `number` kind = `total` only; `donut` takes one series.
  - `layout.ts` (pure, tested): `layoutBars(series, size, horizontal: boolean, stacked: boolean)`, `layoutLine(series, size)`, `layoutDonut(series, size)`, `niceTicks(min: number, max: number, count: number): number[]` → rectangles/paths with numbers; labels truncated with an ellipsis and a `<title>`.
  - `Chart.tsx`: SVG with `role="img"` and an `aria-label` summary, a visually hidden data table for screen readers; hover/focus tooltip with value and percent; colours: `auto` = option colours for select/status groups, else the series palette; a single `OptionColor` = mono.
  - `export.ts`: `toSvg(svg: SVGSVGElement): Blob` (inlined computed styles) and `toPng(svg: SVGSVGElement, scale: 2): Promise<Blob>` (canvas `drawImage` of the SVG blob); downloads named `<view name>.svg|png`.
  - `ChartSettings` (editor with `edit`): type (Dikey çubuk, Yatay çubuk, Çizgi, Halka, Sayı), X ekseni (group property + `by`), Y ekseni (Say or a numeric calc + property), Yığma (sub-group), Renk, Başlık, Veri etiketleri, Boş grupları gizle, Gösterge.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | kinds | "Dikey çubuk", "Yatay çubuk", "Çizgi", "Halka", "Sayı" | "Vertical bar", "Horizontal bar", "Line", "Donut", "Number" (N) |
  | settings | "X ekseni", "Y ekseni", "Ne gösterilsin", "Say", "Yığ", "Renk", "Otomatik", "Başlık", "Veri etiketleri", "Gösterge", "Boş grupları gizle" | "X axis", "Y axis", "What to show", "Count", "Stack by", "Color", "Auto", "Title", "Data labels", "Legend", "Hide empty groups" (N) |
  | export | "Dışa aktar", "PNG olarak indir", "SVG olarak indir" | "Export", "Download as PNG", "Download as SVG" (O) |
  | states | "Grafik için bir X ekseni seçin.", "Gösterilecek veri yok.", "İlk 200 grup gösteriliyor." | "Choose an X axis for the chart.", "No data to show.", "Showing the first 200 groups." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `chart-model.test.ts`: `count by status gives three categories in group order with option colours`; `sum of Sayı stacked by Sorumlu gives one series per person`; `hide_empty drops the empty group`; `number kind returns the total only`; `truncated is true past 200 groups`.
  - `chart-layout.test.ts`: `niceTicks(0, 97, 5) = [0, 20, 40, 60, 80, 100]`; `stacked bars sum to the category total`; `donut angles sum to 2π`; `horizontal bars swap axes`.
  - `e2e/database-chart.spec.ts`: `add a Grafik view; X = Durum shows 3 bars whose heights follow the counts`; `switch to Halka, then Sayı`; `Y = sum of Sayı stacked by Etiketler`; `editing a row's status updates the chart within 2 s`; `export PNG and SVG download non-empty files`; `a viewer sees the chart without the settings`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- chart-model chart-layout && npx playwright test --project database e2e/database-chart.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `chart-bar-vertical`, `chart-bar-horizontal`, `chart-line`, `chart-donut`, `chart-number`, `chart-stacked`, `chart-settings`, `chart-empty`, `chart-no-axis`. Run as in Task 3. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): chart view with bar, line, donut and number charts and PNG/SVG export"`

### Task 8: Form view — builder, filling, conditional logic, submissions

**Files:**
- Create: `shared/src/views/form.ts`, `worker/src/databases/forms.ts`, `web/src/database/form/FormBuilder.tsx`, `web/src/database/form/FormFill.tsx`, `web/src/database/form/form.css`
- Create tests: `shared/test/form.test.ts`, `worker/test/forms.test.ts`, `e2e/database-form.spec.ts`
- Modify: `shared/src/views/index.ts`, `worker/src/databases/workspace-do.ts` (`submitForm`), `worker/src/databases/routes.ts`, `web/src/database/DatabaseView.tsx`, `web/src/api.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (a form view "Talep formu" with a required question and a conditional one)

**Interfaces:**
- Consumes: Task 1 `FormSettings`, `FormQuestion`, `updateViews`; Plan 4 `normalizeValue`, `createRows` internals, Plan 4 cells as answer inputs.
- Produces:
  - `visibleQuestions(form: FormSettings, answers: Record<string, unknown>): FormQuestion[]` — a question with `show_if` shows when the earlier answer (select/status option id, any multi_select id, or checkbox `"true"`/`"false"`) is in `any_of`; hidden answers are dropped.
  - `checkFormAnswers(form: FormSettings, schema: Schema, answers: Record<string, unknown>, ctx: ValueCtx): { ok: true; values: Record<string, unknown>; title: string } | { ok: false; code: 'form_required' | 'invalid_property_value' | 'form_unknown_question'; params?: { property: string } }` — only visible questions; required = not empty after `normalizeValue`; select answers may create options only if the question's property allows (as Plan 4 `{ name }` input).
  - `Workspace.submitForm(by: Caller, dbId: string, viewId: string, answers: Record<string, unknown>): Promise<DbResult<string /* { row: { id } } */>>` — the view must be a form (`not_a_form` otherwise); needs `view` on the database (O: anyone who can see the form may answer, as Notion's internal forms; the "Oluşturabilir" level is Aşama 2); creates one row with `created_by` = the submitter through the `createRows` path without the `edit_content` guard; at most 20 submissions per person per minute (in-memory window in the DO → 429 `form_rate_limited`); refused on a trashed database; the response returns only the new row's id.
  - REST: `POST /api/databases/:id/forms/:viewId/responses { answers }` → 201 `{ row: { id } }`.
  - Builder (`edit`): title and description, question cards (label override, description, Zorunlu toggle, "Şu durumda göster…" condition on an earlier choice question), add question from unused properties, drag to reorder, delete, submit button label and confirmation text, "Önizle" toggles `FormFill`; viewers and `edit_content` see `FormFill` only. After submitting: the confirmation text (default copy below) and "Başka bir yanıt gönder".
- New error codes: `not_a_form` 400 "Bu görünüm bir form değil."; `form_required` 400 "“{property}” sorusu zorunlu."; `form_unknown_question` 400 "“{property}” bu formun sorularından biri değil."; `form_rate_limited` 429 "Çok fazla yanıt gönderildi. Biraz sonra yeniden deneyin."
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | builder | "Form başlığı", "Açıklama ekle", "Soru ekle", "Soru", "Zorunlu", "Şu durumda göster…", "Şu yanıtlardan biri seçilirse", "Koşulu kaldır", "Gönder düğmesi metni", "Onay mesajı", "Önizle", "Düzenle" | "Form title", "Add a description", "Add question", "Question", "Required" (N), "Show when…", "If the answer is any of", "Remove condition", "Submit button text", "Confirmation message", "Preview", "Edit" (O) |
  | fill | "Gönder", "Zorunlu", "Yanıtınız gönderildi.", "Başka bir yanıt gönder", "Bu soru zorunlu." | "Submit", "Required", "Your response has been submitted.", "Submit another response", "This question is required." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/form.test.ts`: `a question with show_if hides until its answer matches`; `a hidden required question is not required`; `a missing required answer → form_required {property}`; `an answer to a property that is not a question → form_unknown_question`; `a new select name creates an option`.
  - `worker/test/forms.test.ts`: `a member with view submits; the row has the answers and created_by = the member`; `a non-form view → not_a_form`; `the 21st submission in a minute → 429 form_rate_limited`; `an invisible database → 404`; `the response holds only the row id`; `rows read/written per submission` (record).
  - `e2e/database-form.spec.ts`: `the owner builds a form with a required Durum and a conditional "Neden?" shown when Durum = Engelli`; `the member fills it: submit without the required answer shows the error; with it, the confirmation; the row appears in the table`; `"Neden?" appears only after choosing Engelli`; `a viewer sees no builder`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- form && npm test -w worker -- forms && npx playwright test --project database e2e/database-form.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `form-builder`, `form-builder-condition`, `form-fill`, `form-fill-error`, `form-submitted`. Run as in Task 3; worker suite included. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): form view with builder, conditional questions and submissions"`

### Task 9: Peek, row page layout, relation views, database settings menu and lock

**Files:**
- Create: `web/src/database/peek/Peek.tsx` (side and center), `web/src/database/peek/peek-nav.ts`, `web/src/database/RowLayoutEditor.tsx`, `web/src/database/RelationView.tsx`, `web/src/database/DatabaseSettings.tsx`, `shared/src/views/layout.ts`, `worker/src/databases/layout.ts`
- Create tests: `web/test/peek-nav.test.ts`, `shared/test/row-layout.test.ts`, `worker/test/layout.test.ts`, `e2e/database-peek.spec.ts`
- Modify: `web/src/database/RowProperties.tsx` (layout: pinned, sections, hide-empty, hidden, relation views), `web/src/database/DatabaseView.tsx` (opening rows by `open_in`; `?peek=`), `web/src/shell/Shell.tsx` (a page route with `peek` renders the database page and the peek over it), `web/src/page/PageView.tsx`, `worker/src/databases/workspace-do.ts` (`setLayout`), `worker/src/databases/schema-ops.ts` (a deleted property leaves the layout), `worker/src/databases/routes.ts`, `shared/src/views/index.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/src/theme.css` (peek tokens), `e2e/sweep/screens.ts`

**Interfaces:**
- Consumes: Task 1 `layout` column, `open_in`; Task 3 `ViewStore` (flattened display order), router `peek`; Plan 4 `RowProperties`, `GET /api/pages/:id/properties`, `POST …/query` with `ids`, `PATCH /api/databases/:id/schema` (`sub_items`, property moves), `POST /api/databases/:id/duplicate`, `DatabaseHistory`, `PATCH /api/pages/:id { locked }`.
- Produces:
  - `type RowLayout = { pinned: string[]; sections: { id: string; name: string; properties: string[] }[]; visibility: Record<string, 'show' | 'hide_empty' | 'hidden'>; relations: Record<string, 'chips' | 'table'> }` (≤ 4 pinned (O); properties in no section form the first, unnamed section in schema order); `normalizeLayout(schema: Schema, input: unknown): RowLayout` (drops unknown ids); `layoutSections(schema, layout, values): { pinned: PropertyDef[]; sections: { name: string | null; properties: PropertyDef[] }[]; hidden: PropertyDef[] }` (`hide_empty` properties with empty values move to `hidden`, shown under "{n} alan daha").
  - `Workspace.setLayout(by: Caller, dbId: string, layout: unknown): Promise<DbResult<string>>` behind `PATCH /api/databases/:id/layout { layout }` (`edit`, not locked, ≤ 32 KB; one `schema` change).
  - Relation views: a relation set to `'table'` renders a compact embedded table of the related rows (`POST /api/databases/<target>/query { ids }`, visible rows only, "Erişiminiz olmayan {n} sayfa" for hidden ones), with "+" to relate another row (Plan 4 `RelationPicker`).
  - Peek: `open_in` side = right panel, width 50 % of the window, at least 480 px (parity §3.3 "tahmin"), resizable, kept per browser; center = a dialog `min(970px, 100vw − 96px)` wide, 48 px from the top (O); full = navigates to `/p/<row>`. URL `?peek=<row>` (`replace`, back closes the peek). Header: "Tam sayfa olarak aç", prev/next arrows, "⋯", close. The body is Plan 4's row page (properties + editor).
  - `peek-nav.ts`: `neighbours(order: string[], current: string): { prev: string | null; next: string | null }`; shortcuts (O, Notion's reported ones): ⌘/Ctrl+Shift+K previous, ⌘/Ctrl+Shift+J next, Esc closes (when no menu is open); at the end of the loaded rows `loadMore()` first.
  - `DatabaseSettings` (toolbar "⋯ › Veritabanı ayarları", `edit` for changes, items disabled below): "Alanları düzenle" (schema-order list, drag = schema `move`, click = Plan 4 `PropertyMenu`), "Alt öğeler" (on/off = `sub_items` op), "Sayfa düzeni" (`RowLayoutEditor`), "Veritabanını kilitle"/"Kilidi aç" (`locked`; a lock banner under the title: "Bu veritabanı kilitli. Görünümler ve alanlar değiştirilemez; satırlar düzenlenebilir."), "Bağlantıyı kopyala", "Çoğalt" (Plan 4), "Sürüm geçmişi" (Plan 4), "Çöp kutusuna taşı". On a linked view the menu adds "Kaynak: {title}" (opens the source) and limits itself to the view items.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | peek | "Tam sayfa olarak aç", "Önceki", "Sonraki", "Kapat", "Paneli yeniden boyutlandır" | "Open as full page", "Previous", "Next", "Close" (N), "Resize panel" (O) |
  | settings | "Veritabanı ayarları", "Alanları düzenle", "Alt öğeler", "Sayfa düzeni", "Veritabanını kilitle", "Veritabanı kilidini aç", "Bağlantıyı kopyala", "Çoğalt", "Sürüm geçmişi", "Çöp kutusuna taşı", "Kaynak: {title}" | "Database settings", "Edit properties", "Sub-items", "Layout", "Lock database", "Unlock database", "Copy link", "Duplicate", "Version history", "Move to trash" (N), "Source: {title}" (O) |
  | lock banner | "Bu veritabanı kilitli. Görünümler ve alanlar değiştirilemez; satırlar düzenlenebilir." | "This database is locked. Views and properties can’t be changed; rows stay editable." (O) |
  | layout editor | "Başlığa sabitle", "Sabitlemeyi kaldır", "Bölüm ekle", "Bölüm adı", "Her zaman göster", "Boşsa gizle", "Her zaman gizle", "İlişkiyi tablo olarak göster", "Etiket olarak göster", "{n} alan daha", "Bu düzen veritabanındaki bütün sayfalarda geçerli." | "Pin to header", "Unpin", "Add section", "Section name", "Always show", "Hide when empty", "Always hide", "Show as table", "Show as chips", "{n} more properties", "This layout applies to every page in the database." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `peek-nav.test.ts`: `neighbours of the first row has no prev`; `neighbours follow the flattened group order`.
  - `row-layout.test.ts`: `normalizeLayout drops unknown properties and caps pinned at 4`; `hide_empty with an empty value moves the property to hidden`; `properties in no section form the first section in schema order`.
  - `worker/test/layout.test.ts`: `PATCH layout saves and GET /api/databases/:id returns it`; `edit_content → 403; locked → page_locked`; `deleting a property removes it from the layout`.
  - `e2e/database-peek.spec.ts`: `a click on a row title opens the side peek with ?peek=; Back closes it`; `Ctrl+Shift+J moves to the next row, Ctrl+Shift+K back`; `open_in center opens the dialog; full opens the row page`; `the layout editor pins Durum to the header and hides empty Bağlantı; every row page follows`; `a relation shown as a table lists the related Projeler rows and hides the one the member cannot see`; `lock the database: view and property controls disappear for the owner too, cells stay editable; unlock`; `sub-items on from the settings menu`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- row-layout && npm test -w worker -- layout && npm test -w web -- peek-nav && npx playwright test --project database e2e/database-peek.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `peek-side`, `peek-center`, `peek-side-narrow` (1280 px), `row-page-layout` (pinned + 2 sections + hidden), `row-layout-editor`, `row-relation-table`, `database-settings-menu`, `database-locked`. Run as in Task 3. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): side and center peek, row page layout, relation views, database settings and lock"`

### Task 10: Inline databases, linked views and conversions

**Files:**
- Create: `web/src/editor/blocks/database.tsx`, `web/src/database/LinkedViewPicker.tsx`, `web/src/database/table-to-database.ts`, `worker/src/databases/placement.ts`
- Create tests: `web/test/table-to-database.test.ts`, `worker/test/placement.test.ts`, `e2e/database-inline.spec.ts`
- Modify: `shared/src/blocks/spec.ts` (`database: { content: 'none', props: { databaseId: '', linkId: '' } }`), `shared/src/blocks/markdown.ts` (`<database id="…"/>`, `<database id="…" link="…"/>`; text: nothing), `shared/test/blocks-markdown.test.ts`, `shared/test/fixtures/all-blocks.ts`, `web/src/editor/schema.ts`, `web/test/editor-schema.test.ts`, `web/src/editor/slash-items.ts` + `web/src/editor/actions.ts` (items `databaseInline`, `linkedView`), `web/src/editor/BlockMenu.tsx` (table: "Veritabanına dönüştür"; database block: "Tam sayfaya çevir"; subpage of a database: "Satır içine çevir"), `web/src/database/DatabaseSettings.tsx` (Task 9's menu gains "Satır içine çevir"/"Tam sayfaya çevir" when the parent is a page), `worker/src/rooms/page-room.ts` (`replaceRefBlock`), `worker/src/databases/routes.ts`, `worker/src/databases/workspace-do.ts` (`initial_rows` on create; `inline`), the plain page duplicate of P4-R7 (copies `linked_views` of copied blocks and rewrites `linkId`), `worker/src/mcp/instructions.md` (the `<database>` tag), `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (page "Proje Özeti" with an inline database and a linked view of Görevler)

**Interfaces:**
- Consumes: Task 1 `POST/GET/PATCH /api/linked-views`, `inline`; Task 3 `DatabaseView` (embedded mode), `liveFor`; Plan 4 `POST /api/databases` (`subpage_block`), `createRows`; Plan 3 `PageRoom` RPCs and block anchors.
- Produces:
  - Block `database` (`createReactBlockSpec`, `content: 'none'`, `contentEditable={false}`; keyboard and pointer events inside stop at the block): renders `<DatabaseView embedded src={{ db: databaseId, link: linkId || undefined }} />` lazily when scrolled near; a header with the database title (inline) or the view name + "↗ {source}" (linked); default `load_limit` 25. A database the reader cannot see, or a trashed one, renders "Erişiminiz olmayan bir veritabanı" / "Bu veritabanı çöp kutusunda" and nothing else (the 404 is listed in `createWatch` and the sweep `expected`).
  - Slash items: `databaseInline` "Veritabanı - Satır içi" → `POST /api/databases { parent: { kind: 'page', id }, inline: true, subpage_block: false }`, then the block at the line; `linkedView` "Bağlantılı görünüm" → `LinkedViewPicker` (visible databases from the tree model, filtered by title as you type) → `POST /api/linked-views { host, database }` → block `{ databaseId, linkId }`. A pasted or duplicated linked block whose link's `host` is another page asks for `copy_from` on first render and rewrites its `linkId` (one write).
  - `POST /api/databases` gains `inline?: boolean` and `initial_rows?: { title: string; values?: Record<string, unknown> }[]` (≤ 1,000, one `json_each` insert in the DO's create batch, unique IDs assigned in order).
  - `tableToDatabase(table: TableContent, m: Messages): { properties: PropertyInput[]; rows: { title: string; values: Record<string, unknown> }[] }` — header row (or the first row) → property names (column 1 = title, others `rich_text`; empty names "Sütun {n}"; duplicates suffixed " 2"); cell inline content kept as rich text; at most 1,000 rows (`table_too_large_for_database`). The editor replaces the table block with the database block in one transaction after the create answers; a failure leaves the table.
  - `PageRoom.replaceRefBlock(childId: string, to: 'subpage' | 'database'): Promise<{ found: boolean }>` — one Yjs transaction replacing every top-level or nested block whose `pageId`/`databaseId` is `childId` (and not a linked block) with the other type, label = current title; not found → appends the new block.
  - `POST /api/databases/:id/placement { inline: boolean }` (`edit` on the database and `edit_content` on its parent page; the parent must be a page → 400 `not_in_page`) → DO sets `databases.inline`, then one `replaceRefBlock` RPC to the parent's room; one `schema` change.
- New error codes: `not_in_page` 400 "Bu veritabanı bir sayfanın içinde değil."; `table_too_large_for_database` 400 "Tablo veritabanına çevrilemeyecek kadar büyük (en çok {max} satır)."
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | slash | "Veritabanı - Satır içi" / "Sayfanın içinde bir veritabanı ekleyin." / "veritabanı,tablo,satır içi,inline"; "Bağlantılı görünüm" / "Başka bir veritabanını bu sayfada gösterin." / "bağlantılı,görünüm,linked" | "Database - Inline" (N) / "Add a database inside this page." (O) / "database,table,inline"; "Linked view of database" (N) / "Show another database on this page." (O) / "linked,view" |
  | picker | "Bir veritabanı seçin", "Veritabanı ara…", "Veritabanı yok" | "Select a data source" (N), "Search databases…", "No databases" (O) |
  | block | "Erişiminiz olmayan bir veritabanı", "Bu veritabanı çöp kutusunda", "Kaynağı aç" | "A database you don’t have access to", "This database is in the trash", "Open source" (O) |
  | block menu | "Veritabanına dönüştür", "Tam sayfaya çevir", "Satır içine çevir" | "Turn into database", "Turn into page", "Turn into inline" (N) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/blocks-markdown.test.ts`: `a database block round-trips as <database id="…"/>, a linked one with link="…"`; the all-blocks fixture gains both.
  - `web/test/editor-schema.test.ts`: the `database` type and props are declared.
  - `table-to-database.test.ts`: `a 3×4 table with a header row gives title + 2 text properties and 3 rows`; `empty and duplicate header names get "Sütun 3" and "Ad 2"`; `bold text in a cell stays bold`; `1,001 rows → table_too_large_for_database`.
  - `worker/test/placement.test.ts`: `turning an inline database into a page swaps its database block for a subpage block in the parent body`; `and back`; `a database under a teamspace → not_in_page`; `edit_content on the database → 403`; `initial_rows creates 500 rows in one DO call with unique ids 1..500`.
  - `e2e/database-inline.spec.ts`: `"/Veritabanı - Satır içi" adds a table inside the page; typing rows works; the database is also in the sidebar`; `"/Bağlantılı görünüm" shows Görevler; a filter on it leaves Görevler's own views unchanged; a cell edit in it shows in Görevler`; `a member who cannot see Görevler sees "Erişiminiz olmayan bir veritabanı" and no title` (Review Focus 4); `a simple table turns into a database with its header as properties`; `turn into page and back`; `two blocks of one database on a page open one live socket`; `duplicating the page copies the linked view's settings, not shares them`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- blocks && npm test -w web -- table-to-database editor-schema && npm test -w worker -- placement && npx playwright test --project database e2e/database-inline.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** MCP `fetch` shows the tag in page markdown; `update-page` content may contain it (unknown database ids render as no-access, nothing is created).
- [ ] **Step 4: Add Sweep screens and run.** Screens: `inline-database`, `inline-database-board` (inline with a board view), `linked-view`, `linked-view-picker`, `inline-database-no-access` (member; `expected` the 404), `inline-database-trashed`, `block-menu-turn-into-database`. Run `npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep` (all projects: editor blocks changed). Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web,databases): inline databases, linked views, inline/page conversion and table to database"`

### Task 11: Person property row access

**Files:**
- Create: `worker/migrations/0018_row_access.sql`, `worker/src/databases/row-access.ts`, `worker/test/row-access.test.ts`, `e2e/database-row-access.spec.ts`
- Modify: Plan 4 people config (`shared/src/database/types.ts`, `schema.ts`: `row_access: 'view' | 'comment' | 'edit_content' | 'edit' | 'full' | null`, default `null`), `worker/src/databases/workspace-do.ts` + `rows.ts` + `schema-ops.ts` (keep `row_access` in step), `worker/src/databases/query.ts` (visibility and `RowOut.level`), `worker/src/acl/acl.ts` (`pageAccess`, `rankOnPageSql`), the FTS search visibility of MCP `search` (`worker/src/mcp/tools.ts` or its query module), `worker/src/pages/write.ts` (`purgeTrash` deletes `row_access` of purged rows), `worker/src/users/signups.ts` (rejecting an account deletes its rows), `web/src/database/PropertyMenu.tsx` (people: "Satır erişimi"), `web/src/share/ShareMenu.tsx` (a row lists "{property} alanındaki kişiler: {level}"), `worker/test/quota.test.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `AGENTS.md` (privacy rules: the row access source), spec §7, `e2e/sweep/screens.ts`

**Migration 0020:**

```sql
CREATE TABLE row_access (
  page_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('view','comment','edit_content','edit','full')),
  PRIMARY KEY (page_id, user_id)
) WITHOUT ROWID;
CREATE INDEX row_access_user ON row_access (user_id, page_id);
```

**Interfaces:**
- Consumes: Plan 4 schema ops, `writeValues`, `createRows`, `moveRows` (Task 2), restore and duplicate; `pageAccess`, `rankOnPageSql`, `rankOf`, `LEVELS`.
- Produces:
  - `rowAccessFor(schema: Schema, values: Record<string, unknown>): Map<string /* user */, Level>` — the highest `row_access` over the people properties that list the user.
  - Every DO write that changes a people property with `row_access`, or a `row_access` config, or deletes/retypes such a property, rewrites the affected rows' `row_access` in the same D1 batch (`DELETE … WHERE page_id IN (json_each)` + `INSERT … SELECT FROM json_each`). Setting or changing `row_access` needs `full` on the database (403 `forbidden` otherwise; it is sharing).
  - `pageAccess` / `rankOnPageSql`: for `kind = 'row'` the level is `max(ACL level, row_access level)`; a row with no ACL visibility but a grant is visible through the same function (no second rule). The DO's per-query visibility check adds `row_access` for the reader; `RowOut.level` reflects it. Search (MCP `search` FTS) includes granted rows. `/api/tree` is unchanged (rows are not in the tree); `/api/changes` is unchanged (O: row changes reach a grant-only reader through the row page, not the log).
  - Guests: a grant works for guests listed in the property (they reach the row by link or Inbox, Plan 6).
- Copy (tr O / en): property menu "Satır erişimi", "Bu alandaki kişilere satır sayfasında erişim ver", levels from `levels` (Plan 1), "Yok"; Share menu "“{property}” alanındaki kişiler" | "Row access" (N), "Give people in this property access to the page" (O), "None", "People in “{property}”" (O).

- [ ] **Step 1: Write the failing tests.**
  - `worker/test/row-access.test.ts`: `a member with view on the database gets edit on a row that lists them in Sorumlu (row_access edit)`; `a guest with no access opens a row that lists them, and nothing else in the database (404 on the database, its other rows and the tree)`; `removing a person from the property removes their access in the same write`; `turning row_access off removes every grant`; `deleting the property removes every grant`; `changing the property type away from people removes every grant`; `a viewer's level is the higher of the ACL and the grant, never lower`; `setting row_access needs full (edit → 403)`; `MCP search finds a granted row for the guest`; `restoring a database version rewrites grants from the restored values`; `the query of a view-level member shows level edit on their own rows only`; `quota: a value write with a granted people property writes ≤ 12 + 2 rows` (record).
  - `e2e/database-row-access.spec.ts`: `the owner sets Sorumlu row access to Düzenleyebilir; the member (view on Görevler) edits the Durum of a row assigned to them and cannot edit another row's`; `after removal from Sorumlu, the member's cells are read-only again within 2 s`.
- [ ] **Step 2: Run and see them fail.** `npm test -w worker -- row-access && npx playwright test --project database e2e/database-row-access.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Run the full worker suite after the `acl.ts` change: every privacy test must stay green.
- [ ] **Step 4: Run.** `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep` (screens `property-row-access`, `share-row-access`). Record `pageAccess` rows read before/after (target: + ≤ 1 per call) in spec §12. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): person property grants row access"`

### Task 12: Gallery view

**Files:**
- Create: `web/src/database/gallery/Gallery.tsx`, `web/src/database/gallery/gallery-layout.ts`, `web/src/database/gallery/gallery.css`
- Create tests: `web/test/gallery-layout.test.ts`, `e2e/database-gallery.spec.ts`
- Modify: `web/src/database/board/Card.tsx` (prop `layout: 'board' | 'gallery'`: the gallery card shows the preview on top, then the title (unless `show_title` is off) and the shown properties as stacked chips), `web/src/database/board/card-preview.ts` (no change of signature; gallery passes its own settings), `web/src/database/DatabaseView.tsx`, `web/src/database/views/LayoutMenu.tsx` (gallery section), `web/src/database/views/PropertiesPanel.tsx` (header "Kartlarda gösterilenler" for gallery and board), `web/src/theme.css` (gallery tokens: card min width 180 / 260 / 320 px by size, gap 16 px, card radius 8 px, preview height 60 % of the card width (O)), `web/test/contrast-lib.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (a gallery view "Galeri" on Görevler; three rows get a cover, one a files image)

**Interfaces:**
- Consumes: Task 1 `FullView.gallery` (`{ preview, files_property, size, fit_image, show_title }`), `defaultView('gallery')`; Task 3 `ViewStore` (rows, groups, `loadMore`, `load_limit`); Task 5 `windowOf` and `flatten` (rows of cards are the windowed items); Task 6 `Card`, `cardPreviewSrc`; Task 2 `RowMove` and `POST …/rows/move` (reorder; between group sections it carries `group`).
- Produces:
  - `gallery-layout.ts`: `columnsFor(width: number, size: 'small' | 'medium' | 'large'): number` — `max(1, floor((width + 16) / (min + 16)))` with min 180 / 260 / 320; `cardRows(items: Item[], columns: number): Item[][]` (a group header takes a whole row; cards fill rows of `columns`); `gridDrop(ids: string[], columns: number, over: { index: number; offsetX: number; width: number }, sorted: boolean): { after: string | null } | null` — the left half of a card drops before it, the right half after it; `sorted` → null.
  - Gallery: a responsive grid of `Card layout="gallery"`; the preview follows `gallery.preview` (`cover` page cover, `content` first blocks of the body, `files` the first image of `files_property` (null = the first files property), `none`); `fit_image` = contain vs cover; cards show the view's shown properties in `order` (a new gallery view shows only the title, as Notion); click opens by `open_in`; groups render as sections with collapsible headers (Task 5's header component); rows of cards are windowed with `windowOf` (fixed row height per size), so 3,000 rows keep ≤ 15 rows of cards in the DOM; infinite loading or "Daha fazla yükle" by `load_limit`.
  - Reorder (`edit_content`, unsorted view): pointer drag with a blue insertion bar, `⌘/Ctrl+Shift+←/→` moves a focused card (O); a sorted view refuses with Task 5's toast. Optimistic, rolled back with a toast on a refused answer.
  - Cards are focusable (`role="listitem"` in a `role="list"` per section; Enter opens, Space opens in peek).
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | view type | "Galeri" | "Gallery" (N) |
  | gallery layout | "Kart önizlemesi", "Yok", "Sayfa kapağı", "Sayfa içeriği", "Dosyalar ve medya: {property}", "Kart boyutu", "Küçük", "Orta", "Büyük", "Görseli sığdır", "Sayfa adını göster" | "Card preview", "None", "Page cover", "Page content", "Files & media: {property}", "Card size", "Small", "Medium", "Large", "Fit image", "Show page name" (N/O) |
  | properties | "Kartlarda gösterilenler", "Kartlarda gizli" | "Shown on cards", "Hidden on cards" (O) |
  | empty | "Bu galeride henüz sayfa yok." | "No pages in this gallery yet." (O) |
  | sorted | (Task 5) "Sıralama açıkken satırlar elle taşınamaz." | (Task 5) |

- [ ] **Step 1: Write the failing tests.**
  - `gallery-layout.test.ts`: `columnsFor(1000, 'medium') = 3; small = 5; large = 2; 150 px = 1`; `cardRows puts a group header on its own row and wraps 7 cards into 3 + 3 + 1`; `gridDrop on the right half of the third card returns after = that card`; `gridDrop on a sorted view returns null`.
  - `e2e/database-gallery.spec.ts`: `add a Galeri view: cards show the page content preview and the title only`; `switch the preview to Sayfa kapağı and to the files property; fit image keeps the whole picture`; `card size Büyük gives 2 columns at 1280 px, Küçük 5`; `show Durum and Tarih on cards from Properties`; `hide the page name`; `drag the fourth card before the first; reload keeps the order; the table view (no sort) shows the same order`; `a sorted gallery refuses the drag with the toast`; `group by Durum and drag a card into another section: its status changes`; `Büyük tablo as a gallery keeps at most 15 card rows in the DOM while scrolling`; `a member with view sees cards but cannot drag`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- gallery-layout && npx playwright test --project database e2e/database-gallery.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `gallery` (content previews), `gallery-cover`, `gallery-files-fit`, `gallery-small`, `gallery-large`, `gallery-no-title`, `gallery-grouped`, `gallery-layout-menu`, `gallery-empty`, `gallery-readonly` (member, view). Run `npm test && npm run build -w web && npx playwright test --project database && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): gallery view with card previews, sizes and drag to reorder"`

### Task 13: Calendar view

**Files:**
- Create: `shared/src/views/calendar.ts`, `web/src/database/calendar/Calendar.tsx`, `web/src/database/calendar/MonthGrid.tsx`, `web/src/database/calendar/WeekGrid.tsx`, `web/src/database/calendar/NoDateList.tsx`, `web/src/database/calendar/calendar-dnd.ts`, `web/src/database/calendar/calendar-keys.ts`, `web/src/database/calendar/calendar.css`
- Create tests: `shared/test/calendar.test.ts`, `shared/test/query-range.test.ts`, `worker/test/query-calendar.test.ts`, `web/test/calendar-dnd.test.ts`, `web/test/calendar-keys.test.ts`, `e2e/database-calendar.spec.ts`
- Modify: `shared/src/query/run.ts` + `shared/src/query/types.ts` (`range`, `no_date`), `shared/src/views/index.ts`, `worker/src/databases/query.ts`, `web/src/database/DatabaseView.tsx`, `web/src/database/views/LayoutMenu.tsx` (calendar section), `web/src/database/view-store.ts` (window queries), `web/src/theme.css` (calendar tokens: day cell min height 120 px month / full column week, event bar 22 px, today marker `--blue-text`), `web/test/contrast-lib.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (a calendar view "Takvim" on Görevler by Tarih, with single days, a 3-day range crossing a week, 5 rows on one day and 2 rows without a date)

**Interfaces:**
- Consumes: Task 1 `FullView.calendar` (`{ date_property: string | null; mode: 'month' | 'week'; show_weekends: boolean }`); Plan 4 `DateValue`, `QueryInput` (`tz`, `week_start`), `PATCH /api/pages/:id/properties` (date writes, `if_unchanged_since`), `formatDateValue`; Task 3 `ViewStore`, `addRow` with values; the signed-in person's Tercihler › hafta başlangıcı (`me.prefs.week_start`, default `monday`; Plan 1) and time zone (`me.prefs.time_zone`, else the browser's).
- Produces:
  - Query (`shared`, used by the DO): `QueryInput` gains `range?: { property: string; from: string; to: string }` (ISO dates, inclusive; rows whose date value — single day, or `start`…`end` — overlaps the window in the query's `tz`) and `no_date?: true` (only rows whose `property` is empty); `range` with a property that is not date-like (date, created_time, last_edited_time, formula with a date result) → `invalid_range`; a window over 62 days → `invalid_range`. The calendar asks for `page_size: 100` and follows the cursor up to 1,000 rows per window (more → "İlk 1.000 satır gösteriliyor").
  - `shared/src/views/calendar.ts`:
    - `monthGrid(year: number, month: number /* 1-12 */, weekStart: 'monday' | 'sunday'): string[][]` — 6 rows × 7 ISO dates, leading and trailing days from the neighbouring months;
    - `weekDays(anchor: string, weekStart): string[]` (7 dates);
    - `placeEvents(rows: { id: string; start: string; end: string }[], days: string[] /* one grid row */, maxLanes: number): { bars: { id: string; col: number; span: number; lane: number; cutStart: boolean; cutEnd: boolean }[]; more: Record<string /* day */, number> }` — longer events first, then `start`, then id; each event takes the lowest free lane across its span; events past `maxLanes` count in `more` for every day they cover;
    - `shiftDate(v: DateValue, days: number): DateValue` (start and end move together; time and `tz` kept);
    - `resizeDate(v: DateValue, edge: 'start' | 'end', day: string): DateValue` (a single day becomes a range; dragging past the other edge clamps to a one-day range; time of day kept);
    - `dayOf(v: DateValue, tz: string): { start: string; end: string }` (date-times converted to the viewer's calendar days).
  - Month view: the month title (`Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' })`), "Bugün", "‹ ›" (previous/next month; week mode: week), mode switch Ay/Hafta, weekday header from `weekStart`, `show_weekends` off hides Saturday and Sunday columns; each day cell shows its number (today circled), up to 3 lanes of event bars (title + icon; colour of the first select/status shown property, else gray) and "+{n} daha" opening a popover with the day's rows; "+" on hover creates a row with `{ [date_property]: { start: day, end: null, tz: null } }` (writable date property only) and opens it in `open_in`. Week view: 7 columns, all-day lanes without a lane limit, then events with a time listed in time order inside each day (no hour grid, O).
  - "Tarihsiz" panel: a toggle button in the calendar header with the count from a `no_date` query; the panel lists those rows; dragging one onto a day sets its date.
  - `calendar-dnd.ts`: `dropDay(drag: { id: string; value: DateValue | null; grabbedDay: string | null }, overDay: string): DateValue` (move keeps the grab offset: a 3-day event grabbed on its 2nd day dropped on Dec 10 starts Dec 9) and `resizeTo(value, edge, overDay)` = `resizeDate`. Writes go through `PATCH /api/pages/:id/properties` optimistically and roll back with a toast on refusal (`property_read_only`, `page_locked`, `forbidden`, `page_conflict`). A non-writable date property (created_time, last_edited_time, formula) or a reader below `edit_content` gets no drag handles and no "+".
  - Keyboard (`calendar-keys.ts`, O): the grid is `role="grid"` with one focusable day (roving `tabindex`, `aria-selected`, `aria-label` = the full date and "{n} sayfa"); `nextDay(day, key, mods, weekStart): string | null` — arrows ±1 day / ±7 days, Home/End week start/end, PageUp/PageDown previous/next month (week mode: week), `t` today; Enter on a day focuses its first event, Shift+Enter or `n` creates a row on that day; on a focused event Enter opens it, `⌘/Ctrl+Shift+←/→/↑/↓` moves it by 1 / 7 days, `⌘/Ctrl+Alt+→/←` extends/shrinks its end by a day; Esc returns to the day.
  - Settings (Layout menu, `edit`): "Takvimi şuna göre göster" (date-like properties; a database without one offers "Tarih alanı ekle", which adds a date property through Plan 4's schema op), Ay/Hafta default mode, "Hafta sonlarını göster".
- New error code: `invalid_range` 400 "Takvim aralığı geçersiz."
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | view type | "Takvim" | "Calendar" (N) |
  | settings | "Takvimi şuna göre göster", "Tarih alanı ekle", "Hafta sonlarını göster", "Varsayılan görünüm", "Ay", "Hafta" | "Show calendar by", "Add a date property" (O), "Show weekends", "Default view" (O), "Month", "Week" (N) |
  | header | "Bugün", "Önceki ay", "Sonraki ay", "Önceki hafta", "Sonraki hafta" | "Today", "Previous month", "Next month", "Previous week", "Next week" (N/O) |
  | day | "+{n} daha", "Yeni sayfa", "{n} sayfa" | "+{n} more" (N), "New page", "{n} pages" (O) |
  | no date | "Tarihsiz", "Tarihsiz sayfa yok.", "Bir güne sürükleyerek tarih verin." | "No date" (N), "No pages without a date.", "Drag onto a day to give it a date." (O) |
  | states | "Takvim için bir tarih alanı seçin.", "İlk 1.000 satır gösteriliyor.", "Bu tarih alanı otomatik; sayfalar sürüklenemez." | "Choose a date property for the calendar.", "Showing the first 1,000 rows.", "This date property is automatic; pages can’t be dragged." (O) |
  | drag refused | "Tarih değiştirilemedi: {reason}" | "Couldn’t change the date: {reason}" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/calendar.test.ts`: `monthGrid(2026, 12, 'monday') starts on 2026-11-30 and ends on 2027-01-10`; `monthGrid(2026, 12, 'sunday') starts on 2026-11-29`; `weekDays('2026-12-03', 'sunday')` = Nov 29 … Dec 5; `placeEvents puts a 3-day event in lane 0 and a same-day event in lane 1`; `a 4th overlapping event with maxLanes 3 counts in more for each day it covers`; `an event crossing the week edge is cut with cutEnd and continues next row with cutStart`; `shiftDate moves a range and keeps its 14:00 time and tz`; `resizeDate end before start clamps to one day`; `dayOf of 2026-11-30T22:30 UTC in Europe/Istanbul is 2026-12-01`.
  - `shared/test/query-range.test.ts`: `range Dec 1–7 returns a single-day row on Dec 3, a range Nov 28–Dec 2, and not one on Dec 8`; `no_date returns only rows with an empty Tarih`; `a range on a text property → invalid_range`; `a 63-day window → invalid_range`.
  - `worker/test/query-calendar.test.ts`: `a calendar window query over 500 rows reads ≤ 30 rows warm` (record); `range follows the viewer's tz`.
  - `calendar-dnd.test.ts`: `dropping a 3-day event grabbed on its second day keeps the offset`; `dropping a no-date row sets a single day`; `resize end over three days makes a range`.
  - `calendar-keys.test.ts`: `ArrowRight from Saturday goes to Sunday of the next row (monday start)`; `PageDown goes to the same day next month, clamped to its last day`; `Home goes to the week start for sunday start`.
  - `e2e/database-calendar.spec.ts`: `add a Takvim view by Tarih: Dec 2026 shows the seeded events on their days with a Monday first column`; `the owner switches Tercihler › hafta başlangıcı to Sunday and the grid starts on Sunday`; `"Bugün" and ‹ › navigate months`; `drag an event from Dec 3 to Dec 10: the table shows Dec 10 and the member sees it within 2 s`; `drag the end of an event to make a 3-day range`; `"+" on Dec 15 creates a row dated Dec 15 and opens it`; `a day with 5 events shows 3 and "+2 daha", which lists all 5`; `Tarihsiz lists 2 rows; dragging one onto Dec 20 dates it`; `week mode shows the 7 days of the current week`; `keyboard: arrows move the focused day, Shift+Enter creates a row there, Ctrl+Shift+ArrowRight moves a focused event one day`; `a calendar by Oluşturulma zamanı has no drag handles and no "+"`; `a viewer sees events without handles`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- calendar query-range && npm test -w worker -- query-calendar && npm test -w web -- calendar-dnd calendar-keys && npx playwright test --project database e2e/database-calendar.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The month grid and lanes are computed from the query's rows on every answer; queries cover the visible grid (6 weeks or 7 days) and are re-sent on navigation, notices and drops.
- [ ] **Step 4: Measure, add Sweep screens and run.** `node worker/bench/db-cpu.mjs` gains a calendar window query on 3,000 rows (DO median ≤ 100 ms; record in spec §12). Screens: `calendar-month`, `calendar-month-sunday` (the sweep person with `week_start: sunday`), `calendar-week`, `calendar-overflow` (the "+2 daha" popover open), `calendar-no-date` (panel open), `calendar-no-weekends`, `calendar-no-date-property` (prompt), `calendar-settings`, `calendar-keyboard-focus`, `calendar-readonly` (member, view). Run `npm test && npm run build -w web && npx playwright test --project database && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): calendar view with month and week grids, date drag and resize, and a no-date list"`

### Task 14: Go live (controller)

No code. After the final whole-branch review:

1. PR into `main`; merge when CI (test, e2e, sweep, secrets) is green. Workers Builds applies D1 migrations 0019 and 0020 (`wrangler d1 migrations apply DB --remote` if not). No DO migration (no new class).
2. Run the full sweep matrix locally (`npm run sweep`): 0 findings.
3. Live smoke with owner, member and one AI token: add a board, a list, a gallery, a calendar, a chart and a form view to a database; drag a gallery card to reorder; in the calendar drag an event to another day, stretch it into a range, use "+" on a day, "+N daha" and the Tarihsiz list, and check the week start follows Tercihler; rename, duplicate, reorder, delete tabs; an advanced filter saved for everyone and a member's personal draft; group by status with a hidden group; bottom sums; drag a card across columns in two browsers; open rows in side, center and full peek and step with ⌘/Ctrl+Shift+J/K; pin properties in the row layout; lock and unlock; an inline database and a linked view on a page; turn a simple table into a database; submit the form as the member; give a person property row access and check the member's level; MCP `fetch` of the page shows the `<database>` tags.
4. `wrangler tail` `cpuTime` of `PATCH …/views`, `POST …/query` (search + calculations + `per_group`), `POST …/rows/move`, `POST …/forms/:viewId/responses`, `/api/linked-views/*`, `PATCH …/layout`, `POST …/placement`, a calendar window query (`range`), and the DO's `query`/`moveRows`: every Worker invocation < 10 ms; record medians and maxima in spec §12 next to the bench numbers.
5. After a day: D1 rows read per opened view (warm vs cold), rows written per view op, move and form submission, DO requests and WebSocket messages (one socket per database per client); compare with spec §12's estimate and record. If view opens push D1 reads past 30 % of 5 M a day, open a follow-up (persist the DO cache in DO SQLite, Plan 4 note).
6. Update the specs for the rulings (P5-R1 … R5):
   - spec §16: Plan 5 = "Görünümler (tablo, pano, liste, galeri, takvim, grafik, form, bağlı görünümler)"; Aşama 2 list without galeri and takvim; Plan 6 "şablonlar" names database templates too;
   - spec §6 Veritabanı and §4 view shape: `type` = table|board|list|gallery|calendar|chart|form (Aşama 2: timeline|map|feed|dashboard); `linked_views`, `databases.inline`, `databases.layout`, `row_access`; §7 the person-property row grant;
   - parity §2.11: Galeri → 1 / 5, Takvim → 1 / 5, Zaman çizelgesi and bağımlılık okları stay 2 / 10+; §2.15 database template rows → 6; §2.9 settings menu row notes automations as Aşama 2; §2.10 Kişi row access → 5; §2.3 "Satır düzeyinde erişim kuralları" stays 2 with a note on the Plan 5 person grant; §3.3 the measured table, board and gallery values or "ölçülemedi".
