# ErNation Plan 9 — Yedek ve kurtarma Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-01-ernation-09-backup.md`. Execution method: **subagent-driven** (Task 0 checks the names this plan consumes, Tasks 1–3 fix the Worker's backup contract, Tasks 4–6 build the tool against it; a shipped mistake here is found only on the day a restore is needed).

**Starts after Plans 5–8.** The backup must cover their tables and state: Plan 5 views, Plan 6 comment threads, `notifications`, `page_links`, the room-local `refs` and the masked export, Plan 7 `block_index`, `file_uploads`, `/v1` and DO tag `v3`, Plan 8 `import_*` tables, `env.staging` and `startLocalWorker`. Task 0 runs on `origin/main` after Plan 8 has merged.

**Goal:** No ErNation data is lost and nothing costs money: D1 Time Travel covers the last 7 days, an encrypted nightly backup of every D1 row, every file and every lagging room state lands outside Cloudflare in a private GitHub repository, a tested restore rebuilds the workspace on a fresh target with a zero-difference check report, the owner is told when backups or drills go stale, and the owner can export every page they can open as Markdown + CSV + files.

**Architecture:**
- The Worker gets a read-only **backup door** (`/api/backup/*`, `Authorization: Bearer erb_…`, key hash in a Worker secret, checked per route). D1 builds every answer as one JSON string (≤ 500 rows and ≤ 1,500,000 UTF-8 bytes, keyset by the table's paging key), so the Worker only passes text through (10 ms CPU). Big cells travel in hex pieces of 500,000 source bytes; files stream from their `Files` shard; room state streams from `PageRoom` only for pages whose D1 copy lags (too large, unreadable or retrying).
- `tools/backup` (Node CLI, npm workspace) runs nightly in **GitHub Actions of a private repository** (`<yedek-deposu>`), checks out this public repo at a pinned SHA, dumps through the door, packs with `tar`/`gzip`, encrypts with the **`age` CLI** to the owner's public keys, and stores assets as **GitHub release assets** of the private repo: a full copy of the small tables plus each segment table's live ids each night, append-only parts for `changes` (one chain per change-log epoch), and deduplicated parts (by id + `at`) for `history` and by id for files. A plain manifest (ids, sizes, hashes, counts, migration hashes; no content) is written last.
- Restore goes through **restore-mode routes** on a target with `RESTORE_MODE=on` (local `wrangler dev`, staging, or a disaster D1): the target is migrated to exactly the backup's migrations, triggers are set aside, rows are inserted with `ON CONFLICT DO NOTHING` from the same JSON the dump produced (bound as one parameter, never parsed by the Worker), files and room states are streamed back, `close` restores the triggers, rebuilds the FTS index, recounts files, sets fresh epochs and resets the Workspace DO, then the remaining migrations run and `check` re-dumps the target and compares it with the manifest.
- Time Travel safety: `meta.rooms_epoch` with a guard statement at the head of every room-originated D1 batch, epoch-named device copies, a `MAINTENANCE` Worker secret that stops every writer (HTTP, MCP, cron, rooms, Workspace DO alarms), and `Workspace.resetAfterRewind()`.

**Tech Stack:** Existing: Hono 4.13.18, D1, Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, zod 4.6.7, React 19.1.10, Playwright 1.65.1, Node 22, `tsx` (added by Plan 8), Plan 6 `shared/src/io` (`zipParts`, `toCsv`, `safeName`, `exportBlocks`, `runExport`). New, outside npm: `age` CLI **v1.2.1** (or the newest release ≥ 14 days old at dispatch; downloaded with a pinned SHA-256 like gitleaks in `ci.yml`), `tar`, `gzip`, GitHub REST API (releases). No new npm dependency.

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md`: §2 (no R2, DO 5 GB, D1 500 MB, public repo), §3 (cron), §4 (`history`, files, rooms, purge), §7 ("yedeklerde bulunur"), §9 (rooms), §12 (quotas), **§13**, §14, §16, §17.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §2.17 "Yedekten geri yükleme", §2.19 "Tüm çalışma alanını dışa aktarma" (Plan 9 rows).
- Facts: `.superpowers/sdd/plan9-facts.md`. Rulings carried: P5-R6 (migration numbers), P6-R1 (whole-workspace export is Plan 9), P7-R5/P8-R7 (user-approved steps go to the morning summary), P4-R85 (the private repo's name stays out of public files), P9-R1…R4 and the pre-flight rulings P9-R5…R53 (F1–F49). Interfaces from earlier plans, each checked by Task 0: Plan 3 `PageRoom` and the sharded `Files` (`filesStub(env, shard)`), Plan 4 `Workspace` DO (`snapshot_due`, `snapshot_last`, `duplicate_log`, `purge_cleanup`, `reconcile`), Plan 6 Task 3 threads + `notifications` (0023), Task 7 Inbox, Task 9 export (`myAclsSql`/`rankOnPageSql`, masked `exportCsv`), Plan 7 `block_index`, `file_uploads`, Plan 8 `env.staging`, `startLocalWorker()`, `import_*`, `tools/migrate` workspace layout.

## Destination decision (stated up front)

| | Private GitHub repo, release assets (chosen) | Public `ernation` repo | Owner's Mac via the desktop app | Google Drive | Cloudflare (R2/DO/KV) |
|---|---|---|---|---|---|
| Cost | free: runs ≈ 230 min/month of ≈ 2,000 included; storage unlimited (< 2 GiB per file, ≤ 1,000 files per release) | free | free | free 15 GB | R2 needs a card; DO 5 GB is shared with files' 4 GiB; KV 1 GB |
| Runs when nobody is at a computer | yes | yes | no (Mac asleep) | yes | yes |
| Logs/artifacts private | yes | **no**, logs and artifacts are public | yes | yes | yes |
| Survives loss of the Cloudflare account | yes | yes | yes | yes | **no** |
| Setup | one repo, two secrets/variables | none | none | OAuth app + refresh token | — |

Chosen: **a private repo `<yedek-deposu>` + `age` encryption** (two recipients: the owner's Mac key and a paper recovery key). Its owner/name is recorded only in `HANDOFF-local.md` and the private repo itself (P4-R85); public files write `<yedek-deposu>`. Second copy: `tools/backup mirror` to the Mac (or an external disk), run by the user when they like. Nothing is ever written to the public repo, its logs or its artifacts.

## Global Constraints

**Carried over**
- Public repo: no data, no keys, no Chairman schema; fixtures invented. Backup tool output (stdout, logs, reports, manifest) holds only ids, counts, sizes, durations, hashes and error codes, never a cell value, title, email or file name.
- The private backup repo's owner/name never appears in a public file (plan, `docs/YEDEK.md`, `docs/KURULUM.md`, workflow templates, comments, tests): write `<yedek-deposu>`; code takes it from `--store github:<repo>`, `ERNATION_BACKUP_REPO` or `${{ github.repository }}` (F26).
- Every new error has a stable `code` in `shared/src/errors.ts` (Turkish) and English in `web/src/i18n/en.ts`; UI strings in `tr` and `en`; new screens in `e2e/sweep/screens.ts`; contrast pairs in `web/test/contrast-lib.ts`. Each task ends with `npm run typecheck && npm test` green; web tasks also `npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep`.
- Tests that need the `age` CLI skip with a printed reason when `age` is missing, unless `REQUIRE_AGE=1`; CI's `test` and `backup-e2e` jobs set `REQUIRE_AGE=1` (F44).
- Migrations (F1): **`0031_room_epoch.sql`** (Task 2) and **`0032_backup_runs.sql`** (Task 3), after 0019 (Plan 5), 0020, 0021 (PR #8), 0022–0025 (Plan 6), 0026–0029 (Plan 7) and 0030 (Plan 8). Shift both by one for each Plan 5b or other migration merged first. Task 0 and the dispatch of Tasks 2 and 3 re-check `git ls-tree --name-only origin/main worker/migrations/` (P5-R6); the plan text, task titles, commit messages and Task 8 always use the same numbers. Files apply in name order and an applied file is never edited; two files with one number, or a renamed applied migration, needs a repair migration.
- No new DO class and no DO migration tag in Plan 9. Plan 7's `v3` tag means an older commit can never be deployed again (KURULUM §4): no step in this plan, `docs/YEDEK.md` or an error message deploys or asks for an older commit (F13).
- `.gitleaks.toml` has an `ernation-backup-key` rule for `erb_` keys (F27).

**Free plan**
- Worker: 10 ms CPU, 50 D1 queries per invocation. Every `/api/backup` answer is one string built by D1 (`json_object`/`json_group_array`) and returned as is; restore bodies are bound as one parameter (`json_each(?1)`), never parsed in the Worker.
- Every size limit is in **UTF-8 bytes** of the encoded JSON, never characters (F5): a cell's size is `length(CAST(json_quote(x) AS BLOB))`, a window's size is a running byte sum. Answer windows: ≤ **500 rows** and ≤ **1,500,000 bytes**; a single row over the window comes alone with its largest cells replaced by `{$big}` until it fits. A cell over **400,000 bytes** becomes `{"$big": <source bytes>, "t": "t" | "b"}` and is read in pieces `hex(substr(CAST(col AS BLOB), offset + 1, 500000))` (offsets in source bytes; `hex()` is never applied to a whole cell). Blobs under the limit travel as `{"$b": "<hex>"}`. The restore body limit equals the dump window (1,500,000 bytes), so every dump window can be sent back as one body.
- Paging (F40, F45): tables with an `INTEGER PRIMARY KEY` alias page by it (`pages.rid`, `changes.seq`); other tables with a PRIMARY KEY (including WITHOUT ROWID, and `history`/`files` by `id`) page by that key; only tables with no PRIMARY KEY page by `rowid`. A cursor is `number | (string | number)[]`.
- Nightly cost target, **steady state**: ≤ 300 Worker requests, ≤ 300,000 D1 rows read (6 % of 5,000,000), 2 D1 rows written. The first night and post-compaction nights carry up to 4 GiB of files and ~350 MB of history; they fit the 100,000 requests/day limit and are recorded separately in spec §12 (F46).
- Restore into a D1 on this account: `--d1-write-budget` default **50,000** rows/UTC day (production ≈ 15,000 + Atlas + staging share the 100,000), resumable; a full restore takes **3–8 days** (F38).
- Daily cron: every job has an entry in `CRON_D1_CALLS` (`worker/src/cron-budget.ts`), whose sum `cron.test.ts` holds to the 50-subrequest budget (F23).
- GitHub: private repo minutes ≤ 15 % of the included compute; release assets < **1.9 GiB** each (parts split before that).

**Backup rules**
- Schedule (UTC): Worker cron 03:17 (unchanged), backup workflow **03:47**, watchdog **09:15** (Sundays `--deep`).
- Retention: newest **7** nights, the newest night of each of the last **4** ISO weeks, the newest night of each of the last **6** months. A `parca-*` set that no kept manifest references is deleted after a **48 h** grace. Pruning never deletes any of the newest 7 `gece-*`, never more than 10 sets in one run, and nothing when the store lists fewer sets than the previous run recorded (F14).
- Staleness: no successful nightly for **36 h** → owner Inbox item (at most one a day); no successful drill for **35 days** → owner Inbox item (at most one a week); a failed nightly → owner Inbox item at once.
- Table classes come from one list, `shared/src/backup/tables.ts`, applied to `sqlite_schema` (F17):
  - `skip`:
    - auth and handoff state: `sessions`, `login_attempts`, `register_quota`, `desktop_handoffs`, `desktop_cancels`, `oauth_grants` (its KV is not backed up);
    - room-local, bookkeeping and internal: `room_d1_lag`, `epoch_guard`, every `_restore_*`, `_cf_%`, `sqlite_%` (`sqlite_sequence`, `sqlite_stat1`, `sqlite_stat4`), `d1_migrations` (recorded in the manifest as `migrations`);
    - every virtual table and its FTS5 shadow tables (suffixes `_data`, `_idx`, `_content`, `_docsize`, `_config`);
    - Plan 7 `file_uploads`, Plan 8 `import_keys`.
  - `append`: `changes` (cursor `seq`).
  - `segment`: `history` (item key `id` + `at`).
  - `full`: every other table, including `purged_rows`, `linked_views`, `comment_threads`, `comments`, `notifications`, `page_links`, `block_index`, `import_runs`, `import_items`, `import_files`, `room_purge_queue`, `backup_runs` and tables added by later plans.
- Derived values (F18): `DERIVED` in `shared/src/backup/tables.ts` names `meta` keys `epoch`, `rooms_epoch`, `files_bytes`, the `file_shards` table and `d1_migrations.applied_at`; `check` compares them by rule, every other cell by hash.
- Epochs (F8): `meta.epoch` and `meta.rooms_epoch` are identities, never counters. They change only to a fresh random value (`NEW_EPOCH_SQL`, the 0001 UUID expression) through `bumpEpoch(db)` / `bumpRoomsEpoch(db)` or the SQL that `ernation-backup rewind-sql` prints.
- Writers stop (F12, F22): `MAINTENANCE` is a Worker **secret** (`wrangler secret put MAINTENANCE` / `wrangler secret delete MAINTENANCE`; it survives Workers Builds deploys and needs no local build). `RESTORE_MODE=on` implies maintenance for every request without the backup key.
- Restore never uses `INSERT OR REPLACE` (F3), runs with every trigger set aside (F4), and keeps its bookkeeping only in `_restore_*` tables (F19).
- The door is a per-route middleware (`requireBackupKey`), never `backup.use('*')`: `GET /api/backup/status` uses the owner's session (F37).
- The backup workflow runs a pinned SHA (`vars.ERNATION_REF`), with `persist-credentials: false` and `npm ci --ignore-scripts` (F14).

## Review Focus

1. **Writes during the nightly read** (a page and its `files` row are created after `pages` was read; a file is purged between the `files` read and its download). Expected: the run finishes, the missing file is listed under `dangling` instead of failing, the restore loads, and `check` reports dangling references as warnings, not diffs. → Task 4 `a file purged after the files table was read is listed as dangling and the run succeeds`; Task 6 `a row whose parent was written after the parent's table was read is a warning, not a diff`.
2. **Cells at the byte limits** (F5): a 1.7 MB CJK body, a row whose cells are each under 400,000 bytes but total over 1,500,000, a 1.8 MB gzip history snapshot, an empty file, a 25 MB file. Expected: byte-identical after dump → restore → re-dump, on remote D1's byte limits. → Task 1 `a 1.7 MB CJK body comes as {$big} with its length in bytes, and its hex pieces of 500,000 source bytes join to the stored text`, `a 1.8 MB gzip snapshot comes back in hex pieces of 500,000 source bytes that join to the stored blob`; Task 6 `a 1.8 MB blob and a 1.7 MB CJK text cell sent in hex pieces of 500,000 source bytes are set byte-identical`, e2e `the fixture workspace restores with zero diffs`.
3. **A nightly run killed half way** (runner cancelled after some parts were uploaded, GitHub 502 on an upload). Expected: no manifest is written, so the night does not count; the next run re-uploads what it needs; stray parts are deleted only after 48 h; the watchdog fails the next morning. → Task 5 `the manifest is uploaded last`, `a parca set without a manifest is kept for 48 h then deleted`, `watch fails when the newest manifest is older than 30 h`.
4. **A Time Travel rewind while people have pages open** (F6, F7, F11, F12). Expected: no room, device copy, alarm or cron job writes pre-rewind content back into the rewound D1; open editors drop their device copy and reload the rewound content; the Workspace DO forgets transient state. → Task 2 `a D1 copy from a room of an older rooms_epoch writes nothing and the room reseeds from D1`, `every room-originated batch is guarded: a stale room writes no page_links, notifications, block_index, history or pages row`, `a socket with a stale e is closed with 4409 carrying the current epoch; a socket without e opens at view and receives {type: 'epoch'}`, `scheduled runs no job and logs MAINTENANCE_CRON_SKIPPED`, `reset clears snapshot_due, snapshot_last, duplicate_log, purge_cleanup and the five storage keys`, e2e `after a rewind the open editor shows the rewound text and does not push its old text back`.
5. **Whole-workspace export and privacy** (P9-R3, F2): a member's private page shared with the owner, a private teamspace the owner is not in, a custom-ACL page that excludes the owner, a database with rows the owner cannot open. Expected: the export holds exactly what the owner can open in the app (rank ≥ `view`); nothing else, ever. → Task 7 `a page of a private teamspace the owner is not in is not in the export`, `a page whose custom ACL excludes the owner is not in the export`, `a member's private page shared with the owner is in the export`, `another member's unshared private page is not in the export`, `the database CSV leaves out rows the owner cannot open, as Plan 6's exportCsv does`.
6. **Restore exactness** (F3, F4, F10, F19): a resent window, live triggers, deleted history in kept parts, a second restore of a restored workspace. Expected: no row lost, no value changed by a trigger, no deleted history resurrected, no `restore_state` in restored data. → Task 6 `re-sending a users window after its children keeps every child row`, `restored rows keep databases.version, schema_version and pages.dbv equal to the dump`, `history items not in the night's ids are not restored even when their part is kept`, `after close, rows → 409 restore_not_open; the restored meta holds no restore bookkeeping`.
7. **The backups cannot destroy themselves** (F14). Expected: the workflow runs reviewed code only and a bad prune deletes nothing. → Task 5 `prune never deletes any of the newest 7 gece sets`, `more than 10 sets to delete → refused prune_limit and nothing is deleted`, `a store listing fewer sets than the previous run recorded → refused prune_store_shrank`, `yedek.yml pins vars.ERNATION_REF, sets persist-credentials false, runs npm ci --ignore-scripts and names no repository but the public ernation repo and github.repository`.

## Conflicts with the spec and earlier plans (ruled)

- **C1–C4, C6–C9: accepted as drafted (P9-R2).** C1: the archive lives encrypted in the private repo; the app shows its status (Settings › Yedekler) and offers the live export. C2: 7 nightly + 4 weekly + 6 monthly. C3: the nightly holds D1 rows as JSON plus files and room states; Markdown/CSV is the whole-workspace export. C4: the nightly reads through the paged door; per-table `wrangler d1 export --table <t> --no-schema` is the drill's cross-check and the manual fallback (F34). C6: `room_d1_lag`, `rooms_epoch`, the maintenance switch, spec §9 updated. C7: a page-less `system` Inbox kind (Task 3, F24). C8: a full restore into D1 takes 3–8 days at 50,000 rows/day (F38); the full drill runs locally; staging gets the D1 restore plus ≤ 200 MB of files. C9: sessions, `OAUTH_KV`, `oauth_grants`, login backoff and counters are not backed up.
- **C5 → P9-R3 + F2.** The whole-workspace export holds only what the owner can open in the app; the nightly is the full copy. A completeness option later is one flag plus a rewrite of the scope tests.
- **C10 → P9-R4 + F47.** Task 0 checks comment-mark survival on reseed against Plan 6's real store; Task 2 adds the test and fix if marks are lost.

## File structure

- `shared/src/backup/tables.ts` (table classes, `DERIVED`, cell constants), `shared/src/backup/epochs.ts` (`NEW_EPOCH_SQL`, `rewindEpochSql`), `shared/src/backup/manifest.ts` (manifest types + zod schema), `shared/src/backup/index.ts`.
- `worker/src/backup/door.ts` (key check), `catalog.ts`, `read.ts` (rows, ids, by-id, cells), `routes.ts` (`/api/backup`), `files.ts` (file stream, missing, orphans, heal), `rooms.ts` (lag list, state), `report.ts` (report, status, cron watch), `restore.ts` (restore mode), `maintenance.ts` (switch); `worker/src/rooms/epoch.ts` (guard statement).
- `worker/migrations/0031_room_epoch.sql`, `0032_backup_runs.sql` (numbers per F1).
- `web/src/settings/Backups.tsx`, `web/src/settings/WorkspaceExport.tsx`, `web/src/io/workspace-export.ts`; `web/src/editor/room.ts`, `live-rooms.ts`, `web/src/page/unsynced.ts` (epoch-named device copies).
- `tools/backup/` (npm workspace `@ernation/backup`): `src/cli.ts`, `src/target.ts`, `src/crypt.ts`, `src/dump.ts`, `src/migrations.ts`, `src/nightly.ts`, `src/store/{types,dir,github}.ts`, `src/retention.ts`, `src/compact.ts`, `src/watch.ts`, `src/mirror.ts`, `src/rundir.ts`, `src/migrate.ts`, `src/restore.ts`, `src/check.ts`, `src/heal.ts`, `src/crosscheck.ts`, `workflows/yedek.yml`, `workflows/izle.yml`, `scripts/new-backup-key.sh`, `test/**`.
- `docs/YEDEK.md` (runbook), `docs/KURULUM.md` §10.

---

### Task 0: Dispatch checklist (controller, no code)

Runs on `origin/main` after Plan 8 has merged, before Task 1 is dispatched (F25). Results go to the ledger (`.superpowers/sdd/2026-12-01-ernation-09-backup/`) and `plan9-facts.md`; any absent or renamed name is changed in this plan's text, in the task that consumes it, before that task is dispatched.

**Files:** none in the repository. Local only: `plan9-facts.md`, the ledger, `HANDOFF-local.md`.

- [ ] **Step 1: Migration numbers (F1).** `git ls-tree --name-only origin/main worker/migrations/`. Expected last file: `0030_*` (Plan 8). Task 2's file is the next number and Task 3's the one after (expected `0031_room_epoch.sql`, `0032_backup_runs.sql`); if they differ, replace the numbers in every title, Files list, migration heading, commit message and Task 8 step 1.
- [ ] **Step 2: Names this plan consumes.** `git grep -n <name> origin/main -- <path>` for each; record found / absent / renamed:
  - `worker/src/changes.ts`: `bumpEpoch`, `bumpRoomsEpoch`. Absent → Task 2 defines both. Present but arithmetic (`+ 1`) → Task 2 switches them to `NEW_EPOCH_SQL`, and Plan 8's import close keeps calling them.
  - `rooms_epoch` anywhere in `worker/` (F29, Step 3).
  - `e2e/serve.mjs`: `startLocalWorker`. Absent → Task 6 factors it out.
  - `worker/wrangler.jsonc`: `env.staging`; `npx wrangler deployments list --env staging` answers or fails (Task 8 step 6 recreates staging if absent).
  - Plan 6: `THREADS_MAP`, `threadToY`, `commentToY` (their exporting files); the room-local `refs` table; `page_links`; the masked `exportCsv`; `runExport`, `zipParts`, `toCsv`, `safeName`, `exportBlocks`; `InboxItem` and its kind union; `PREF_VALUES.inbox_hidden` in `worker/src/users/routes.ts`; `CRON_D1_CALLS.notifications`; the live `notifications` DDL, its indexes and triggers (`SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'notifications'` on a locally migrated D1).
  - Plan 7: `block_index`, `file_uploads` and its status values, the `/v1` mount, DO tag `v3`.
  - Plan 8: `import_keys`, `import_runs`, `import_items`, `import_files`, the import close's epoch bump.
  - Plan 4 `Workspace` DO: `snapshot_due`, `snapshot_last`, `duplicate_log`, `purge_cleanup`, the storage keys `pending_recompute`, `pending_recompute_tries`, `pending_recompute_at`, `purge_cleanup_tries`, `purge_cleanup_at`, and its reconcile entry point.
- [ ] **Step 3: `rooms_epoch` owner (F29).** Plan 9 Task 2 owns it (key name, guard, client copy names). If Plan 8 already added a `rooms_epoch` meta row, Task 2 reuses that key and drops its own `INSERT` line from the migration. Update `HANDOFF-local.md`'s "Carries from Plan 4" line to "rooms_epoch: owned by Plan 9 Task 2".
- [ ] **Step 4: Comment marks on reseed (P9-R4, F47).** With Plan 6's real exports, seed a page with a text-anchored thread through Plan 6's REST, empty the room's storage, reopen it, and check whether the mark survives `seed()`. If it is lost, add to Task 2 Step 1 the test `a reseeded room keeps the comment mark of a text-anchored thread` and the fix to Task 2 Step 3.
- [ ] **Step 5: Record** every result in the ledger and `plan9-facts.md`, and the plan text changes in the ledger as `P9-dispatch-<n>` lines.

### Task 1: Backup door and the D1 reader

**Files:**
- Create: `shared/src/backup/tables.ts`, `shared/src/backup/index.ts`, `worker/src/backup/door.ts`, `worker/src/backup/catalog.ts`, `worker/src/backup/read.ts`, `worker/src/backup/routes.ts`, `worker/test/backup-read.test.ts`, `worker/test/backup-catalog-classes.test.ts`, `shared/test/backup-tables.test.ts`
- Modify: `shared/src/index.ts`, `worker/src/index.ts` (`app.route('/api/backup', backup)`), `worker/src/env.ts` (`BACKUP_KEY_SHA256?: string`), `shared/src/errors.ts`, `web/src/i18n/en.ts`, `worker/bench/mcp-cpu.mjs`, `worker/test/quota.test.ts`, `.gitleaks.toml`, `scripts/check-gitleaks-rules.sh`

**Interfaces:**
- Consumes: `sha256Hex`, `textEqual`, `fail`, `UUID`.
- Produces (`@ernation/shared`):
  - `type TableKind = 'full' | 'append' | 'segment' | 'skip'`; `classifyTable(name: string, virtualTables: string[]): { kind: TableKind; cursor?: 'seq'; item?: 'id' }` per the Global Constraints list (F17).
  - `DERIVED: { metaKeys: string[]; tables: string[]; columns: Record<string, string[]> }` = `{ metaKeys: ['epoch', 'rooms_epoch', 'files_bytes'], tables: ['file_shards'], columns: { d1_migrations: ['applied_at'] } }` (F18).
  - `WINDOW_ROWS = 500`, `WINDOW_BYTES = 1_500_000`, `BIG_CELL_BYTES = 400_000`, `PIECE_BYTES = 500_000`, `RESTORE_BODY_BYTES = 1_500_000`, `IDS_PER_ANSWER = 20_000`, `BY_ID_MAX = 500`.
  - `type Cell = null | number | string | { $b: string } | { $big: number /* source bytes */; t: 't' | 'b' }`; `type Cursor = number | (string | number)[]`. A row is `Cell[]` in catalog column order, prefixed by its rowid only when the table has no PRIMARY KEY.
- Produces (worker):
  - `BACKUP_KEY_PREFIX = 'erb_'` (+ 43 base64url). `requireBackupKey`: a Hono middleware attached to each backup-key route (`backup.get('/catalog', requireBackupKey, …)`), never `backup.use('*')` (F37). `env.BACKUP_KEY_SHA256` unset → 404 `not_found` (the door does not exist); bearer missing or hash differs (`textEqual`) → 401 `backup_key_invalid`; 0 D1 calls.
  - `GET /api/backup/catalog` → `{ at: number; epoch: string /* meta.epoch */; schema_version: string; migrations: string[]; tables: { name: string; kind: TableKind; columns: string[]; alias: string | null /* INTEGER PRIMARY KEY column */; key: string[] | null /* paging key; null = rowid */; without_rowid: boolean; foreign: string[] /* referenced tables */ }[]; next: string | null }`. Call 1: `sqlite_schema`, `meta.epoch` and `d1_migrations` names; call 2: `pragma_table_info` + `pragma_foreign_key_list` as table-valued functions, joined; `next` is always `null`. Fallback when Step 3's probe fails (F41): one batch of `PRAGMA table_info("<t>")` and `PRAGMA foreign_key_list("<t>")` per table, at most 24 tables per invocation, `next` = the last table name, and the tool calls `?after=<name>` until `next` is `null`.
  - `GET /api/backup/rows/:table?after=<JSON Cursor>` → D1-built `{ rows: Cell[][]; next: Cursor | null }` in paging-key order, window rules of the Global Constraints. `skip` tables and unknown names → 404 `backup_table_unknown`.
  - `GET /api/backup/ids/:table?after=<JSON Cursor>` (segment tables) → `{ ids: [id: string, bytes: number, at: number][]; next: Cursor | null }`, ≤ 20,000 per answer (F31).
  - `POST /api/backup/rows/:table/by-id` body JSON array of ≤ 500 ids (≤ 40,000 bytes, bound as one parameter) → same shape as `rows`.
  - `GET /api/backup/cell/:table/:column?key=<JSON Cursor>&offset=<source bytes>` → `text/plain` hex of `substr(CAST(col AS BLOB), offset + 1, 500000)`, header `X-Total-Bytes` (F5).
- New error codes: `backup_key_invalid` 401 "Yedek anahtarı geçersiz."; `backup_table_unknown` 404 "Bu tablo yedeklenmiyor.".
- `.gitleaks.toml`: rule `ernation-backup-key`, regex `\berb_[A-Za-z0-9_\-]{43}(?:[^A-Za-z0-9_\-]|$)` (F27).

- [ ] **Step 1: Write the failing tests.**
  - `backup-tables.test.ts`: `sessions, oauth_grants, desktop_cancels, room_d1_lag, epoch_guard, _restore_cells, _cf_KV, sqlite_sequence, sqlite_stat1, d1_migrations, file_uploads and import_keys are skip`; `pages_fts and its _data, _idx, _content, _docsize and _config tables are skip`; `changes is append on seq; history is segment on id`; `purged_rows, page_links and an unknown table are full`; `DERIVED names epoch, rooms_epoch, files_bytes, file_shards and d1_migrations.applied_at`.
  - `backup-catalog-classes.test.ts` (the real migrated local D1): `every table of the migrated catalog has a class; the skip tables of this checkout are skip and every other non-virtual table except changes and history is full`.
  - `backup-read.test.ts`:
    - `no BACKUP_KEY_SHA256 → 404 not_found; a wrong key → 401 backup_key_invalid; an ern_ token or a session → 401`.
    - `catalog lists pages with alias rid and key [rid], history with key [id], changes as append, the meta epoch and the last migration name`.
    - `rows of pages come in rid order, at most 500 per answer and at most 1,500,000 UTF-8 bytes, and the cursor walks every row exactly once` (1,203 seeded pages with Turkish text).
    - `a 1.7 MB CJK body comes as {$big} with its length in bytes, and its hex pieces of 500,000 source bytes join to the stored text`.
    - `a 1.8 MB gzip snapshot comes back in hex pieces of 500,000 source bytes that join to the stored blob`.
    - `a row whose cells are each under 400,000 bytes but total over 1,500,000 comes alone with its largest cells as {$big}`.
    - `a blob cell under 400,000 bytes is {$b: hex}; integers, reals, text and NULL keep their types`.
    - `history is walked by id, not rowid; ids answers [id, bytes, at] and walks every id once; by-id returns exactly the asked rows and ignores unknown ids`.
    - `sessions → 404 backup_table_unknown; a table name with a quote → 404`.
    - `page_links (WITHOUT ROWID) seeded with 1,200 links through Plan 6's write path is walked once with a JSON-array cursor` (F40).
  - `quota.test.ts`: record rows read per `rows` answer of 500 pages and per `ids` answer.
  - `scripts/check-gitleaks-rules.sh`: an `erb_` + 43-character sample is caught by `ernation-backup-key`; an `AGE-SECRET-KEY-1…` sample is caught by the default `age-secret-key` rule.
- [ ] **Step 2: Run.** `npm test -w shared -- backup-tables && npm test -w worker -- backup-read backup-catalog-classes`. Expected: FAIL (modules missing).
- [ ] **Step 3: Probe D1's pragma functions (controller, read-only; F41).** `npx wrangler d1 execute ernation --remote --command "SELECT * FROM pragma_table_info('pages')"` and the same for `pragma_foreign_key_list('favorites')` (also with `--env staging` if staging exists). Rows → table-valued functions; an error → the fallback in the catalog interface. Record the result in `plan9-facts.md` and tell the implementer which branch to build.
- [ ] **Step 4: Implement** the door, catalog and reader. Table and column names are only ever taken from the catalog query and double-quoted; `after`, `key` and `offset` are bound.
- [ ] **Step 5: Run and bench.** `npm run typecheck && npm test && node worker/bench/mcp-cpu.mjs && sh scripts/check-gitleaks-rules.sh` with new bench cases `backup rows 1.5 MB` and `backup cell piece`. Expected: PASS; Workers estimate ≤ 3 ms each (recorded in spec §12 by Task 8). Also run `npm run e2e` (the `/api/backup` mount must not change other routes).
- [ ] **Step 6: Commit.** `git commit -m "feat(backup): read-only backup door with D1-built byte-limited row windows, ids and cell pieces"`

### Task 2: Rooms, files and the Workspace DO for backup and rewind (migration 0031)

**Files:**
- Create: `worker/migrations/0031_room_epoch.sql`, `shared/src/backup/epochs.ts`, `worker/src/rooms/epoch.ts`, `worker/src/backup/files.ts`, `worker/src/backup/rooms.ts`, `worker/src/backup/maintenance.ts`, `worker/test/backup-rooms.test.ts`, `worker/test/backup-files.test.ts`, `worker/test/backup-maintenance.test.ts`, `worker/test/backup-workspace.test.ts`, `worker/test/epochs.test.ts`, `web/test/room-epoch.test.ts`, `e2e/rewind.spec.ts`
- Modify: `worker/src/changes.ts` (`bumpEpoch`, `bumpRoomsEpoch`), `worker/src/rooms/page-room.ts` (epoch from identities and `seed()`, guarded batches, lag rows, threads reseed, `exportState`/`importState`, maintenance), `worker/src/rooms/routes.ts` + `access.ts` (`e` read before `forwarded()`, `rooms_epoch` as a `pageAccess` extra statement, identity), `worker/src/files/files-do.ts` (`has`, `listIds`), `worker/src/databases/workspace-do.ts` (`resetAfterRewind`, maintenance in `alarm`), `worker/src/backup/routes.ts`, `worker/src/index.ts` (maintenance check in `serve()` before `providerFor`; `scheduled` skip), `worker/src/mcp/server.ts` (`tools/call` gate), `worker/src/env.ts` (`MAINTENANCE?: string`, a secret), `worker/src/pages/tree.ts` (`rooms_epoch` in the tree answer), `web/src/api.ts`, `web/src/shell/tree-store.ts`, `web/src/page/unsynced.ts`, `web/src/editor/live-rooms.ts`, `web/src/editor/room.ts`, `shared/src/backup/index.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `worker/test/room.test.ts`, spec §4, §9, §12

**Migration 0031** (F7, F29, F30; drop the `INSERT` line if Task 0 Step 3 found Plan 8's key):

```sql
CREATE TABLE room_d1_lag (
  page_id TEXT PRIMARY KEY, since INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('too_large', 'unreadable', 'retrying'))
);
CREATE TABLE epoch_guard (ok INTEGER NOT NULL CHECK (ok = 1));
-- the value is 0001's epoch UUID expression (NEW_EPOCH_SQL)
INSERT OR IGNORE INTO meta (key, value) VALUES ('rooms_epoch',
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' ||
        substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))));
```

**Interfaces:**
- Consumes: Task 1 door and `requireBackupKey`; Plan 3 `PageRoom` (`seed`, `d1Copy`, `clock`, `saveLocal`, `oversize`, `seedRejected`, `copyFailures`), `Files` and `filesStub(env, shard)`; Plan 4 `Workspace` DO state (Task 0 Step 2); Plan 6 `THREADS_MAP`, `threadToY`, `commentToY`, `refs` (names from Task 0); Plan 7 `file_uploads`.
- Produces:
  - `shared/src/backup/epochs.ts`: `NEW_EPOCH_SQL: string` (0001's UUID expression); `rewindEpochSql(): string` → `UPDATE meta SET value = <NEW_EPOCH_SQL> WHERE key IN ('epoch', 'rooms_epoch')` (F8).
  - `worker/src/changes.ts`: `bumpEpoch(db: D1Database): D1PreparedStatement` and `bumpRoomsEpoch(db: D1Database): D1PreparedStatement`, one `UPDATE meta` each with `NEW_EPOCH_SQL` (F8, F25).
  - `worker/src/rooms/epoch.ts`: `epochGuard(db: D1Database, roomsEpoch: string): D1PreparedStatement` = `INSERT INTO epoch_guard (ok) SELECT 0 WHERE (SELECT value FROM meta WHERE key = 'rooms_epoch') IS NOT ?1`; `isEpochGuardFailure(e: unknown): boolean` (the `epoch_guard` CHECK error) (F7).
  - `PageRoom`:
    - `clock.roomsEpoch: string`, learnt from `x-ern-identity` (`identity.roomsEpoch`) and from `seed()`, which reads `meta.rooms_epoch` in its existing statement; `onLoad` makes no D1 call for it (F21). A connection whose identity names another epoch than `clock.roomsEpoch` makes the room drop its stored state, reseed from D1 and adopt that epoch.
    - Every room-originated D1 batch starts with `epochGuard`: `d1Copy` (including Plan 6 `page_links` and mention-notification statements and Plan 7 `block_index` statements), the history snapshot `INSERT`, version `restore`, `writeContent`, and `room_d1_lag` writes. `isEpochGuardFailure` → the room drops its state, reseeds from D1 and closes every socket with **4409**, the current epoch in the close reason.
    - `room_d1_lag`: `too_large` (oversize), `unreadable` (seed rejected), `retrying` (written on the third consecutive copy failure) (F30); written once per state; the next successful copy deletes it.
    - `seed()` rebuilds `doc.getMap(THREADS_MAP)` from D1 `comment_threads`/`comments` with Plan 6's `threadToY`/`commentToY` (skip if Plan 6 already does).
    - `exportState(): Promise<ReadableStream<Uint8Array>>` — only the stored `ydoc` chunks, served from stored state without the epoch drop (F30, F48).
    - `importState(body: ReadableStream<Uint8Array>, size: number): Promise<{ ok: true } | { ok: false; code: 'room_not_empty' }>` — only into a room with no edits since its seed; clears `refs` (F48) and sets `d1Dirty` so the next run copies or records the lag (F30).
    - Under `isMaintenance(env)`: no D1 copy, no snapshot, every connection at `view`.
  - Room upgrade `GET /api/rooms/:id?e=<rooms_epoch>`: `routes.ts` reads `e` from the incoming URL before `forwarded()` clears the query; `meta.rooms_epoch` is an `extra` statement of the existing `pageAccess` batch (no new D1 call, `acl.ts` unchanged) (F21); the identity gains `roomsEpoch: string` and `clientEpoch: string | null`. The room closes a connection whose `clientEpoch` differs with 4409; a connection without `e` opens at `view` and receives `{ type: 'epoch', e }` (F6).
  - Web (F6): the `/api/tree` answer gains `rooms_epoch: string` (`tree.ts` reads the `rooms_epoch` meta row in its existing statement, +1 row). `localCopyName(uid: string, pageId: string, roomsEpoch: string)` = `ern-page-<uid>-<pageId>-<roomsEpoch>`; no device copy is opened before the tree has answered. On 4409, `room.ts` deletes that copy (`deleteCopy`), `live-rooms.ts` ends the room for that epoch as it does on `ended`, a toast says "Sayfa yedekten geri yüklendi; bu cihazdaki gönderilmemiş değişiklikler atıldı." / "This page was restored from a backup; unsent changes on this device were discarded.", and the editor remounts with a new Y.Doc and the new `e`. `FINAL` stays {4403, 4404}.
  - Maintenance (F12): `isMaintenance(env): boolean` (`env.MAINTENANCE === 'on'`) and `maintenanceBlocks(req: Request, env: Env): boolean` in `maintenance.ts`. `serve()` checks it before `providerFor`: every non-GET/HEAD request on `/api/*` (except `/api/backup/*` and `/auth/*`) and `/v1/*` → 503 `maintenance`. `mcp/server.ts`: a `tools/call` of a tool without `readOnlyHint: true` → tool error `maintenance`. `scheduled`: runs no job and logs `MAINTENANCE_CRON_SKIPPED`. `PageRoom`: above. `Workspace` DO `alarm`: writes nothing and re-arms in 15 min. The web app shows the error's text as for other codes.
  - `Workspace.resetAfterRewind(): Promise<{ cleanup: number }>` (F11): clears `snapshot_due`, `snapshot_last`, `duplicate_log`, `purge_cleanup` and the storage keys `pending_recompute`, `pending_recompute_tries`, `pending_recompute_at`, `purge_cleanup_tries`, `purge_cleanup_at`; rebuilds `purge_cleanup` from D1 `purged_rows` still referenced by relations (`cleanup` = their count); queues a reconcile of every database that writes only changed values. Route (backup key): `POST /api/backup/workspace/reset` → `{ cleanup: number }`.
  - Files (F15, F32): `Files.has(ids: string[]): Promise<string[]>` (ids with chunk 0) and `Files.listIds(after: string | null, limit: number): Promise<string[]>`, per shard object. Every file route reads the row's `shard` and uses `filesStub(env, shard)`. Routes (backup key):
    - `GET /api/backup/files/:id` → bytes stream, `Content-Length`, `X-Page-Id` (no row or no chunks → 404 `file_not_found`);
    - `POST /api/backup/files/missing` body ids (≤ 1,000) → ids grouped by shard (≤ 8 DO calls) → `{ missing: string[] }`;
    - `GET /api/backup/files/orphans?after=<JSON [shard, id]>` → `{ ids: string[]; next: [number, string] | null }`, walking shards `0..MAX(file_shards.shard)`, 1,000 per answer, leaving out ids in `file_uploads` with status `pending`/`uploaded`;
    - `GET /api/backup/rooms` → `{ rooms: { page_id: string; since: number; reason: 'too_large' | 'unreadable' | 'retrying' }[] }`;
    - `GET /api/backup/rooms/:id/state` → `application/octet-stream` (`exportState`).
- New error codes: `maintenance` 503 "Bakım: ErNation kısa süre salt okunur."

- [ ] **Step 1: Write the failing tests.**
  - `epochs.test.ts`: `bumpEpoch and bumpRoomsEpoch set fresh random UUIDs, never a value derived from the old one`; `rewindEpochSql gives epoch and rooms_epoch two new different values`.
  - `backup-rooms.test.ts`:
    - `a connection whose identity names another rooms_epoch makes the room drop its state and reseed from D1`.
    - `a D1 copy from a room of an older rooms_epoch writes nothing and the room reseeds from D1` (bump the epoch between an edit and the flush; `pages.content_md` keeps the D1 text).
    - `every room-originated batch is guarded: a stale room writes no page_links, notifications, block_index, history or pages row`.
    - `waking a room makes no D1 call for the epoch` (counted D1 calls).
    - `a socket with a stale e is closed with 4409 carrying the current epoch; a socket without e opens at view and receives {type: 'epoch'}`.
    - `a page over 1.8 MB writes one room_d1_lag too_large row; a later copy that fits deletes it`.
    - `three failed copies in a row write one retrying row; the next successful copy deletes it`.
    - `exportState serves the stored ydoc of a room whose epoch is stale without dropping it`.
    - `exportState of a room, importState into an empty room of another page id, gives the same text and the next run copies it to D1`; `importState clears refs`; `importState into an edited room → room_not_empty`.
    - `a room with empty storage rebuilds its threads map from D1` (2 threads, 3 comments and a reaction, created through Plan 6's REST; F47).
  - `backup-maintenance.test.ts`:
    - `MAINTENANCE on: PATCH /api/pages/:id → 503 maintenance; GET works; /api/backup/* and /auth/* still work; a POST on /v1 → 503`.
    - `an MCP tools/call of a tool without readOnlyHint → maintenance; search still answers`.
    - `scheduled runs no job and logs MAINTENANCE_CRON_SKIPPED`.
    - `a room upgrade gives level view; the room makes no D1 copy and no snapshot`.
    - `the Workspace DO alarm writes nothing and re-arms 15 min later`.
  - `backup-workspace.test.ts`: `reset clears snapshot_due, snapshot_last, duplicate_log, purge_cleanup and the five storage keys`; `reset rebuilds purge_cleanup only for purged rows still referenced by a relation`; `reset queues a reconcile that writes only changed computed values`; `no key → 401`.
  - `backup-files.test.ts`: `a 3 MB file in shard 1 streams back byte-identical with X-Page-Id`; `an empty file streams 0 bytes`; `missing groups ids by shard and lists a files row whose chunks were deleted`; `orphans walks shards 0 and 1 with a [shard, id] cursor and lists chunks whose files row is gone`; `a staged upload in file_uploads is not an orphan`; `no key → 401`.
  - `room-epoch.test.ts` (web): `the device copy name carries the rooms epoch`; `a 4409 deletes the device copy, ends the room for that epoch, shows the restored notice and remounts with the new e`.
  - `e2e/rewind.spec.ts`: `after a rewind the open editor shows the rewound text and does not push its old text back` (type text, wait for the flush, restore `content_json` to the earlier value with SQL on the local D1, run `rewindEpochSql()`, restart the room; the page shows the earlier text and D1 still holds it 35 s later); `an unsent edit in the device copy is discarded after a rewind and the restored notice shows` (go offline, type, rewind, go online).
- [ ] **Step 2: Run.** `npm test -w worker -- epochs backup-rooms backup-maintenance backup-workspace backup-files && npm test -w web -- room-epoch && npx playwright test e2e/rewind.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update spec §9 (rooms_epoch, the guard, 4409, epoch-named device copies, the `MAINTENANCE` secret; "D1 en çok 30 sn geride" gains "1,8 MB'ı aşan, okunamayan ya da kopyası yeniden denenen sayfa hariç: `room_d1_lag`"), §4 (`room_d1_lag`, `epoch_guard`, `meta.rooms_epoch`) and §12 rooms (no D1 call per wake for the epoch; +1 row read per room batch for the guard).
- [ ] **Step 4: Run.** `npm run typecheck && npm test && npm run build -w web && npm run e2e`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(backup): rooms epoch guard, maintenance secret, Workspace reset, sharded file and room streams for backup and rewind (migration 0031)"`

### Task 3: Backup reports, staleness alerts and Settings › Yedekler (migration 0032)

**Files:**
- Create: `worker/migrations/0032_backup_runs.sql`, `worker/src/backup/report.ts`, `worker/test/backup-report.test.ts`, `web/src/settings/Backups.tsx`, `e2e/backups.spec.ts`
- Modify: `worker/src/index.ts` (`['backup watch', () => backupWatch(env, now)]` in `scheduled`), `worker/src/cron-budget.ts` (`CRON_D1_CALLS.backup: 2`), `worker/test/cron.test.ts`, `worker/src/backup/routes.ts`, Plan 6 Inbox: `worker/src/inbox/inbox.ts` (list/count accept `kind = 'system'` for its recipient without a page check), the `InboxItem` type (Plan 6 Task 7, beside `worker/src/inbox/inbox.ts`; Task 0 records its file), `worker/src/users/routes.ts` (`inbox_hidden` refuses `system`), `web/src/inbox/InboxItem.tsx` (system item, click → Settings › Yedekler), `web/src/settings/settings-ui.ts` (`SettingsTab` += `'backups'`), `web/src/settings/Settings.tsx` (owner-only item and `allowed` branch), `web/src/shell/TrashPanel.tsx` (permanent-delete help line), `web/src/api.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/test/contrast-lib.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts`, spec §4, §6, §12

**Migration 0032:**

```sql
CREATE TABLE backup_runs (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('nightly', 'drill')),
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)), started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL,
  manifest TEXT, bytes INTEGER, files INTEGER, code TEXT
);
CREATE INDEX backup_runs_kind ON backup_runs (kind, ok, finished_at);
```

followed by the `notifications` rebuild (F24): `notifications_new` is the **live** `sql` of `notifications` read from `sqlite_schema` at dispatch (Task 0 Step 2; expected: Plan 6's 0023, kinds `mention, comment, reply, assigned, share`, `actor_id TEXT NOT NULL`, no `params` column), copied verbatim except that the kind CHECK gains `'system'`; then `INSERT INTO notifications_new SELECT * FROM notifications`, `DROP TABLE notifications`, `ALTER TABLE notifications_new RENAME TO notifications`, and every index and trigger of the live table recreated from its live `sql` (expected indexes: `notifications_user (user_id, archived_at, created_at)`, `notifications_page (page_id)`).

**Interfaces:**
- Consumes: Task 1 door; Plan 6 notifications, `InboxItem`, `PREF_VALUES.inbox_hidden` and the `users.inbox_seq` bump rule.
- Produces:
  - `POST /api/backup/report` (backup key) body `{ kind: 'nightly' | 'drill'; ok: boolean; started_at: number; finished_at: number; manifest?: string /* /^gece-\d{4}-\d{2}-\d{2}(-\d+)?$/ */; bytes?: number; files?: number; code?: string /* /^[a-z_]{1,40}$/ */ }` → 201; one `backup_runs` row; a bad body → 400 `invalid_request` (F39). `ok: false` with `kind 'nightly'` notifies every active owner `backup_failed` at once.
  - System items (F24): `kind 'system'`, `actor_id 'system'` (PR8-R2), `page_id ''`, `snippet '<code>:<n>'` (`backup_stale:<hours>`, `backup_failed:<code>`, `drill_due:<days>`); inserted with the recipient's `inbox_seq` bump.
  - `backupWatch(env, now): Promise<{ notified: string[] }>` (cron; 2 D1 calls, F23): call 1 reads the last ok nightly, the last ok drill, whether any `backup_runs` row exists ("configured") and the newest unread system items; call 2 is one batch with the inserts, the `inbox_seq` bumps and the delete of `backup_runs` older than 400 days. Only when configured: last ok nightly older than 36 h → `backup_stale` (unless an unread one is < 24 h old); last ok drill older than 35 days (or none and the first nightly is older than 35 days) → `drill_due` (unless one < 7 days old). `cron-budget.ts` gains `backup: 2`.
  - Inbox (Plan 6): `InboxItem.kind` gains `'system'`; a system item has `page: null`, `actor: null` and null `thread_id`, `comment_id`, `block_id`, `property_id`; it is listed and counted only for its `user_id`, with no page check; it is never hideable: `parsePrefs` refuses `system` in `inbox_hidden` (`invalid_prefs`) and the Inbox kinds menu does not list it; the unread and archive filters apply to it as to other items.
  - `GET /api/backup/status` (owner web session; no `requireBackupKey`; others 403 `forbidden`; agents 403 `workspace_session_required`) → `{ configured: boolean; last_ok: { at; manifest; bytes; files } | null; last_failure: { at; code } | null; last_drill: { at; ok } | null; time_travel_days: 7 }`.
  - Settings (F42): `SettingsTab` (`settings-ui.ts`) gains `'backups'`; `Settings.tsx` lists the item next to `WORKSPACE_GENERAL` for the owner only and adds `'backups'` to the owner-only branch of `allowed`, so a member who opens it by tab name sees nothing.
  - Settings › Çalışma alanı › **Yedekler / Backups** (owner only). Copy (tr O / en O): "Yedekler" / "Backups"; "Son gece yedeği" / "Last nightly backup"; "{when} önce · {size} · {files} dosya" / "{when} ago · {size} · {files} files"; "Son hata: {code}" / "Last failure: {code}"; "Son geri yükleme provası" / "Last restore drill"; "Henüz yok" / "None yet"; "Yedek kurulmadı. Adımlar: docs/KURULUM.md §10" / "Backups are not set up. Steps: docs/KURULUM.md §10"; "Zaman yolculuğu: son 7 günün herhangi bir dakikasına dönülebilir. Adımlar: docs/YEDEK.md" / "Time travel: any minute of the last 7 days can be restored. Steps: docs/YEDEK.md".
  - Inbox system copy: `backup_stale` "Gece yedeği {hours} saattir alınamadı." / "The nightly backup hasn't run for {hours} hours."; `backup_failed` "Son gece yedeği başarısız oldu ({code})." / "The last nightly backup failed ({code})."; `drill_due` "Yedekten geri yükleme provası {days} gündür yapılmadı." / "No restore drill for {days} days."
  - Permanent-delete dialog (F33): `TrashPanel`'s "Kalıcı olarak silinsin mi?" body gains the help line "Şifreli yedeklerde en çok 6 ay kalır; geri yükleme o geceye döner." / "Encrypted backups keep it for up to 6 months; a restore returns to that night."
- [ ] **Step 1: Write the failing tests.**
  - `backup-report.test.ts`:
    - `the rebuilt notifications keeps every column, index and trigger and the share kind, and accepts system`.
    - `a report writes one row; a bad manifest name → 400 invalid_request`.
    - `a failed nightly notifies every active owner once with actor_id system and page_id '' and bumps inbox_seq`.
    - `no backup_runs rows → the watch notifies nobody`.
    - `an ok nightly 37 h old → one backup_stale with snippet backup_stale:37; a second watch the same day adds none`.
    - `a drill 36 days old → one drill_due`.
    - `a system item is listed and counted only for its recipient; a page item still needs the page`.
    - `inbox_hidden "system" → invalid_prefs`.
    - `status answers the owner's session without a backup key; a backup key alone → 401; a membership_admin → 403 forbidden; an agent token → 403 workspace_session_required`.
    - `the watch makes at most 2 D1 calls`; `rows older than 400 days are deleted`.
  - `cron.test.ts`: the existing sum test includes `backup: 2` and stays within `CRON_SUBREQUESTS`.
  - `e2e/backups.spec.ts`: `the owner sees last backup, size and drill on Settings › Yedekler`; `a backup_stale Inbox item opens Settings › Yedekler`; `a member does not see the section, even when it is opened by its tab name`; `the permanent-delete dialog says backups keep the page for up to 6 months`.
- [ ] **Step 2: Run.** `npm test -w worker -- backup-report cron && npx playwright test e2e/backups.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**; Sweep screens `settings-backups`, `settings-backups-empty`, `inbox-system`; spec §4 (`backup_runs`, notifications `system`; permanently deleted pages stay in encrypted backups for up to 6 months and a restore keeps `purged_rows`), §6 (Ayarlar › Yedekler), §12 (cron line: `backup` 2 D1 calls).
- [ ] **Step 4: Run.** `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(backup): run reports, stale-backup and drill alerts in the owner's Inbox, Settings › Yedekler (migration 0032)"`

### Task 4: `tools/backup` — nightly dump, encryption and the manifest

**Files:**
- Create: `tools/backup/package.json` (workspace `@ernation/backup`; scripts `test`, `typecheck`; Task 6 adds `test:e2e`, `drill`), `tools/backup/tsconfig.json`, `src/cli.ts`, `src/target.ts`, `src/crypt.ts`, `src/dump.ts`, `src/migrations.ts`, `src/nightly.ts`, `src/store/types.ts`, `src/store/dir.ts`, `shared/src/backup/manifest.ts`, `test/helpers/age.ts`, `test/fake-target.ts`, `test/dump.test.ts`, `test/nightly.test.ts`, `test/crypt.test.ts`
- Modify: root `package.json` (`workspaces` += `tools/backup`), `package-lock.json`, `shared/src/backup/index.ts`, `.gitignore` (`tools/backup/.tmp/`), `.github/workflows/ci.yml` (`test` job installs `age` before `npm test` — pinned version, SHA-256 checked, as the gitleaks step — and sets `REQUIRE_AGE=1`)

**Interfaces:**
- Consumes: Task 1–3 routes; `Cell`, `Cursor`, constants, `classifyTable` and `DERIVED` from `@ernation/shared`.
- Produces:
  - `type Asset = { set: string; name: string; bytes: number; sha256: string /* of the ciphertext */ }`; `type SegmentItem = [id: string, at: number, bytes: number]`.
  - `type Manifest = { v: 1; id: string /* gece-YYYY-MM-DD[-n] */; created_at: number; origin: string; epoch: string /* meta.epoch at the dump (F9) */; schema_version: string; migrations: { name: string; sha256: string }[] /* F13 */; store_sets: number /* sets in the store after this run's prune, before its uploads (F14) */; d1: Asset /* tar.gz.age: d1/<table>.ndjson for every full table and d1/<table>.ids for every segment table (F10) */; tables: { name: string; kind: 'full' | 'append' | 'segment'; rows: number; plain_sha256: string }[]; appends: { table: string; epoch: string; through: number; parts: Asset[] }[]; segments: { table: string; parts: (Asset & { items: SegmentItem[]; total_bytes: number })[] }[]; files: { id: string; page_id: string; size: number; sha256: string; part: string }[]; file_parts: (Asset & { total_bytes: number })[]; rooms: { page_id: string; sha256: string }[] | null; rooms_part: Asset | null; dangling: { files: string[] }; stats: { requests: number; rows: number; seconds: number; first_night: boolean } }` + `manifestSchema` (zod) in `shared/src/backup/manifest.ts`.
  - `plain_sha256` = SHA-256 of the table's NDJSON (one JSON array per line, paging-key order; segment tables: the night's live items in id order; big cells resolved to their full value, blobs as `{"$b": hex}`). `d1/<table>.ids` = one `[id, bytes, at]` per line, id order.
  - `migrationHashes(names: string[], repoDir: string): Promise<{ name: string; sha256: string }[]>` — SHA-256 of `worker/migrations/<name>` in the checkout; a name missing there is read with `git -C <repoDir> show FETCH_HEAD:worker/migrations/<name>` (the workflow fetches `main` without checking it out); missing in both → `migration_unknown`.
  - `type SetInfo = { name: string; created_at: number; assets: { name: string; bytes: number }[] }`; `interface BackupStore { listSets(): Promise<SetInfo[]>; put(set: string, name: string, file: string): Promise<Asset>; get(set: string, name: string, toFile: string): Promise<void>; deleteSet(set: string): Promise<void> }`; `DirStore(root)` (one folder per set).
  - `class Target { constructor(origin: string, key: string, fetch?: typeof fetch) }` with one method per route; retries 5xx/network 3× (2, 4, 8 s), then throws `TargetError(code)`. Key from `ERNATION_BACKUP_KEY` or Keychain `security find-generic-password -s ernation-backup-key -w`; never logged.
  - `crypt.ts`: `encryptFile(src, dst, recipients: string[]): Promise<void>` (`age -r … -o dst src`), `decryptFile(src, dst, identity: string): Promise<void>`, `tarGz(dir, dst)`, `untarGz(src, dir)`, `tar(dir, dst)`, `untar(src, dir)`; refuses when `age --version` is missing (`age_missing`) or no recipient matches `/^age1[0-9a-z]{58}$/`.
  - `test/helpers/age.ts`: `describeAge(name, fn)` — runs the suite when `age` is on `PATH`; otherwise skips it and prints "age bulunamadı; şifreleme testleri atlandı", unless `REQUIRE_AGE=1`, where it fails (F44).
  - `nightly(ctx: { target: Target; store: BackupStore; recipients: string[]; previous: Manifest | null; now: number; tmp: string; repoDir: string; log(line: string): void; compact?: (m: Manifest) => string[] }): Promise<Manifest>`:
    1. catalog (epoch, migrations hashed with `migrationHashes`) → each `full` table to `d1/<table>.ndjson`, each segment table's `ids` to `d1/<table>.ids` → `d1.tar.gz.age`;
    2. `append` tables: when `previous.epoch === catalog.epoch`, rows after that chain's `through` → one part `changes-<epoch first 8>-<n>.ndjson.gz.age` (none when empty); otherwise a new chain: every row, part numbering restarts, the manifest names the new epoch (F9);
    3. `segment` tables: live items whose `[id, at, bytes]` matches no item of a kept previous part (plus items of parts named by `compact`) → by-id → part(s), items keyed by id + `at` (F31); dead items stay in their parts (pruned with them) and are never restored (F10);
    4. files: rows of the `files` table from step 1 − previous `files` (plus `compact`) → download → `tar` of `<id>` entries → part(s) < 1.9 GiB; size checked against the row, SHA-256 recorded; a 404 goes to `dangling.files`;
    5. rooms: every lagging room's state (`too_large`, `unreadable`, `retrying`) → `rooms.tar.age` (whole, each night);
    6. upload parts to set `parca-<date>`, then `manifest.json.gz` (plain, gzip) and `d1.tar.gz.age` to set `gece-<date>` **last**; `POST /api/backup/report`; `tmp` removed in `finally`. `stats.first_night` is true when `previous` is null.
  - CLI: `ernation-backup nightly --target <origin> --store dir:<path> | github:<repo> [--repo-dir <path>]` (recipients from `AGE_RECIPIENTS`, newline separated; `<repo>` may also come from `ERNATION_BACKUP_REPO`). Exit 0 ok, 1 failure (after reporting `ok: false` with the code).

- [ ] **Step 1: Write the failing tests** (`fake-target.ts`: the `/api/backup` contract over `node:sqlite` with Task 1's byte window, paging-key and piece rules, plus a files map and a room state map; real `age`/`tar` through `describeAge`; a key pair from `age-keygen` in a temp dir).
  - `crypt.test.ts`: `encrypt then decrypt with the identity gives the same bytes`; `a wrong identity fails with age_decrypt_failed`; `an invalid recipient → age_recipient_invalid`.
  - `dump.test.ts`: `NDJSON of a table equals the fake's rows in paging-key order and its sha256 is stable across two dumps`; `a $big text cell (1.7 MB CJK) and a $big blob cell (1.8 MB) are resolved to their full values through 500,000-byte pieces`.
  - `nightly.test.ts`:
    - `a first night stores d1, one changes part, one history part, one files part and the manifest last` (DirStore write order log).
    - `a second night after 3 new pages, 2 new versions and 1 new file uploads only a changes part with the new rows, a history part with 2 items and a files part with 1 file`.
    - `after the change-log epoch changes, the next night starts a new changes chain with every row and the manifest names the new epoch`.
    - `the night's live history ids are in d1.tar.gz.age as d1/history.ids; an item deleted since an older part is not in them`.
    - `a history row rewritten with new bytes and at is fetched again and keyed by id + at`.
    - `the manifest records each migration's name and the sha256 of its file; an unknown migration fails with migration_unknown`.
    - `a file purged after the files table was read is listed as dangling and the run succeeds`.
    - `a target that answers 503 four times fails the run, reports ok false with target_unavailable, and leaves no gece set`.
    - `the log never holds a cell value` (fixture cells are random markers; the captured log has none).
    - `the manifest validates with manifestSchema and holds no title or file name`.
- [ ] **Step 2: Run.** `npm test -w tools/backup`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `npm run typecheck && npm test`, then `REQUIRE_AGE=1 npm test -w tools/backup` and once with `age` removed from `PATH` (`PATH=<path without age> npm test -w tools/backup`). Expected: PASS; without `age` the crypt suites print the skip line; with `REQUIRE_AGE=1` and no `age` they fail.
- [ ] **Step 5: Commit.** `git commit -m "feat(backup-tool): nightly dump with age-encrypted parts, epoch-chained change log, live ids and a plain manifest written last"`

### Task 5: GitHub release store, retention, compaction, watchdog, mirror and the workflows

**Files:**
- Create: `tools/backup/src/store/github.ts`, `src/retention.ts`, `src/compact.ts`, `src/watch.ts`, `src/mirror.ts`, `workflows/yedek.yml`, `workflows/izle.yml`, `scripts/new-backup-key.sh`, `test/fake-github.ts`, `test/github-store.test.ts`, `test/retention.test.ts`, `test/watch.test.ts`, `test/key-script.test.ts`, `test/workflows.test.ts`
- Modify: `tools/backup/src/cli.ts` (`prune`, `watch`, `mirror`; `nightly` lists sets, prunes, then dumps)

**Interfaces:**
- Consumes: Task 4 `BackupStore`, `Manifest`, `nightly`.
- Produces:
  - `GitHubReleaseStore(repo: string, token: string, fetch?: typeof fetch) implements BackupStore` — set = release with tag = set name (`prerelease: true`, `make_latest: 'false'`, target the default branch), created on first `put`; upload to `uploads.github.com` with `Content-Length` from the file (streamed); `deleteSet` deletes the release **and** `git/refs/tags/<set>`; list paginates 100 per page; 403/429 with `Retry-After` or `x-ratelimit-reset` waits, 5 tries.
  - `keptManifests(ids: { id: string; created_at: number }[], now: number): Set<string>` — 7 newest; newest per ISO week for the 4 newest weeks; newest per calendar month (UTC) for the 6 newest months.
  - `prunePlan(sets: SetInfo[], manifests: Manifest[], now: number, previous: Manifest | null): { deleteSets: string[]; refused: 'prune_limit' | 'prune_store_shrank' | null }` (F14) — candidates: `gece-*` not kept; `parca-*` not referenced by a kept manifest and older than 48 h. Never any of the 7 newest `gece-*`. More than 10 candidates → `refused: 'prune_limit'`, `deleteSets: []`. `sets.length < previous.store_sets` → `refused: 'prune_store_shrank'`, `deleteSets: []`. A refusal is logged with its code and fails the run after the dump (exit 1, reported as `ok: false`).
  - `nightly` order: `listSets` → `prunePlan` → deletes → `store_sets` = sets left → dump and uploads as in Task 4.
  - `compactPlan(m: Manifest, now: number): string[]` — part names (segment or files) older than 30 days whose referenced bytes are < 50 % of `total_bytes`; `nightly` re-fetches their live items from the target (no decryption) so the old part becomes unreferenced.
  - `watch(store, now, { deep: boolean }): Promise<{ ok: boolean; problems: string[] }>` — newest `gece-*` ≤ 30 h old; every asset the newest manifest names exists with its recorded size; `deep` downloads them and checks ciphertext SHA-256. Exit 1 with Turkish lines ("En yeni yedek {hours} saat önce alınmış.", "Eksik parça: {set}/{name}").
  - `mirror({ from: BackupStore; to: DirStore; now })` — copies kept sets missing locally, then applies `prunePlan` locally.
  - `workflows/yedek.yml` (copied into `<yedek-deposu>` by the user/controller; F14, F26): `on: schedule '47 3 * * *', workflow_dispatch`; `concurrency: { group: yedek, cancel-in-progress: false }`; `permissions: contents: write`; `runs-on: ubuntu-24.04`, `timeout-minutes: 90`; steps: fail at once unless `vars.ERNATION_REF` is a 40-hex SHA; `actions/checkout` of `ErtugrulGaziAKCAN/ernation` at `ref: ${{ vars.ERNATION_REF }}`, `path: ernation`, `persist-credentials: false`; `git -C ernation fetch --depth 1 origin main` (migration hashes only; never checked out); setup-node from `ernation/.nvmrc`; install age (pinned version + SHA-256); then, with `working-directory: ernation`, `npm ci --ignore-scripts` and `npx tsx tools/backup/src/cli.ts nightly --target https://ernation.chairman-atlas.workers.dev --store github:${{ github.repository }} --repo-dir .` with env `ERNATION_BACKUP_KEY: ${{ secrets.ERNATION_BACKUP_KEY }}`, `GITHUB_TOKEN: ${{ github.token }}`, `AGE_RECIPIENTS: ${{ vars.AGE_RECIPIENTS }}`. No `upload-artifact`, no `set -x`. `workflows/izle.yml`: `'15 9 * * *'` → `watch --store github:${{ github.repository }}`, plus `--deep` when `date +%u` is 7; checkout as in `yedek.yml`.
  - `scripts/new-backup-key.sh <yedek-deposu> [--staging]` (F25, F26): `set -euo pipefail`; key = `erb_` + 32 random bytes base64url (`openssl rand`); pipes the key to `gh secret set ERNATION_BACKUP_KEY --repo <yedek-deposu>` and its SHA-256 hex to `npx wrangler secret put BACKUP_KEY_SHA256 --config worker/wrangler.jsonc`, all on stdin; with `--staging` also `… --env staging`, skipped with the line "Hazırlık ortamı yok; atlandı." when `npx wrangler deployments list --env staging` fails; prints only "Yedek anahtarı kaydedildi (GitHub + Worker)." (plus the skip line).
- [ ] **Step 1: Write the failing tests.**
  - `github-store.test.ts` (`fake-github.ts` = in-memory releases API): `put creates the release once and uploads with Content-Length`; `deleteSet removes the release and its tag`; `listSets walks 3 pages`; `a 429 with Retry-After 2 waits and retries`.
  - `retention.test.ts`:
    - `90 nightly manifests keep 7 + 4 weekly + 6 monthly = at most 17, the newest always`.
    - `a parca set referenced only by a dropped manifest is deleted`; `a parca set without a manifest is kept for 48 h then deleted`.
    - `prune never deletes any of the newest 7 gece sets`; `more than 10 sets to delete → refused prune_limit and nothing is deleted`; `a store listing fewer sets than the previous run recorded → refused prune_store_shrank`.
    - `the manifest is uploaded last` (nightly against `fake-github`: the `gece` set appears after every `parca` asset).
    - `a files part 40 days old with 30 % live bytes is compacted: its live files go to tonight's part and the old part is pruned once unreferenced`.
  - `watch.test.ts`: `watch fails when the newest manifest is older than 30 h`; `a missing asset is named`; `deep finds a ciphertext whose sha256 differs`; `mirror copies kept sets and prunes the local copy the same way`.
  - `key-script.test.ts` (fake `gh`, `npx`, `openssl` on `PATH` record argv and stdin): `the key never appears on stdout, stderr or argv; gh receives the key and wrangler its sha256 on stdin, for production, and for staging only with --staging`; `--staging with no staging deployment prints the skip line and exits 0`.
  - `workflows.test.ts`: `yedek.yml pins vars.ERNATION_REF, sets persist-credentials false, runs npm ci --ignore-scripts and names no repository but the public ernation repo and github.repository`; `izle.yml checks out the same pinned ref`.
- [ ] **Step 2: Run.** `npm test -w tools/backup -- github-store retention watch key-script workflows`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `npm run typecheck && npm test -w tools/backup`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(backup-tool): private GitHub release store, guarded retention and compaction, watchdog, mirror and pinned workflow templates"`

### Task 6: Restore, check report, file heal, the local drill and the runbook

**Files:**
- Create: `worker/src/backup/restore.ts`, `worker/test/backup-restore.test.ts`, `tools/backup/src/rundir.ts`, `src/migrate.ts`, `src/restore.ts`, `src/check.ts`, `src/heal.ts`, `src/crosscheck.ts`, `test/restore.test.ts`, `test/migrate.test.ts`, `test/e2e-local.test.ts`, `docs/YEDEK.md`
- Modify: `worker/src/backup/routes.ts`, `worker/src/backup/maintenance.ts` (`RESTORE_MODE` implies maintenance), `worker/src/backup/report.ts` (status `restoring`), `web/src/settings/Backups.tsx` (banner), `web/src/api.ts`, `worker/src/env.ts` (`RESTORE_MODE?: string`), `tools/backup/src/cli.ts` (`migrate`, `restore`, `check`, `heal`, `drill`, `rewind-sql`), `tools/backup/package.json` (`test:e2e`, `drill`), root `package.json` (`"drill": "npm run drill -w tools/backup"`), `e2e/serve.mjs` (`startLocalWorker({ port, state, vars })` factored out, keeping `E2E_PORT`/`E2E_STATE`/`E2E_OUTPUT`; skip if Plan 8's helper already takes these), `.gitignore` (`e2e/.state-backup-src/`, `e2e/.state-backup-dst/`), `.github/workflows/ci.yml` (new job `backup-e2e`: install `age` as in `test`, `REQUIRE_AGE=1`, `npm ci`, `npm run test:e2e -w tools/backup`, timeout 15 min), `docs/KURULUM.md` (§10 Yedek kurulumu), `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, spec §13 (written once, design), §14

**Interfaces:**
- Consumes: Tasks 1–5; `bumpEpoch`, `bumpRoomsEpoch`, `rewindEpochSql`, `Workspace.resetAfterRewind`, `recountFilesBytes`, `filesStub(env, shard)`, `DERIVED`; `startLocalWorker`.
- Produces (worker, backup key; restore-mode routes 404 unless `env.RESTORE_MODE === 'on'`):
  - `RESTORE_MODE === 'on'` implies maintenance (F22): `maintenanceBlocks(req, env)` also blocks when it is on, unless the request carries a valid backup key, and `isMaintenance(env)` (rooms, cron, Workspace DO alarm) is true when it is on. `GET /api/backup/status` gains `restoring: boolean`; Settings › Yedekler shows the banner "Geri yükleme sürüyor; çalışma alanı kapanana kadar salt okunur." / "A restore is in progress; the workspace is read-only until it closes."
  - `POST /api/backup/restore/open` → when `_restore_state` exists, answers again (resume); otherwise `users` must be empty (else 409 `restore_target_not_empty`); creates `_restore_state(k TEXT PRIMARY KEY, v TEXT)`, `_restore_cells(tbl, key, col, off INTEGER, data BLOB, PRIMARY KEY (tbl, key, col, off))` and `_restore_triggers(seq INTEGER PRIMARY KEY, name, sql)`; copies every trigger's `sql` from `sqlite_schema` into `_restore_triggers` and drops the triggers (F4, F19) → `{ schema_version, migrations }`.
  - Every other restore route without `_restore_state` → 409 `restore_not_open`.
  - `POST /api/backup/restore/rows/:table` body = JSON array of `Cell[]` rows (≤ 1,500,000 bytes, must start with `[`) → one batch: `PRAGMA defer_foreign_keys = ON`, `INSERT INTO "t" (cols…) SELECT … FROM json_each(?1) WHERE true ON CONFLICT DO NOTHING`, decoding `{$b}` with `unhex` and inserting `''`/`X''` placeholders for `{$big}`; the rowid column only for tables with no PRIMARY KEY → `{ inserted: number; rows_written: number }`. Never `INSERT OR REPLACE` (F3).
  - `POST /api/backup/restore/cell/:table/:column?key=<JSON Cursor>&offset=<source bytes>&last=1` body = one hex piece (≤ 1,000,000 hex characters) → a `_restore_cells` row with `unhex(piece)`; on `last` a plain `UPDATE` sets the cell to `CAST(group_concat(data, '') AS BLOB)` over its rows in `off` order (cast to TEXT for `t` cells) and deletes them (F5).
  - `PUT /api/backup/restore/files/:id?page=&size=` → `Files.put` on `filesStub(env, row.shard)` (F15). **Heal** (any mode): allowed when a `files` row with that id, page and size exists and `Files.has([id])` on its shard is empty; otherwise 409 `file_exists` / 404 `file_not_found`.
  - `PUT /api/backup/restore/rooms/:id/state?size=` → `PageRoom.importState`.
  - `GET /api/backup/restore/fts` → `{ pages: number /* COUNT(*) FROM pages */; indexed: number /* COUNT(*) FROM pages_fts_docsize */; integrity: 'ok' | 'failed' /* INSERT INTO pages_fts (pages_fts) VALUES ('integrity-check') */ }` (F20).
  - `POST /api/backup/restore/close { reset_rooms?: boolean }` → one batch: recreate the triggers from `_restore_triggers` in `seq` order, `INSERT INTO pages_fts (pages_fts) VALUES ('rebuild')`, `bumpEpoch`, `bumpRoomsEpoch` when `reset_rooms`, `UPDATE file_shards SET full_bytes = NULL`, drop `_restore_cells`, `_restore_triggers` and `_restore_state`; then `recountFilesBytes(env.DB)` (F16), the FTS `integrity-check`, and `Workspace.resetAfterRewind()` (F11) → `{ fts: 'ok' | 'failed' }`.
- Produces (tool):
  - `runDir(opts: { flag?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string` (F36) — `--run-dir` when given; macOS `~/Library/Application Support/ErNation/yedek`; Linux `$XDG_STATE_HOME/ernation/yedek` or `~/.local/state/ernation/yedek`; created with mode 0700. Tests always pass a temp dir.
  - `migrate(ctx: { manifest: Manifest; repoDir: string; upto: 'manifest' | 'all'; d1: string; where: { local: { persistTo: string } } | { remote: { env?: 'staging' } }; tmp: string }): Promise<{ applied: string[] }>` (F13) — first checks that every manifest migration exists in `repoDir/worker/migrations` with the same SHA-256, else `restore_schema_mismatch` "Bu yedeğin göçü {name} bu depoda yok ya da içeriği farklı."; `upto 'manifest'` copies exactly those files to `tmp/migrations`, writes a temp wrangler config (the repo's `worker/wrangler.jsonc` with `migrations_dir` pointing there) and runs `wrangler d1 migrations apply`; `upto 'all'` runs it with the repo's config. CLI `ernation-backup migrate --manifest <id> --upto manifest|all --d1 <name> (--local --persist-to <dir> | --remote [--env staging])`.
  - `restoreOrder(catalog): string[]` — topological by `foreign`, ties by name; cycles keep catalog order (rows go in with deferred keys).
  - `restore(ctx: { manifestId: string; store: BackupStore; target: Target; identity: string; runDir: string; budget: number /* default 50_000 */; filesMaxBytes?: number; resetRooms: boolean; repoDir: string }): Promise<{ done: boolean; rowsWritten: number; skippedFiles: string[] }>` — refuses `restore_schema_mismatch` by `migrate`'s check; decrypts into `<runDir>/restore/<manifest>/` (deleted on success); restores only the append chain whose `epoch` equals `manifest.epoch` (F9) and only segment items listed in the night's `d1/<table>.ids` (F10); ledger `restore-ledger.json` (table + cursor, files done, rooms done, rows written per UTC day); stops with exit **75** "Günlük D1 yazma bütçesi doldu ({n}); 03:00'ten (TSİ) sonra aynı komutla devam edin." when the next body would pass the budget; `filesMaxBytes` restores files in id order until the sum would pass it and lists the rest.
  - `check(ctx: { manifestId; store; target; identity; tmp }): Promise<{ diffs: { table?: string; file?: string; kind: 'rows' | 'hash' | 'missing' | 'size' | 'fts' | 'derived' }[]; warnings: { kind: 'dangling'; table: string; column: string; count: number }[] }>` — re-dumps the target with Task 4's dump; compares `rows` and `plain_sha256` per table except `DERIVED` values, which are compared by rule (F18): `epoch` and `rooms_epoch` differ from the manifest's, `files_bytes` and `file_shards` equal a recount of the restored files, `d1_migrations` by name + hash; segment tables: only the night's ids; each restored file's SHA-256; room states; `fts.indexed === fts.pages && fts.integrity === 'ok'` (F20); dangling references (`pages.parent_id`, `files.page_id`, `history.page_id`, `comments.page_id` pointing nowhere) are warnings. Writes `report.md` (Turkish: Özet, Farklar, Uyarılar, Atlanan dosyalar, Sonraki göçler; counts and ids only) and `report.json`; exit 0 only when `diffs` is empty; `--report-to <origin>` posts `{ kind: 'drill', ok }`.
  - `heal(ctx: { manifestId; store; target; identity })` — `files` ids from the target's dump → `files/missing` → re-uploads those from the backup parts into each row's shard; prints counts and the orphan count from `files/orphans` (`--prune-orphans` is not offered; orphans are only reported).
  - `ernation-backup rewind-sql` prints one line, `npx wrangler d1 execute ernation --remote --command "<rewindEpochSql()>"` (F8).
  - `crosscheck(ctx: { target: Target /* production */; runDir: string; tmp: string; repoDir: string }): Promise<{ tables: { name: string; equal: boolean }[] }>` (F34) — for each `full` table (never virtual, shadow or skip tables) `npx wrangler d1 export ernation --remote --table <t> --no-schema --output <tmp>/<t>.sql`; loads them into a second local D1 migrated from `worker/migrations` up to production's current catalog migrations; dumps that local D1 through a local Worker's door with Task 4's `dump`; compares each table's `plain_sha256` with a door dump of production taken right after the exports (the nightly's dump path); a table that differs is exported and dumped once more and is reported only if it still differs.
  - `drill` script: `startLocalWorker` with `RESTORE_MODE=on` on `BACKUP_E2E_PORT` and a fresh state dir under `<runDir>/drill/`; `migrate --upto manifest --local`; `restore` (no budget, no files limit) of the newest manifest from `--store` (`github:<repo>` from `ERNATION_BACKUP_REPO` by default); `close`; `check`; `migrate --upto all --local`, recorded in the report as "Sonraki göçler sorunsuz uygulandı: {n}" / "later migrations applied cleanly: {n}" (a failure is a diff); `--report-to https://ernation.chairman-atlas.workers.dev`; with `--export-crosscheck`, which is on by default when `<runDir>/drill-state.json` has no `crosscheck_at` or it is over 90 days old, `crosscheck` runs and its result is part of the report; stops the Worker and deletes the state dir.
- `docs/YEDEK.md` (Turkish, numbered, exact commands, `<yedek-deposu>` for the private repo):
  - **0 Ne yedekleniyor / ne yedeklenmiyor:** C9; unsent edits in device copies are dropped after a rewind or restore (F6); Workspace database versions pending at the failure (≤ 10 min) are lost (F11); not rewound by Time Travel: `OAUTH_KV`, Files chunks (uploads after the point become orphans), device copies (dropped) (F28); "Kalıcı olarak silinen sayfalar şifreli yedeklerde en çok 6 ay kalır; geri yükleme o geceye döner." and a restore keeps `purged_rows` (F33).
  - **1 Zaman yolculuğu** (F28): (1) `npx wrangler secret put MAINTENANCE` (value `on`); (2) `npx wrangler d1 time-travel info ernation`, then `npx wrangler d1 time-travel restore ernation --timestamp=…` (keep the printed undo bookmark); (3) `npx wrangler d1 migrations apply ernation --remote`; (4) the command printed by `ernation-backup rewind-sql`; (5) `POST /api/backup/workspace/reset` with the backup key (`curl` line); (6) `npx wrangler secret delete MAINTENANCE`; (7) `ernation-backup heal`.
  - **2 Tek sayfa:** geçmiş ve çöp kutusu.
  - **3 Felaket** (F13; never an older commit): stop merges to `main`; `npx wrangler d1 create ernation-yeni`; `ernation-backup migrate --upto manifest --remote --d1 ernation-yeni`; `npx wrangler secret put RESTORE_MODE` (value `on`); in a clean checkout of `main`'s HEAD, point `database_id` at the new D1 and run `npx wrangler deploy` (no migration step); `restore` over days; `check`; `ernation-backup migrate --upto all --remote --d1 ernation-yeni`; commit the new `database_id` to `main` (Workers Builds deploys as usual); `npx wrangler secret delete RESTORE_MODE`; people sign in again, AI connectors reconnect.
  - **4 Aylık prova** (`npm run drill`) and the staging check (`--env staging`: `RESTORE_MODE` secret, `migrate --upto manifest`, `restore --files-max-bytes 200000000`, `check`, `migrate --upto all`, secret delete, cleanup).
  - **5 Anahtarlar:** two `age` identities, backup key rotation with `new-backup-key.sh <yedek-deposu> [--staging]`, a retired age key is kept until its last night is pruned (6 months).
  - **6 Yerel kopya** (`mirror`).
  - **7 Sorun giderme:** exit codes 1 and 75; `age_decrypt_failed`, `restore_schema_mismatch`, `migration_unknown`, `prune_limit`, `prune_store_shrank`; the manual fallback `npx wrangler d1 export ernation --remote --table <t> --no-schema` per `full` table with the schema from `worker/migrations`, run off-peak because an export blocks D1 (F34).
- `docs/KURULUM.md` §10: `<yedek-deposu>`, the variables `ERNATION_REF` and `AGE_RECIPIENTS`, the secret `ERNATION_BACKUP_KEY`, the Worker secret `BACKUP_KEY_SHA256`, the workflow copies, the move of `ERNATION_REF` after each reviewed release.
- New error codes: `restore_target_not_empty` 409 "Geri yükleme yalnız boş bir veritabanına yapılır."; `restore_not_open` 409 "Açık bir geri yükleme yok."; `file_exists` 409 "Bu dosyanın baytları zaten var.".

- [ ] **Step 1: Write the failing tests.**
  - `backup-restore.test.ts`:
    - `restore routes are 404 without RESTORE_MODE`; `RESTORE_MODE on: a session PATCH → 503 maintenance; the backup key's restore routes work; status says restoring`.
    - `open on a database with users and no _restore_state → 409 restore_target_not_empty; a second open resumes`.
    - `open copies and drops every trigger; close recreates them in order and rebuilds pages_fts`.
    - `rows round-trip: dump answer → restore body → identical row and types, including pages.rid, changes.seq and history by id`.
    - `re-sending a users window after its children keeps every child row` (`teamspace_members`, `favorites`, `notifications`, `api_tokens`).
    - `restored rows keep databases.version, schema_version and pages.dbv equal to the dump`.
    - `a 1.8 MB blob and a 1.7 MB CJK text cell sent in hex pieces of 500,000 source bytes are set byte-identical`; `a 1,500,000-byte dump window is accepted as one restore body`.
    - `notifications rows insert before their users thanks to deferred keys`.
    - `heal writes a file whose chunks are missing into the row's shard and refuses one that exists (file_exists) or has no row`.
    - `fts answers pages, indexed and integrity ok after close`.
    - `close recounts files_bytes, clears file_shards.full_bytes, sets a new random epoch, leaves rooms_epoch unless reset_rooms, drops every _restore_ table and resets the Workspace DO`.
    - `after close, rows → 409 restore_not_open; the restored meta holds no restore bookkeeping`.
  - `migrate.test.ts`: `upto manifest applies exactly the manifest's migrations from a temp copy; upto all applies the rest`; `restore_schema_mismatch when the manifest names a migration the checkout lacks or whose file hash differs; a checkout with a newer migration passes`.
  - `restore.test.ts` (fake target + DirStore):
    - `restoreOrder puts users before notifications`.
    - `the budget stops with exit 75 and --resume continues from the ledger without duplicates`.
    - `filesMaxBytes restores files until the limit and lists the rest`.
    - `a wrong identity fails with age_decrypt_failed before any request`.
    - `only the changes chain of the manifest's epoch is restored`.
    - `history items not in the night's ids are not restored even when their part is kept`.
    - `check compares DERIVED values by rule and reports zero diffs for an exact restore; a changed cell is a diff`.
    - `a row whose parent was written after the parent's table was read is a warning, not a diff`.
    - `runDir defaults per platform and is created 0700`.
    - `rewind-sql prints one wrangler command whose SQL sets both epochs to fresh values`.
    - `crosscheck compares the exported tables with a door dump and re-reads a table that changed in between once` (fake `wrangler` on `PATH`).
  - `e2e-local.test.ts` (`npm run test:e2e -w tools/backup`; two local Workers through `startLocalWorker` on `BACKUP_E2E_PORT` (default 8851, source) and `BACKUP_E2E_PORT + 1` (8852, `RESTORE_MODE=on`), state dirs `e2e/.state-backup-src` and `e2e/.state-backup-dst`, real `age`): seeds the source through its API (owner, teamspace, 30 pages with Turkish bodies, one 1.7 MB CJK page, a database with 50 rows, versions including a 1.8 MB snapshot, a thread, a 3 MB file, an empty file, an oversize room, a permanently deleted page): `the fixture workspace restores with zero diffs`; `a second nightly after edits uploads only deltas and restores with zero diffs`; `heal brings back a file whose chunks were deleted on the source`.
- [ ] **Step 2: Run.** `npm test -w worker -- backup-restore && npm test -w tools/backup -- restore migrate && npm run test:e2e -w tools/backup`. Expected: FAIL.
- [ ] **Step 3: Implement**, write `docs/YEDEK.md` and `docs/KURULUM.md` §10, write spec §13 once (design; F49): Time Travel 7 gün + the rewind steps; the encrypted nightly in a private repo; retention; restore, drill and cross-check; what is not backed up; permanently deleted pages stay in encrypted backups for up to 6 months (F33). Add to §14: "Yedek alınamazsa sahibe Gelen Kutusu bildirimi; geri yükleme günlük yazma bütçesiyle günlere yayılır; geri dönüşte cihazlardaki gönderilmemiş değişiklikler ve bekleyen veritabanı sürümleri atılır."
- [ ] **Step 4: Run.** `npm run typecheck && npm test && REQUIRE_AGE=1 npm run test:e2e -w tools/backup`. Expected: PASS; record the e2e restore's `rows_written` per page and per history row in the facts file.
- [ ] **Step 5: Commit.** `git commit -m "feat(backup): restore-mode routes without triggers or REPLACE, budgeted resumable restore, migration-exact drill, check report, file heal and the runbook"`

### Task 7: Whole-workspace export (owner only)

**Files:**
- Create: `worker/src/export/workspace.ts` (plan, pages and files routes under Plan 6's rule), `worker/test/export-workspace.test.ts`, `web/src/io/workspace-export.ts`, `web/src/settings/WorkspaceExport.tsx`, `web/test/workspace-export.test.ts`, `e2e/collab-export-workspace.spec.ts`
- Modify: `worker/src/export/routes.ts` (mount), `web/src/settings/WorkspaceGeneral.tsx` (entry), `web/src/api.ts`, `desktop/src/downloads.js` (part dialog title, `zip` filter), `desktop/src/main.js` (only if Step 3's check needs the `fileSystem` permission), `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `worker/bench/mcp-cpu.mjs`, spec §6, parity §2.19

**Interfaces:**
- Consumes: Plan 6 Task 9 `zipParts`, `toCsv`, `safeName`, `exportBlocks`, `runExport` pieces, `POST /api/export/pages` chunk rule (≤ 50 ids, 1,500,000 bytes), the masked `Workspace.exportCsv` (1,000 rows/call), `myAclsSql`/`rankOnPageSql` unchanged.
- Produces:
  - Scope (P9-R3, F2): every live page on which the owner's rank is at least `view` — Plan 6's export rule (`myAclsSql`/`rankOnPageSql`) run workspace-wide. No visibility rule of its own (AGENTS.md); a private teamspace the owner is not in, a custom-ACL page that excludes the owner and another member's private page not shared with the owner are never in it; a page shared with the owner is in it, as in the app.
  - Owner web session only: others 403 `export_owner_only`; agents 403 `workspace_session_required`.
  - `POST /api/export/workspace/plan { cursor?: string }` → `{ spaces: { id: string; kind: 'teamspace' | 'private'; name: string; archived: boolean }[] /* first call; spaces of in-scope pages */; pages: { id; parent_id; kind; title; icon; space_id; bytes: number /* length(CAST(content_md AS BLOB)) + SUM(files.size) */ }[]; next: string | null }`, ≤ 2,000 pages per call; more than **50,000** → 413 `export_too_large { max: 50000 }`.
  - `POST /api/export/workspace/pages { ids }` and `GET /api/export/workspace/files/:page/:file` — Plan 6's chunk and stream rules under the same scope (an id outside it is dropped silently / 404 `file_not_found`).
  - Database CSVs come from Plan 6's masked `exportCsv` with no `scope` flag: rows the owner cannot open are left out, as in the app.
  - Web: `runWorkspaceExport(opts: { files: boolean; folders: boolean }, deps: { pickDirectory?: () => Promise<FileSystemDirectoryHandle | null>; download(blob: Blob, name: string): void }): AsyncGenerator<{ done: number; total: number; part: number }, { parts: number; problems: string[] }>` — layout `<Çalışma alanı>/<Teamspace>/<Sayfa>.md`, `<Çalışma alanı>/Özel/…`, archived teamspaces as `<Teamspace> (arşiv)`; databases `DB.csv` + `DB/<row>.md`; files next to their page. Parts are planned before the first one is written: pages in plan order are packed by their `bytes` so that each part's planned bytes stay ≤ 480 MB of `EXPORT_PART_BYTES = 500 * 1024 * 1024`, which fixes `{total}`. Each part has the same root folder, so extracting every part into one folder rebuilds the tree; part 1 holds `OKUBENI.txt` / `README.txt` saying so and that only pages the owner can open are included. Parts go to a folder chosen with `showDirectoryPicker` when it is available (Chromium; Electron per Step 3), else are downloaded one after another as `ErNation-YYYY-MM-DD-parca-<n>-<total>.zip`. A failed file is skipped and listed; "İptal" aborts.
  - Desktop (F35): `downloads.js` titles the Save dialog "Parça {n}/{total}" for a name matching `ErNation-YYYY-MM-DD-parca-<n>-<total>.zip` and adds a `zip` filter.
  - Settings › Çalışma alanı › Genel: "Çalışma alanını dışa aktar" / "Export all workspace content" (N); dialog "Markdown ve CSV", "Dosyaları ve görselleri dahil et", "Alt sayfalar için klasör oluştur", "Yalnız açabildiğiniz sayfalar dahil edilir; tam kopya gece yedeğindedir." / "Only pages you can open are included; the nightly backup holds the full copy." (O), progress "Hazırlanıyor… {done}/{total} · parça {part}" / "Preparing… {done}/{total} · part {part}".
- New error codes: `export_owner_only` 403 "Tüm çalışma alanını yalnız sahip dışa aktarabilir."
- [ ] **Step 1: Write the failing tests.**
  - `export-workspace.test.ts`: `a page of a private teamspace the owner is not in is not in the export`; `a page whose custom ACL excludes the owner is not in the export`; `a member's private page shared with the owner is in the export`; `another member's unshared private page is not in the export`; `the owner's own private pages are in it`; `a membership_admin → 403 export_owner_only; an agent token → 403 workspace_session_required`; `2,500 pages come in 2 plan calls with no repeats`; `50,001 pages → export_too_large`; `the database CSV leaves out rows the owner cannot open, as Plan 6's exportCsv does`; rows read per plan call (record).
  - `workspace-export.test.ts`: `two teamspaces and a private page give the expected paths`; `1.2 GB of planned bytes gives parts 1/3, 2/3 and 3/3 before the first part is written`; `files past 500 MB start part 2 with the same root and part 1 holds OKUBENI.txt`; `with a directory handle the parts are written there and nothing is downloaded`; `without one the parts are downloaded as ErNation-YYYY-MM-DD-parca-<n>-<total>.zip`.
  - `e2e/collab-export-workspace.spec.ts`: `the owner exports the workspace and the ZIP holds the teamspaces the owner can open and the owner's private page, but not the member's unshared private page nor a private teamspace the owner is not in`; `a member does not see the entry`.
- [ ] **Step 2: Run.** `npm test -w worker -- export-workspace && npm test -w web -- workspace-export && npx playwright test e2e/collab-export-workspace.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Check `showDirectoryPicker` in the Electron shell (`npm run dev -w desktop`, DevTools: `typeof window.showDirectoryPicker` and one pick); if it is refused, grant the `fileSystem` permission for the app origin in `main.js`'s `setPermissionRequestHandler`/`setPermissionCheckHandler`; if it still fails, the fallback applies. Sweep screens `settings-export-workspace`, `export-workspace-progress`; bench `POST /api/export/workspace/plan` (2,000 pages) ≤ 10 ms; spec §6 (Ayarlar › Genel dışa aktarma; only pages the owner can open), parity §2.19 row → "yapıldı (Plan 9): yalnız sahibin açabildiği sayfalar".
- [ ] **Step 4: Run.** `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(io): owner-only export of every page the owner can open, in ZIP parts"`

### Task 8: Go live (controller)

No new code. After the final whole-branch review of `plan-09-backup`, follow `docs/KURULUM.md` §10 and `docs/YEDEK.md`; each item is a ledger checkpoint (`.superpowers/sdd/2026-12-01-ernation-09-backup/`). **(kullanıcı)** marks user steps; they go to the morning summary (P8-R7). `<yedek-deposu>` is the private repo name recorded in `HANDOFF-local.md`.

- [ ] **1.** Merge the PR into `main` when CI (test, e2e, sweep, secrets, backup-e2e) is green; Workers Builds applies **0031–0032** (the numbers Task 0 fixed). Record `npx wrangler d1 info ernation` before and after.
- [ ] **2. (kullanıcı)** Create the private repo `<yedek-deposu>` with one README commit; Actions on; Settings › Actions › Workflow permissions "Read and write". The controller records its name in `HANDOFF-local.md` only.
- [ ] **3. (kullanıcı)** `brew install age`; `age-keygen -o "$HOME/Library/Application Support/ErNation/yedek/kimlik.txt"` and a second recovery key printed and stored offline; both identities into the password manager; `chmod 600`; the two public `age1…` lines into `gh variable set AGE_RECIPIENTS --repo <yedek-deposu> < recipients.txt`. Never pasted in chat.
- [ ] **4. (kullanıcı)** `tools/backup/scripts/new-backup-key.sh <yedek-deposu> --staging` (sets the GitHub secret and the production Worker secret, and the staging one when staging exists; prints nothing secret).
- [ ] **5.** **(kullanıcı)** `gh variable set ERNATION_REF --repo <yedek-deposu> --body <merged main SHA>`. Copy `tools/backup/workflows/yedek.yml` and `izle.yml` into `<yedek-deposu>`'s `.github/workflows/` (**kullanıcı approves** the controller pushing to the private repo, or does it). Run `yedek` by `workflow_dispatch`; it must end green with a `gece-*` and a `parca-*` release; Settings › Yedekler shows it. Record minutes, bytes, requests and rows read (`npx wrangler d1 insights` / dashboard) as the **first night**, separately from the steady state (F46).
- [ ] **6. First drill (kullanıcı runs; the identity stays on the Mac).** Off-peak, after `npx wrangler login`: `npm run drill` (first drill → `--export-crosscheck` on) → `report.md` with zero diffs, the cross-check equal and "Sonraki göçler sorunsuz uygulandı"; Settings › Yedekler shows the drill. Then the staging check: if `npx wrangler deployments list --env staging` fails, recreate staging (D1 `ernation-staging` + deploy from a clean checkout of the merged `main` SHA) and rerun `new-backup-key.sh <yedek-deposu> --staging` (**kullanıcı**); `npx wrangler secret put RESTORE_MODE --env staging` (value `on`); `ernation-backup migrate --upto manifest --remote --env staging`; `restore --files-max-bytes 200000000 --d1-write-budget 50000` (several days if needed); `check`; `ernation-backup migrate --upto all --remote --env staging`; `npx wrangler secret delete RESTORE_MODE --env staging`; cleanup per `docs/YEDEK.md` §4. Record rows written per page and days.
- [ ] **7. (kullanıcı)** GitHub › Settings › Notifications › Actions: "Send notifications for failed workflows only" on (watchdog emails). Branch protection: add `backup-e2e` to required checks (`gh api` as in KURULUM §6; **kullanıcı approves**).
- [ ] **8. Rewind rehearsal on staging only** (never production): follow `docs/YEDEK.md` §1 with `--env staging` (`MAINTENANCE` secret, Time Travel restore, migrations apply, `rewind-sql` with `--env staging`, workspace reset, secret delete, heal); an open editor on staging must show the restored notice and the rewound text.
- [ ] **9. Desktop export check (kullanıcı, manual; F35).** In the desktop app, export a workspace with more than 500 MB of files: one folder picker writes every part, or each Save dialog is titled "Parça {n}/{total}". Record which path ran.
- [ ] **10.** Next morning: `izle` green; `backupWatch` silent. After 8 nights: retention keeps 7 + the week's newest; no `parca-*` older than 48 h is unreferenced; no prune refusal in the logs.
- [ ] **11. Spec as built (F49).** §12: measured nightly (first night and steady state separately) and restore costs; §13: only the "as built" deltas to Task 6's text; §2: backup destination row, private repo Actions ≈ 2,000 min/month, encrypted; §3: cron "yedek" = watch only, the backup runs in GitHub Actions; §16: Plan 9 done; parity §2.17 "Yedekten geri yükleme" and §2.19 "Tüm çalışma alanını dışa aktarma" → done; facts file updated.
