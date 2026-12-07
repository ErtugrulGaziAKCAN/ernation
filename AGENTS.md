# AGENTS.md — developing ErNation with an AI agent

ErNation is a free, team-only Notion clone: a Cloudflare Worker (Hono) on the free plan with D1, a React web app served as the Worker's static assets, and later an Electron shell. This file is for AI agents (Claude Code, Codex, Cursor, …) that change this repository. To *use* ErNation from an AI (the MCP connector), see [docs/AI-KULLANIM.md](docs/AI-KULLANIM.md).

Conversation with the owner is in Turkish; code, comments, commit messages and this file are in English.

## Where things are

| Path | What |
|---|---|
| `shared/src` | Code both sides use: error table (`errors.ts`), permission levels, position keys, Turkish search folding, KDF |
| `worker/src` | The Worker: `auth/` (sessions, Google, passwords, invites, `ern_` access tokens), `acl/` (permission engine, teamspaces, sharing), `pages/` (tree reads, writes), `users/`, `changes.ts` (ordered change log), `content/` (page bodies over REST and MCP: read the D1 copy, write through the page room), `mcp/` (MCP connector tools and its guide `instructions.md`), `oauth/` (OAuth provider, consent page, connected apps) |
| `worker/src/rooms` | `PageRoom` Durable Object, one per page (`page-room.ts`: live Yjs room on y-partyserver, state in DO SQLite chunks, D1 copy and version snapshots), `schedule.ts` (when the D1 copy and the snapshot are due), `flush.ts` (the D1 copy statement), `timing.ts` (production timing; e2e overrides via `.dev.vars`), `purge.ts` (cron: empty the rooms of purged pages) |
| `worker/src/files` | `Files` Durable Object (`files-do.ts`: bytes in 1 MB DO SQLite chunks, split over up to 8 shards because a SQLite DO holds 1 GB on the Free plan; `files.shard` / `file_shards` in D1 say where, shard 0 is the original `idFromName('files')` object; never read or write a file without its row's shard), `routes.ts` (`POST /api/files` upload with the quota reserved in D1, `POST /api/files/copy` a copy under another page for blocks, icons and covers carried there, `GET /api/files/:pageId/:fileId` with ranges and safe serving headers; HEAD answers from the D1 row), `link-preview.ts` (`GET /api/link-preview`, with the private-address guard `refusedHost`) |
| `worker/src/databases` | Databases (Plan 4): the `Workspace` Durable Object (`workspace-do.ts`, one instance, `workspace(env)` in `stub.ts`; every database write runs inside its `lock`), its in-memory cache kept fresh by `databases.version` / `pages.dbv` (`cache.ts`, `ensure`), schema operations (`schema-ops.ts`: up to 20 ops per call, one D1 read batch and one write batch, two-way relation partners, value conversion, formula renames across databases, view cleanup), REST (`routes.ts`: `POST /api/databases`, `GET /api/databases/:id`, `PATCH /api/databases/:id/schema`, `PATCH /api/databases/:id/views`), view sets and linked views (`views.ts`: the DO's view writes and the hidden-id masking SQL; `linked.ts`: `/api/linked-views`; the view model is `shared/src/views`), queries (`query.ts`: masking, search, calculations, per-group paging, `link` views) and row moves (`moves.ts`: `POST /api/databases/:id/rows/move`), MCP `query` mode `sql` (`sql.ts`: the Workspace DO snapshots the caller's visible rows inside its lock, builds the SQLite tables after it and calls the caller's `SqlRunner` DO in the `ernation-sql` Worker (`worker/src/sql`, below), which keeps built tables by key), DO answers as `DbResult` (`result.ts`, `unwrap`) |
| `shared/src/database`, `shared/src/formula`, `shared/src/query`, `shared/src/views` | The database engine, pure TypeScript for the DO, the Worker and the browser: property model, values, conversion, display, rollups (`database`); Notion Formulas 2.0 parser, type checker, evaluator and functions (`formula`); filters, sorts, groups, sub-item scopes, in-view search, calculations, group settings and group moves (`query`); the view model: types, defaults, validation, view ops, pruning and hidden-id masking (`views`) |
| `worker/src/import` | The Notion import (Plan 8): `door.ts` (the owner-only run, `eri_` import keys stored as SHA-256 like access tokens, `requireRunItems`: the key reaches only the run's `import_items`), `lock.ts` (the scoped import lock: `pages.import_run` makes a page, database or row read-only until the run closes), `routes.ts` (`/api/import/*`: runs, keys, status, close, `POST /api/import/batch`, `POST /api/import/file` (multipart, once per page and source key), settle, and the key's read-back `values` and `manifest`), `apply.ts` (the import records of a batch applied by `Workspace.importBatch`: one read and one write batch, `json_each` parameters, the only writer that skips the lock; a writer of Plan 6's page state like `pages/write.ts`; changed bodies through `PageRoom.importContent` and comment threads through `threadOp` mode `import`, Task 4), `settle.ts` (`Workspace.importSettle`: formulas and rollups of the run's rows in capped, resumable steps; `importValues`). The record types and batch limits are `shared/src/import`. Its tables `import_runs`, `import_keys`, `import_items`, `import_files` (migrations 0033, 0035) are ordinary D1 tables a backup reads with the rest |
| `worker/migrations` | D1 migrations, numbered; never edit an applied one, add a new file. Numbers may reach production out of order (Plan 8's 0033–0035 apply after Plan 7's 0037/0038; `d1 migrations apply` takes every unapplied file by name), while fresh databases apply them in number order: a migration must never depend on a higher-numbered sibling (docs/KURULUM.md §1) |
| `worker/wrangler.jsonc` › `migrations` | Durable Object migrations: tag `v1` creates `PageRoom` and `Files`, tag `v2` creates `Workspace` (SQLite-backed, `new_sqlite_classes`; the free plan has no other kind). A new class needs a new tag (`v3`, …); never edit or reorder an applied tag. `wrangler deploy` applies them |
| `worker/wrangler.sql.jsonc`, `worker/src/sql` | The separate Worker `ernation-sql` (P7-R110): MCP `query` mode `sql`'s `SqlRunner` DO in its own script, so sql.js never shares an isolate with the Workspace DO. The main Worker binds it as `SQL_RUNNER` with `script_name`; its own DO tag `v1` creates `SqlRunner`. It has its **own** Workers Builds project (deploy command `npx wrangler deploy --config worker/wrangler.sql.jsonc`); the `ernation` project deploys only migrations and the main Worker, since Builds pins wrangler to the connected Worker's name and tag (P7-R113). On the first go-live the owner deploys `ernation-sql` by hand before Plan 7 reaches `main` (docs/KURULUM.md §4–5); `npm run deploy` does both in order for a manual deploy; `npm run dev` runs both. `runner.ts` (sql.js under VM-step, fuel, memory and size budgets), `shared.ts` (caps and table format, the only part the main Worker imports), generated `metered.wasm`, `glue.js`, `progress.wasm`, `function.wasm` (`node worker/scripts/sql-meter.mjs`; `npm test -w worker` checks them with `--check`: rerun after any sql.js upgrade and re-measure `sqlLayout`). Tests run it as an auxiliary Miniflare worker (`worker/vitest.config.ts`) built from `worker/test/sql-entry.ts`, a test-only subclass that adds the `diagnostics`/`configure` RPCs; the deployed class has only `run`. **Change the runner compatibly:** `ernation-sql` deploys first, so a new runner meets the previous main Worker (for the deploy window, or longer if the main deploy fails). `run` takes `{ v, keys, tables, sql, params }` with `v` = `SQL_RPC_VERSION` (`src/sql/shared.ts`); keep accepting the previous call shape, table text and caps, and raise `SQL_RPC_VERSION` only for a change that cannot be compatible (the runner then answers `sql_unavailable` 503 until both are deployed). One Workspace DO serves at most 2 SQL calls at once (`SQL_MAX_IN_FLIGHT`; more: 429 `sql_busy`) |
| `worker/test` | Worker tests (vitest + `@cloudflare/vitest-pool-workers`, real D1/KV and Durable Objects in workerd; `runInDurableObject` reaches a room's instance) |
| `web/src` | React app; `i18n/tr.ts` + `i18n/en.ts`, `theme.css` (design tokens) |
| `web/test` | Web unit tests (i18n shape, contrast, models) |
| `e2e/` | Playwright against `wrangler dev` with a fresh local D1 |
| `integrations/claude-plugin`, `.claude-plugin/marketplace.json` | Claude Code plugin: the connector + the `ernation` skill |
| `desktop/` | Electron shell (its own npm package, CommonJS, not an npm workspace): `src/` (main process, `updates.js` updater, URL rules), `test/` (`node --test`), `build/` (icons), `scripts/` (`release.sh` = `release-check.sh` + `release-build.sh mac|win` + `release-publish.sh`, `next-version.mjs`) |
| `docs/superpowers/specs/2026-11-29-ernation-design.md` | The design spec (the source of truth; read the section you touch) |
| `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` | Notion parity list and visual design values |
| `docs/superpowers/plans/` | Implementation plans and tasks |
| `docs/KURULUM.md` | Deployment (Turkish) |

## Commands

```sh
npm ci                      # Node 22 (.nvmrc)
npm test                    # every workspace's unit tests (shared, worker, web)
npm run typecheck           # tsc for worker and web
npm test -w worker -- room  # one worker suite by file name (here the page room: room.test.ts, room-schedule.test.ts)
npm run build -w web        # the web bundle (wrangler also runs it before dev/deploy)
npm run e2e                 # Playwright: builds web, starts wrangler dev on a fresh local D1, runs e2e/*.spec.ts
npm run sweep               # the app-wide UI sweep: every screen × light/dark × tr/en × 3 sizes → e2e/.sweep/index.html
npm run dev                 # wrangler dev for manual checks
npm ci --prefix desktop     # the desktop shell has its own lockfile
npm test --prefix desktop   # desktop unit tests (node --test)
npm start --prefix desktop  # run the shell (ERNATION_URL=http://localhost:8787 for a local Worker)
npm run dist:mac --prefix desktop   # / dist:win: local unsigned builds into desktop/dist
sh desktop/scripts/release.sh --dry-run   # prints the next version and asset names; CI publishes on push to main under desktop/
```

Before every commit: `npm test`, `npm run typecheck`, `npm run build -w web` and `npm run e2e` must pass. The e2e run fails on any console error or any HTTP answer ≥ 400 that a spec did not list as expected (`createWatch` in `e2e/helpers.ts`): add a narrow allow-list entry only for an answer the test provokes on purpose. When the app-wide UI sweep exists (`npm run sweep`, Plan 1 Task 18), run it for UI changes and add new screens to `e2e/sweep/screens.ts`.

Work test-first: write the failing test, run it and see it fail for the right reason, then implement.

## Hard constraints

- **Public repository.** No secret, password, token, API key, personal data or real email in code, tests, fixtures, docs or commits. Test values are obviously fake (`*.test` domains, `test-bootstrap`). A gitleaks scan runs on every push. Secrets live in Worker secrets and `.dev.vars` (git-ignored).
- **Cost 0.** Cloudflare free plan only; never anything that needs a card (no R2, no Cloudflare Access, no paid add-ons).
- **CPU: 10 ms per request.** Batch every D1 call of a request with `db.batch` (each D1 round trip costs about 1 ms CPU). Do not parse or re-encode big JSON in the Worker: let D1 build JSON (`json_object`, `json_group_array`) and join strings.
- **D1 quota** (5 M rows read, 100 k rows written a day): reads must grow with what the caller sees, not with the workspace. Measure new queries with `countingDb` (`worker/test/helpers.ts`) and keep the numbers in spec §12. KV (`OAUTH_KV`) allows 1,000 writes a day: never write KV on a hot path (unauthenticated `/register` is capped per address and per day for this reason). For MCP tools, measure Worker CPU with `node worker/bench/mcp-cpu.mjs` (workerd does not report CPU locally).
- **Dependencies:** exact versions only (no `^`/`~`), and each version at least 14 days old when you add it. Check `npm view <pkg> time`.
- **Ids:** new ids are lowercase UUID v4; Notion-imported ids keep their version. Sessions, tokens and passwords follow `.superpowers/sdd/2026-11-29-ernation-01-foundation/global-constraints.md`.

## Privacy rules (Review Focus 1)

- A private page and everything under it is visible only to its owner unless the owner shares it with specific people; the workspace owner is no exception.
- An invisible page is `404 page_not_found` everywhere (tree, change log, search, tabs, errors, MCP tools), never `403`. Never put a hidden page's id or title in a response, an error or a log line a user can read; mask parent and space ids the caller may not know (see `pages/tree.ts`).
- Reuse the permission engine (`acl/acl.ts`: `pageAccess`, `checkLevel`, `requireLevel`, `levelFrom`, `myAclsSql`, `pageSeenSql`, `pageRankInSql`, `rankOnPageSql`, `aclRankSql`, `rowGrantAppliesSql`, `rowGrantApplies`, `rowGrantRankSql`, `hasFullSql`); never write a second visibility rule. Every write is guarded in SQL by the same rule the read used.
- **Row access (Plan 5b):** a database row's level also comes from `row_access` (`r:<row>` in `myAclsSql`); test any page-set query with `pageSeenSql` / `pageRankInSql`, never `acl_id IN my_acl`; `hasFullSql` and the trash/purge guards stay ACL-only. A route that pairs a TypeScript check with `hasFullSql` or an ACL-only guard (sharing, invites, moves, trash, restore, purge) checks `PageAccess.aclLevel`, so its answer and the SQL guard agree.
- **The import lock (Plan 8, P8-R2):** while the Notion import run is open, pages, databases and rows it made (`pages.import_run`) are read-only; everything else stays writable. Every new write path goes through `requireLive`/`checkLevel` (409 `import_locked` above `view`; `rankOnPageSql`/`hasFullSql` cap such a page at `view` in SQL), the Workspace DO's `guardWritable` (or an `isImportLocked` check on its access row before the rank check), or `checkRoomAccess`; `worker/test/import-census.test.ts` walks every route and DO write method and fails otherwise. A per-ACL rank over rows that are not pages uses `aclRankSql`.
- Agents (an `ern_` access token or an OAuth connection: `isAgent(me)`) cannot mint or revoke credentials, invite, reset passwords, change roles or workspace settings, or create/change/archive teamspaces or their members (R11/R12). A new route that manages people, credentials or settings starts with an `isAgent` check and a test. Every write lands in the change log through `insertChangesSql(select, me)` / `changeRows(db, me, …)`; the writer is a required argument, so an agent's rows always carry `changes.via`.

## UI rules

- Every UI string exists in both `web/src/i18n/tr.ts` (which sets the shape) and `web/src/i18n/en.ts`; a new server error code goes into `shared/src/errors.ts` (Turkish) and `en.ts` `errors` (English). `web/test/i18n.test.ts` checks the shapes match.
- Colours, sizes and spacing come from CSS variables in `web/src/theme.css` (values from the parity spec's "Görsel tasarım değerleri"); never hard-code a colour in a component. Text must pass WCAG 2.1 AA in light and dark (`web/test/contrast.test.ts`; add new foreground/background pairs to `web/test/contrast-lib.ts`).
- **Phone layout.** One breakpoint: `web/src/ui/viewport.ts` (`PHONE_QUERY` `(max-width: 767px)` for layout, `TOUCH_QUERY` for touch affordances). CSS writes the literal query, in one `/* ---------- Phone (≤ 767 px) ---------- */` section at the end of each file; `web/test/phone-breakpoint.test.ts` fails on any other phone-range `max-width`. Desktop (≥ 768 px) and the Electron app (`minWidth: 900`) must look exactly as before; phone specs are `e2e/phone-*.spec.ts` (project `phone`).
- The look follows Notion, but never Notion's name, logo, icons or code. Icons are Lucide; fonts are openly licensed.

## The editor schema version

Rooms refuse editors older than the page schema (P6-R77). y-prosemirror deletes every node or mark the editor's schema does not know from the shared document, and that deletion syncs to everyone, so a browser tab or desktop window still running an older bundle would erase new blocks and marks for the whole team. The web editor sends `EDITOR_SCHEMA_VERSION` (`shared/src/blocks/spec.ts`) in the room URL (`?schema=`). The route refuses an upgrade without one (`426 client_update_required`), and the room closes a connection below the version with `4426 'update'` before it reads any message. On 4426 the client reloads for the new bundle, at most once a minute (`web/src/editor/update-reload.ts`), and shows the update notice. The desktop app loads the same bundle from the server, so a reload updates it too.

**Raise `EDITOR_SCHEMA_VERSION` whenever the editor schema gains or changes a node or mark** (a block type, an inline content type, a style, a mark from an extension such as comments), in the same change. Then update the pin in `web/test/editor-schema.test.ts`, which fails when the editor's nodes or marks change without a new version.

Device copies (IndexedDB, `page/unsynced.ts` `localCopyName`) carry the version in their name (`ern-v<N>-page-…`), so a newer editor never shares a copy with an older one (P6-R79). A copy an older version wrote is **never merged** into a room or a live document (P6-R80): an older editor deletes what it cannot show, and part of such a change leaves blocks a newer editor deletes whole. If the page's unsynced mark names it, it is kept read-only for recovery (`keepForRecovery`; the page shows a notice that opens `editor/LegacyCopyView.tsx`, which renders it from its own Y.Doc; "Sil" deletes it with the mark); otherwise it is deleted unread. Rooms never broadcast to a connection without the current version. The 4400 backoff (`shared/src/rooms/refusals.ts`) ends only after the room accepted a write or a socket stayed open 10 s, never on a sync reply.

**Roll forward, never roll back the Worker** once content of a newer schema exists (comments, buttons): the older bundle it serves would strip that content.

## Reading the tree

`GET /api/tree` returns pages **unsorted** (D1 builds the JSON without an `ORDER BY`, to keep the request inside its CPU budget). Every consumer — the web sidebar, the MCP tools, Atlas — sorts siblings by `position` itself (fractional keys compared as plain strings, `id` breaking a tie, as `web/src/shell/tree-model.ts` does). Do not add a sort to the tree query; the MCP tools that list pages (`fetch` children, `get-teamspace` pages) sort in SQL because they read a bounded slice.

## The MCP connector

`/mcp` (Streamable HTTP, stateless, `agents` `createMcpHandler` + `@modelcontextprotocol/server`) accepts OAuth access tokens (`@cloudflare/workers-oauth-provider`, consent page `/authorize`) and `ern_` access tokens. When a plan adds a capability, add its tool in `worker/src/mcp/tools.ts` (calling the same function the REST route calls), a test in `worker/test/mcp.test.ts` (permissions, hidden pages, rows read), update the guide `worker/src/mcp/instructions.md`, the tool table in `docs/AI-KULLANIM.md` and the plugin skill `integrations/claude-plugin/skills/ernation/SKILL.md`. Validate the plugin with `claude plugin validate .` and `claude plugin validate integrations/claude-plugin`.

## Commits

- Conventional, short, imperative: `feat(mcp): …`, `fix(pages): …`, `perf(sync): …`, `test(e2e): …`, `docs(plan): …`, `refactor(i18n): …`. Use the message a plan task gives.
- End with the co-author line the session gives you (for Claude: `Co-Authored-By: Claude …`).
- Small, focused commits; never commit generated output (`web/dist`, `.wrangler`, `e2e/.state`, `e2e/.results`, `e2e/.sweep`) or `.dev.vars`.
- Push when the task or the owner says so; CI (`.github/workflows/ci.yml`: `test` = typecheck, tests, build; `e2e`; `sweep` = the reduced UI sweep; `secrets` = gitleaks) must be green. All four are required checks on `main` (branch protection, docs/KURULUM.md §6); the full sweep matrix runs nightly and is not a merge gate. `e2e` and `sweep` run in parallel shards (`e2e (i/4)`: `--shard`, every shard runs the shell → … → signup chain and a quarter of the editor and database files; `sweep (i/4)`: `SWEEP_SLICE`, every cell and every 4th screen); the jobs named `e2e` and `sweep` pass only when all their shards passed, and `sweep` merges the shards' summary pages into one. A new e2e project depends on `signup` so it is sharded, not chained.
