# ErNation Plan 7 — Atlas Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-01-ernation-07-atlas.md`. Execution method: **subagent-driven** (Task 2's object model and Task 3's data-source routes fix the shapes every later task and both consumers depend on; a shipped mistake leaks rows to tokens or silently breaks the team's Atlas).

**Starts after Plans 5 and 6.** Plan 7 branches from `main` only after Plan 5 (every task, and Plan 5b if it has landed) and Plan 6 are merged. PR #8 is already on `main` (`bd5c16e`: `0021_purged_rows.sql`, `purgeStatements`, live-page file reservations). Several interfaces this plan consumes exist only as drafts today (Plan 5 Tasks 6–13, Plan 5b, Plan 6 search, threads, links and backfill): Tasks 3, 5 and 6 begin with a Step 0 that re-reads the merged signatures before writing (P7-R49/F42).

**Goal:** Chairman Atlas and the `/chairman-memory` AI workflow read and write ErNation instead of Notion with as little change on their side as possible: a Notion-shaped REST API (`/v1`) with integration tokens, capabilities and rate limits, a view API, MCP parity including SQL mode, change-log-driven incremental sync for the Web Atlas, a private compatibility suite built from the real Atlas and skill calls, and the Atlas and skill changes on branches of the `chairman-atlas` repo — inside the free plan.

**Scope decision (stated up front).**
- Parity §2.20 assigns every API and MCP row to Plan 7, and P4-R2 moved the Notion-shaped REST, the view API and SQL mode here. Atlas today speaks Notion's REST API (`Notion-Version: 2025-09-03`); the skill speaks Notion's MCP. So ErNation answers Notion's REST shapes at `/v1/*` (Atlas changes its base URL and token only), and the skill is rewritten to ErNation's own MCP tool names (spec §1: "aynı akışla ErNation MCP'si üzerinden"), with ErNation's MCP accepting the skill's existing ids (`collection://…`, notion.so URLs) so its constants survive.
- Spec §8 says Atlas's `server/sync.js` reads "ErNation `/api/changes` + satır uçlarını". The plan keeps both steps: Atlas works with only a config switch (proved by Task 9), and Task 10 then adds an ErNation mode to `sync.js` that polls the change log's database-aware mode (`/api/changes?rows=1`, Task 3) once a minute instead of seven Notion queries and drops the standing deletion sweep.
- **Integration tokens with capabilities** (the user's "scopes"): parity puts per-page integration access with read/update/insert/user-info capabilities in Aşama 2. Plan 7 adds token-wide capabilities (Notion's names) to `ern_` tokens; tokens still act as their person; page-level integration sharing stays Aşama 2; OAuth connections stay unscoped (spec §8).
- **Groups** (parity "MCP: … gruplar") need permission groups, which are Aşama 2; no groups tool. **Webhooks** stay Aşama 2. **Multiple data sources per database** stay Aşama 2: a database has exactly one data source, whose id is Notion's (kept by Plan 8) or the database id.
- **Data arrives with Plan 8.** Plan 7 proves Atlas and the skill on seeded copies of the Chairman schema (Task 9). The production switch of Atlas (token + variables) and the release of the rewritten skill happen at Plan 8's cutover; Plan 7's Go-live merges the ErNation side, and the Atlas sync code reaches Atlas `main` only with the user's approval and with the switch off (P7-R5).

**Architecture:**
- `worker/src/v1/` is a Hono sub-app mounted at `/v1`: one door (`door.ts`) checks the `ern_` token, its capabilities, the rate limit and `Notion-Version`, and turns every ErNation error into Notion's error object. Route files are thin adapters over the functions REST and MCP already use (pages, content, Workspace DO, PageRoom, search, threads, Files). `/api/*` token calls pass one capability table, `apiCapability` (P7-R18/F11).
- `shared/src/notion/` holds the pure object model: ids, rich text, property schemas, property values, page objects, filters and sorts, blocks, SQL table shapes. It takes its own input types (`NotionRowInput`, P7-R15/F8), never worker types. The Workspace DO imports it and returns Notion-shaped JSON text (`format: 'notion'`), so the Worker never parses row lists.
- Atlas's sync asks ErNation's change log what changed (`GET /api/changes?rows=1`: database writes included, each entry naming its data source and whether it is a database-level entry) and re-reads only what changed, through a service binding (P7-R8/F1, P7-R9/F2).
- SQL mode runs in a throwaway-state `SqlRunner` Durable Object with an in-memory SQLite (sql.js). The Workspace DO builds the caller-visible tables and calls `SqlRunner` itself, so the Worker makes one DO call and never holds the tables (P7-R32/F25); nothing is written to storage.

**Tech Stack:** Existing (Hono 4.13.18, D1, Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, zod 4.6.7, React 19.1.10, Playwright 1.65.1) plus one new dependency for Task 8: `sql.js` (MIT, exact version ≥ 14 days old, checked with `npm view sql.js time` at dispatch). Workers Rate Limiting binding (`ratelimits`). Atlas side: Node, `wrangler` 4.162.0 as already pinned there.

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md`: §1 (success criterion 3), §2 (MCP decision row), §4, §7 (tokens, "İstek sınırı"), §8 (MCP, Atlas, `/chairman-memory`), §9, §12 ("Yoklanan sıra"), §15 (compat suite), §16.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §2.20 (every Plan 7 row; table below).
- Facts: `.superpowers/sdd/plan7-facts.md` (code facts, both consumers' exact calls, limits). Pre-flight: `.superpowers/sdd/plan7-preflight.md` (F1–F42).
- Rulings carried: P4-R2, P4-R8, P4-R9, P4-R20 (`computed`), P4-R23 (`properties_if_unchanged_since`), P4-R33 (offset cursors), P4-R60/R61 (unseen relation targets), P4-R62/R64 M1 (masked schemas), P4-R65/R66 (people rule), P4-R83 I5 (database writes skip `meta.seq`), P5-R6/R45 (migration numbers), P5-R41/R61 (`{"$hidden": n}`), P5-R65 (parallel runs), Plan 6 F1/F17/F18/F26, PR8-R1 (d); Plan 7: P7-R1…P7-R49 (`.superpowers/sdd/plan7-rulings.md`).

## Global Constraints

**Carried over**
- Public repo: no secret, personal data, Notion data or **Chairman schema** in ErNation (spec §15). ErNation tests use invented schemas; anything Chairman-specific lives in the private `chairman-atlas` repo.
- Every new error has a stable `code` in `shared/src/errors.ts` (Turkish) and English in `web/src/i18n/en.ts`; every UI string in `tr` and `en`; new screens in `e2e/sweep/screens.ts`; contrast pairs in `web/test/contrast-lib.ts`.
- MCP tools run with the connecting person's permissions through the REST functions; a refusal is a tool error with a stable code; each new tool updates `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md` and `EXPECTED_TOOLS` in `worker/test/mcp.test.ts`; validate with `claude plugin validate .` and `claude plugin validate integrations/claude-plugin`.
- Invisible = 404 everywhere (`page_not_found`; Notion `object_not_found`); hidden ids and titles never appear in a response. Every write goes through `insertChangesSql`/`changeRows` with the writer.
- Each ErNation task ends with `npm run typecheck && npm test` green; tasks touching the web also run `npm run build -w web && npm run e2e` and the sweep.
- One writer at a time on the files nearly every task touches (`shared/src/errors.ts`, `web/src/i18n/en.ts`, `worker/src/v1/routes.ts`, `worker/src/mcp/tools.ts`, `worker/test/mcp.test.ts`, `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, the spec): tasks run in parallel only on disjoint files, and each task commits before the next one touches these (P4-R63, P5-R65).

**Visibility and agent writes (P7-R12/F5, P7-R23/F16, P7-R49/F42)**
- One visibility rule: no `/v1`, SQL or change-log read adds a visibility test of its own. Every read goes through `myAclsSql`/`rankOnPageSql` in D1 or the Workspace DO's `Visibility`, so Plan 5b's row grant reaches tokens for free.
- Hidden references: a reference to a page or database the reader cannot see renders exactly as Plan 6 F1 rules — the label "Erişilemeyen sayfa" / "Inaccessible page" (Plan 6's constant; `tr` unless the request's `Accept-Language` starts with `en`), no id, no `href`. This holds in rich-text mentions, blocks (`child_page`, `link_to_page`, `child_database`), `/v1` markdown and MCP `fetch` markdown. Database schemas and data-source objects pass through the existing `worker/src/databases/schema-mask.ts` (`hideTargets`; P4-R62/R64 M1). A row whose database the reader cannot see has `parent: { type: 'workspace', workspace: true }` (documented deviation).
- `/v1` property writes use Plan 4's agent-write semantics in `writeValues`: a relation list keeps targets the writer cannot see and `[]` keeps unseen ones (P4-R60/R61); people follow P4-R65/R66 (listable, or already in the cell); `{hidden: n}` items never reach the write.

**Migrations (P7-R16/F9)**
- Numbers used by other plans: `main` 0001–0018, 0020, 0021 (PR #8); Plan 5 0019; Plan 6 0022–0025.
- Plan 7 owns **0026–0030**: `0026_token_capabilities.sql` (Task 1), `0027_data_source_ids.sql` (Task 3), `0028_block_index.sql` (Task 5), `0029_comment_via.sql` (Task 6), `0030_file_uploads.sql` (Task 7). Plan 8 starts at 0031.
- Re-check at dispatch (P5-R6, P5-R45 amended): if Plan 5b lands first it takes the next free number, and every Plan 7 number shifts up by the same amount (file names, task headings, Task 12).
- The DO migration tag for Task 8 is **`v3`** (`v1` PageRoom/Files, `v2` Workspace); Plans 5, 5b and 6 add no DO class.

**Free plan (spec §2, §12, §17)**
- Worker 10 ms CPU per invocation, 50 subrequests, each D1 call ≈ 1 ms CPU → batch. The Worker never parses or re-encodes row lists, page bodies or SQL tables: the DO or the room returns JSON text and the Worker passes it through.
- D1: 500 MB per database, 5,000,000 rows read and 100,000 written a day, 100 bound parameters, 2,000,000 bytes per value. DO: 100,000 requests a day, CPU ~22 s per request. **100,000 Worker requests a day are shared by ErNation and the Web Atlas (same account);** the budget assumes service-binding calls count toward them (P7-R44/F37). Free-plan Worker script size 3 MB compressed.
- Idle paths add no D1 reads: the default idle `/api/changes` poll stays at 5 rows read; the `rows=1` idle poll reads ≤ 6 rows.
- Free-plan acceptance is proved only by `npx wrangler versions upload --config worker/wrangler.jsonc` (uploads a version to the production account without deploying; P4 Task 0 precedent). `--dry-run` never contacts Cloudflare and proves nothing about the account (P7-R26/F19). The controller runs `versions upload`; a refusal is BLOCKED → P7-R7 fallback, ruled before merge.

**Notion shapes (parity §2.20, P4-R8)**
- `/v1` requires `Notion-Version` ≥ `2025-09-03` (the version Atlas sends); responses use that version's objects: `page`, `database` (with `data_sources: [{ id, name }]`), `data_source`, `block`, `user`, `comment`, `file_upload`, `view`, `list` (`{ object: 'list', results, next_cursor, has_more, type, [type]: {} }`), `error` (`{ object: 'error', status, code, message, request_id }` plus `ernation_code` for every status; P7-R36/F29).
- Internal type `phone` is `phone_number` in every Notion-shaped output and accepted as both on input. Trash is `in_trash` (and `archived` mirrors it).
- Limits: 180 requests per minute per token or OAuth grant (web sessions unlimited; P7-R34/F27); 2,000 characters per rich-text object; 100 blocks per request (two nesting levels); `page_size` 1–100 (default 100), except `/v1/search` which answers at most 50 per response (P7-R37/F30); 20 MB per single-part upload; relations and people inline at most 25 items in page objects (`has_more`; the rest through `GET /v1/pages/:id/properties/:propId`).
- A data source id is `COALESCE(databases.data_source_id, databases.page_id)`; anywhere an id is taken, a database id and its data source id both resolve, through the one existing resolver (`resolveIds` + `addressesStmt`; P7-R14/F7).
- Documented deviations from Notion (spec §8): keyset cursors only in `format: 'notion'` (P7-R31/F24); leaf blocks are not addressable (P7-R4); masked filter values appear as `{"$hidden": n}` (P7-R22/F15); hidden databases become a `workspace` parent (P7-R12/F5).
- Timestamps and date-times in filters compare instants (epoch ms) when the value carries a time; a date-only value keeps day semantics (P7-R10/F3).

**Capabilities (token scopes)**
- `CAPABILITIES = ['read_content', 'update_content', 'insert_content', 'read_comments', 'insert_comments', 'read_user_info', 'read_user_email']` (Notion's capability names; `read_user_email` implies `read_user_info`). Sessions and OAuth connections hold all of them. Existing tokens keep all of them. Insert-only and update-only tokens are valid (P7-R18/F11).

## Review Focus

1. **A token reads what its person cannot see**: a member's read-only token queries a data source that holds a row with its own ACL and a row related to a private page; a visible page mentions a hidden page; a visible row belongs to a hidden database. Expected: the hidden row is absent from `query`, property items, search, SQL tables and `/api/changes` (`page_id ''`, no `ds`); the relation lists only visible ids; a formula that read the hidden row is `null` of its type; the mention reads "Erişilemeyen sayfa" with no id or `href`; the row's `parent` is `workspace` and no response names the hidden database. → Task 2 `a mention of a hidden page renders "Erişilemeyen sayfa" with no id or href`; Task 3 `a token never sees a row its person cannot see, in query, property items or changes` and `a row whose database is hidden carries no ds in the rows=1 poll`; Task 4 `a row whose database the token cannot see has a workspace parent`; Task 5 `child_page, link_to_page and child_database of hidden pages carry no id or title`; Task 8 `a SQL table holds only the caller's visible rows`.
2. **Rows change while a client pages through a query** (Atlas's first fill spans ~25 runs while people edit). Expected: no live row is skipped when rows are created, edited or trashed between pages; duplicates are allowed. → Task 3 `a cursor walk misses no live row when rows are created, edited and trashed between pages`, run twice: with the default order (key `created_at`, id) and with Atlas's ascending `last_edited_time` sort (P7-R31/F24).
3. **Date-times near midnight, instant filters and lock staleness**: the skill writes "Kilit Zamanı" with a time and judges 24-hour-old locks; Atlas filters `last_edited_time on_or_after <instant>`. Expected: `{start: '2026-12-01T00:30', tz: 'Europe/Istanbul'}` reads back as `2026-12-01T00:30:00.000+03:00`, a date-only value stays `2026-12-01`, a Notion input with an offset is stored as the same instant, and `on_or_after 10:03Z` returns a row edited at 10:05Z but not one edited at 10:00Z. → Task 2 `date values keep their instant and offset both ways` and `a timestamp filter with a time compares instants`; Task 3 `on_or_after 10:03Z returns only the 10:05Z row`.
4. **Long text**: Atlas's "Eksikler" notes and rule pages exceed Notion's 2,000-character text objects. Expected: a 4,500-character value comes back as three text objects whose `plain_text` joins to the original; a write with one 2,001-character text object is refused with `validation_error` (as Notion does), never truncated. → Task 2 `long text splits into 2,000-character objects`; Task 4 `a 2,001-character text object is refused`.
5. **Atlas meets an unhealthy ErNation**: 429, 401 after a revoked token, a 503 from the DO, a change-log error `{error, code}`, or a changed epoch. Expected: Atlas keeps its watermark and cursors, shows the Turkish explanation, retries next minute, and an epoch change refills from scratch. → Task 10 `a 429 or 503 keeps the change-log watermark and reports the reason`, `a /api/changes error {error, code} shows its text` and `a new ErNation epoch refills every source`.
6. **Row edits reach the poll** (P4-R83 I5 keeps database writes off `meta.seq`). Expected: a value write, a database share, a rollup change and a view edit all appear in the `rows=1` poll with the right `ds`/`db`; the default poll and its 5-row idle cost are unchanged. → Task 3 `a value write appears in the rows=1 poll and not in the default poll`; Task 10 `a share of a database re-reads it`, `a rollup change on a mirrored source arrives`, `a view edit costs one call and no re-read`.
7. **Two AIs take one lock**: Expected: the second `update-page` with the stale `properties_if_unchanged_since` gets `page_conflict` with `current_properties`. → Task 9 skill flow (`skill-steps.json` lock step); Task 11 `check-ai-command.js` asserts the lock step names `properties_if_unchanged_since` (P7-R11/F4).

## Parity coverage (§2.20, Plan = 7)

| Row | Task |
|---|---|
| REST API: sayfa, blok, veri kaynağı, kullanıcı (sürüm başlığı, `in_trash`) | 1 (door, users), 3, 4, 5 |
| Veri kaynağı sorgusu | 3 |
| Markdown uçları | 4 |
| Arama API'si | 6 |
| Görünüm API'si | 7 |
| Yorum API'si | 6 |
| Dosya yükleme API'si | 7 |
| Erişim anahtarı (integration token) | 1 |
| Hız ve boyut sınırları | 1 (rate), 2 (2,000 chars), 5 (100 blocks) |
| MCP: arama ve okuma (geri bağlantılar) | 6 |
| MCP: sayfa işlemleri (çoğalt dahil) | 4 (content edits); `duplicate-page` done in Plan 4, Task 1 tags it `insert_content` (P7-R20/F13) |
| MCP: veri kaynağı sorgusu (satır + SQL) | 3 (ids), 8 (SQL) |
| MCP: veritabanı ve görünüm yönetimi | Plan 4 (database), 7 (views) |
| MCP: yorumlar | 6 |
| MCP: sürümler | 7 |
| MCP: dosyalar | 7 |
| MCP: kullanıcılar, teamspace'ler, favoriler (gruplar → Aşama 2) | 7 |
| Chairman/Atlas uyumluluk paketi (P4-R9, spec §15) | 9 |
| Atlas sync, `/chairman-memory`, kurulum rehberi (spec §8) | 10, 11 |

## Repositories and branches

- ErNation: branch `plan-07-atlas` from `main` after Plans 5 and 6 are merged; Tasks 1–8; PR into `main` at Go-live. Task 9 runs ErNation from its own worktrees (`../ernation-p7-main`, `../ernation-p7`), never in the user's busy `../ernation` working tree (P7-R28/F21).
- `chairman-atlas` (private): `git pull` on `main` first (Kutay pushes often), then branch `ernation-sync` (Tasks 9–10) and `ernation-skill` from it (Task 11). **Nothing reaches Atlas `main` without the user's approval (P7-R5):** a push to Atlas `main` touching `src/**`, `scripts/**`, `package*.json`, `build/**` or `docs/guide-template.md` publishes an app release to every teammate (CI), and every `main` push redeploys the Web Atlas (Workers Builds). Never print or commit a token; `NOTION_TOKEN` and ErNation tokens are named only.

## Steps only the user can do

These are **USER STEPS**: the controller asks, waits for the user's word, and never does them itself.

- **Golden recording (P7-R6):** the user runs `NOTION_TOKEN=… node scripts/ernation-compat/record.js` in their own terminal (the token never enters chat or a file). Until then check 2 runs as "skipped: no goldens".
- **Atlas `main` merges need the user's approval (P7-R5):**
  - Merging `ernation-sync` (Tasks 9–10: `scripts/**`, `src/**`) publishes a new Atlas app release to every teammate and redeploys the Web Atlas. Only on the user's word, and Kutay is told first.
  - `ernation-skill` stays unmerged until Plan 8's cutover: merging it pushes the new `/chairman-memory` to every AI on the next app restart.
- **Cutover (Plan 8 step):**
  - Create the Atlas account (sign-up and approval) or choose the member account, and mint a `read_content` token in Ayarlar › Bağlantılar.
  - Run `wrangler secret put NOTION_TOKEN` in chairman-atlas.
  - Approve the `wrangler.jsonc` push that sets `SYNC_SOURCE`/`NOTION_API` (redeploys the Web Atlas only, no app release).
- **Teammates:** connect the ErNation MCP (the Claude app custom connector's OAuth consent; Claude Code/Codex/Cursor with their own tokens) and restart Atlas to get the new command.
- **P7-R7 decision:** if `wrangler versions upload` shows the free plan refuses `ratelimits` or the bundle exceeds 3 MB, the user rules the fallback (D1/KV counter; SQL mode to Aşama 2).
- Not a user step: the controller (not the user, not an implementer) runs `wrangler versions upload` in Tasks 1 and 8 (P7-R26/F19).

---

### Task 1: Integration tokens with capabilities, the `/v1` door, users and the rate limit (migration 0026)

**Files:**
- Create: `worker/migrations/0026_token_capabilities.sql`, `shared/src/capabilities.ts`, `worker/src/v1/door.ts`, `worker/src/v1/errors.ts`, `worker/src/v1/api-capability.ts`, `worker/src/v1/routes.ts`, `worker/src/v1/users.ts`, `worker/test/v1-door.test.ts`, `worker/test/api-capability.test.ts`
- Modify: `shared/src/index.ts`, `worker/src/auth/tokens.ts`, `worker/src/auth/session.ts` (`userFromTokenHash` selects `capabilities` in the same SELECT where Plan 6 added `inbox_seq`; `requireUser` applies `apiCapability` to token callers on `/api/*`), `worker/src/index.ts` (mount `app.route('/v1', v1)`; rate limit in `serve()`), `worker/src/env.ts` (`API_LIMIT: RateLimit`), `worker/wrangler.jsonc` (`run_worker_first` gains `/v1/*`; `"ratelimits": [{ "name": "API_LIMIT", "namespace_id": "1001", "simple": { "limit": 180, "period": 60 } }]`), `worker/src/mcp/tools.ts` (`ToolDef.capability`), `worker/test/tokens.test.ts`, `worker/test/mcp.test.ts`, `web/src/settings/Tokens.tsx`, `web/src/api.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `docs/AI-KULLANIM.md`, spec §7, §8, §15

**Migration 0026** (`0026_token_capabilities.sql`):

```sql
ALTER TABLE api_tokens ADD COLUMN capabilities TEXT NOT NULL
  DEFAULT '["read_content","update_content","insert_content","read_comments","insert_comments","read_user_info","read_user_email"]';
```

**Interfaces:**
- Consumes: `requireUser`, `userFromTokenHash` (with Plan 6's `inbox_seq`), `bearerToken`, `sha256Hex`, `fail`, `errorBody`, `listableUserSql(u, me, role)` (`worker/src/users/routes.ts`), the existing error codes `session_required`, `connector_only`, `account_pending`, `person_not_found`, `page_locked`.
- Produces:
  - `@ernation/shared`: `CAPABILITIES`, `type Capability`, `ALL_CAPABILITIES: readonly Capability[]`, `validateCapabilities(input: unknown): { ok: true; caps: Capability[] } | { ok: false }` (non-empty, known names, no duplicates, `read_user_email` needs `read_user_info`).
  - `AuthUser.capabilities: readonly Capability[]` (token: its column; session and OAuth: `ALL_CAPABILITIES`); `hasCapability(me: AuthUser, cap: Capability): boolean`; `requireCapability(me: AuthUser, cap: Capability): void` → 403 `capability_missing { capability }`.
  - `POST /api/tokens { label, capabilities? }` (default all) → `{ token, id }`; `GET /api/tokens` rows gain `capabilities`.
  - `worker/src/v1/api-capability.ts` (P7-R18/F11): `apiCapability(method: string, path: string): readonly Capability[]` — the capabilities a token caller must all hold on an `/api/*` route; an empty list means none. `requireUser` refuses a token caller missing one with 403 `capability_missing { capability: <first missing> }`. The table, first match wins:

    | Method and path | Needs |
    |---|---|
    | `DELETE /api/tokens/:id` where `:id` is the caller's own token | none |
    | `POST /api/search`, `POST /api/databases/:id/query` | `read_content` |
    | `GET`/`HEAD /api/users*` | `read_content`, `read_user_info` |
    | `GET`/`HEAD /api/pages/:id/threads*` | `read_content`, `read_comments` |
    | `POST`/`PATCH`/`PUT`/`DELETE /api/pages/:id/threads*` (thread writes) | `insert_comments` |
    | any other `GET`/`HEAD` | `read_content` |
    | any other method | `update_content`, `insert_content` |

    Insert-only and update-only tokens are valid: on `/api` they write nothing, and they write through `/v1` and MCP where the route's capability matches.
  - `worker/src/v1/door.ts`: middleware `v1Door` — only `Authorization: Bearer ern_…`; no token, a session cookie only, or a revoked token → 401 `unauthorized` with `ernation_code: 'session_required'`; an OAuth-shaped bearer → 401 `unauthorized` with `ernation_code: 'connector_only'` (P7-R36/F29); a pending account → 403 `restricted_resource` (`ernation_code: 'account_pending'`); `Notion-Version` missing → 400 `missing_version`, not `YYYY-MM-DD` or older than `2025-09-03` → 400 `unsupported_version`; sets `c.set('user')` and `c.set('lang')` (`'en'` when `Accept-Language` starts with `en`, else `'tr'`); responses carry `Notion-Version: 2025-09-03` and `Cache-Control: no-store`. `v1Json(c, text: string, status?)` passes D1/DO JSON text through.
  - `worker/src/v1/errors.ts`: `toNotionError(status: number, code: string, params?): { object: 'error'; status; code: NotionErrorCode; message: string; request_id: string; ernation_code: string }` — `ernation_code` is always the ErNation code. Status map: `400 → validation_error` (`invalid_json`, `missing_version` kept as Notion's own codes), `401 → unauthorized`, `403 → restricted_resource`, `404 → object_not_found`, `409 → conflict_error` (incl. `page_locked`, `page_conflict`), `413 → validation_error`, `423 → restricted_resource` (Plan 8's `import_locked`; P7-R45/F38), `429 → rate_limited`, `500 → internal_server_error`, `503 → service_unavailable`; any other status → `internal_server_error` with its `ernation_code`. `message` = the Turkish `ERRORS` text with params filled. `v1.onError` and `v1.notFound` (404 `invalid_request_url`) use it.
  - Rate limit in `serve()` before the provider: a request to `/v1/*`, `/api/*` or `/mcp` with `Bearer ern_…` is keyed `t:` + first 32 hex of the token's SHA-256; an OAuth bearer keyed by its `userId:grantId` prefix; web sessions are not limited (P7-R34/F27). Over the limit → 429 (`/v1`: Notion error `rate_limited`; elsewhere `{error, code: 'rate_limited'}`) with `Retry-After: 60`.
  - `GET /v1/users/me` → `{ object: 'user', id: <token id>, type: 'bot', name: <token label>, avatar_url: null, bot: { owner: { type: 'user', user: { object: 'user', id: <person id> } }, workspace_name: <meta.workspace_name ?? 'ErNation'> } }` (no capability needed).
  - `GET /v1/users?start_cursor&page_size` and `GET /v1/users/:id` (`read_user_info`; P7-R29/F22) → `{ object: 'user', id, type: 'person', name, avatar_url, person: { email } }` over exactly the `listableUserSql` set (active, not disabled, not pending; a guest caller sees only themselves and the people on pages shared with them). `person.email` appears only with `read_user_email`. An id outside the set → 404 `object_not_found` (`ernation_code: 'person_not_found'`), identical to an unknown id.
  - MCP: `ToolDef.capability: Capability` (read tools `read_content`; create tools and `duplicate-page` `insert_content` (P7-R20/F13); edit/move/trash/restore/share tools `update_content`; `list-users` `read_user_info`); a call without it → tool error `capability_missing`. `tools/list` is unchanged.
  - Settings › Bağlantılar › new token dialog: a "Yetenekler / Capabilities" group (Notion's order and grouping): İçerik okuma, İçerik güncelleme, İçerik ekleme; Yorum okuma, Yorum ekleme; Kullanıcı bilgisi (radio: Yok / E-postasız / E-postalı); all on by default; the token list shows a short summary ("Salt okunur" when only `read_content`).
- New error codes (Turkish): `capability_missing` 403 "Bu erişim anahtarının bu işlem için yeteneği yok ({capability})."; `invalid_capabilities` 400 "Yetenek listesi geçersiz."; `rate_limited` 429 "Çok fazla istek. Bir dakika sonra yeniden deneyin."; `missing_version` 400 "Notion-Version başlığı gerekli."; `unsupported_version` 400 "Bu Notion-Version desteklenmiyor; 2025-09-03 ya da sonrası gerekli."; `invalid_request_url` 404 "Böyle bir API adresi yok.".

- [ ] **Step 1: Write the failing tests.**
  - `v1-door.test.ts`:
    - `no Notion-Version → 400 {object: 'error', code: 'missing_version', ernation_code: 'missing_version'}`; `Notion-Version 2022-06-28 → 400 unsupported_version`;
    - `no token, a session cookie only and a revoked token each → 401 unauthorized with ernation_code session_required`; `an OAuth-shaped bearer → 401 unauthorized with ernation_code connector_only`;
    - `a 423 import_locked from a route → {code: 'restricted_resource', status: 423, ernation_code: 'import_locked'}` (route stub); `a 409 page_locked → conflict_error with ernation_code page_locked`;
    - `GET /v1/users/me with token "Atlas sunucusu" → type 'bot', name 'Atlas sunucusu', bot.workspace_name = the workspace name`;
    - `GET /v1/users lists exactly the listable people; person.email only with read_user_email; without read_user_info → 403 restricted_resource`; `a guest's token lists only itself and the people on pages shared with it`; `GET /v1/users/<disabled or pending id> → 404 object_not_found, identical to an unknown id`;
    - `a pending account's token → 403 restricted_resource (ernation_code account_pending)`; `an unknown /v1 path → 404 invalid_request_url`;
    - `the 181st call in a minute → 429 rate_limited with Retry-After 60` (the test env replaces `API_LIMIT` with a counting stub `{ limit: async () => ({ success: n++ < 180 }) }`); `a web session is never rate limited`.
  - `api-capability.test.ts`: one case per table row (method, path → the listed capabilities), plus: `an insert-only token: POST /api/pages → 403 capability_missing`; `an update-only token: PATCH /api/pages/:id → 403 capability_missing`; `a read_content token: GET /api/users → 403 capability_missing {capability: read_user_info}`; `GET /api/pages/:id/threads without read_comments → 403`; `a thread write with only insert_comments passes the gate`.
  - `tokens.test.ts`: `POST /api/tokens with capabilities ['read_content'] stores exactly that and GET lists it`; `an unknown capability, an empty list, or read_user_email without read_user_info → 400 invalid_capabilities`; `a token created before 0026 holds every capability`; `a read_content token: GET /api/changes 200, POST /api/pages 403 capability_missing, DELETE /api/tokens/<itself> 200`.
  - `mcp.test.ts`: `a read_content-only token calls fetch and search but create-pages and duplicate-page answer capability_missing`.
- [ ] **Step 2: Run them and see them fail.** `npm test -w worker -- v1-door api-capability tokens mcp`. Expected: FAIL (no `/v1`, no column).
- [ ] **Step 3: Implement** the migration, capabilities, `apiCapability`, door, error mapping, users, rate limit, MCP gate and the Settings dialog. Then ask the controller to run `npx wrangler versions upload --config worker/wrangler.jsonc` (P7-R26/F19). Expected: the version uploads and the account accepts the `ratelimits` binding. If it refuses, stop and report BLOCKED (P7-R7 fallback is a USER STEP decision).
- [ ] **Step 4: Run.** `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 sweep findings.
- [ ] **Step 5: Update the spec.**
  - §7 "Erişim anahtarı" gains the capability list and the `/api` capability table; "İstek sınırı" is rewritten: "anahtar ve OAuth bağlantısı başına dakikada 180 (Workers Rate Limiting); web oturumu sınırsız" (P7-R34/F27).
  - §8 notes OAuth stays unscoped and the `/v1` error object carries `ernation_code`.
  - §15 now says "7 veritabanı (Atlas'ın 6'sı + 📣 Koordinasyon)" (P7-R2, P7-R33/F26).
- [ ] **Step 6: Commit.** `git commit -m "feat(api): token capabilities, the /v1 door, users and per-connection rate limits"`

### Task 2: Notion object model (`shared/src/notion`) — ids, rich text, properties, values, pages, filters

**Files:**
- Create: `shared/src/notion/ids.ts`, `shared/src/notion/rich-text.ts`, `shared/src/notion/properties.ts`, `shared/src/notion/values.ts`, `shared/src/notion/page.ts`, `shared/src/notion/filters.ts`, `shared/src/notion/index.ts`
- Create tests: `shared/test/notion-ids.test.ts`, `shared/test/notion-rich-text.test.ts`, `shared/test/notion-values.test.ts`, `shared/test/notion-filters.test.ts`, `shared/test/fixtures/notion-objects.ts` (invented schema with one property of every type and the expected Notion JSON)
- Modify: `shared/src/index.ts`, `shared/src/database/dates.ts` (instant values; P7-R10/F3), `shared/src/query/filter.ts` (`matchDate` compares instants for timed values), `shared/test/` date/filter tests beside them, `shared/src/errors.ts`, `web/src/i18n/en.ts`

**Interfaces:**
- Consumes: Plan 4 `Schema`, `PropertyDef`, `PropertyType`, `Option`, `DateValue`, `Computed`, `Filter`/`PropertyCondition`/`TimestampCondition` (`shared/src/query/types.ts`), `Sort`, `NumberFormat` (+ its Notion-name map), `ROLLUP_FUNCTIONS`; Plan 3 `InlineContent`, `StyledText`, mention inline `{ kind: 'user' | 'page' | 'date', id, date, label }`; Plan 5 `{"$hidden": n}` placeholder shape (P5-R41/R61); Plan 6's "Erişilemeyen sayfa" / "Inaccessible page" label constant. Never a worker type (P7-R15/F8).
- Produces (`@ernation/shared`):
  - `parseRef(input: string): { kind: 'id'; id: string } | { kind: 'unique'; ref: string } | null` — parses only, resolves nothing (P7-R14/F7): a UUID with or without dashes (any version, case-insensitive → lowercase dashed), `collection://<uuid>`, `https://www.notion.so/…<32 hex>[?v=…]`, `https://<x>.notion.site/…<32 hex>`, an ErNation `/p/<uuid>` URL of any origin, and `PREFIX-n` (Plan 4 unique ids).
  - `MAX_TEXT_OBJECT_CHARS = 2000`, `MAX_RICH_TEXT_ITEMS = 100`. `type NotionRichText = { type: 'text' | 'mention' | 'equation'; plain_text: string; href: string | null; annotations: { bold; italic; strikethrough; underline; code; color }; text?: { content; link: { url } | null }; mention?: …; equation?: { expression } }`.
  - `type NotionCtx = { origin: string; now: number; tz: string; lang: 'tr' | 'en'; dataSourceOf(dbId: string): string; visible(id: string): boolean }`.
  - `toRichText(inline: InlineContent[], ctx: NotionCtx): NotionRichText[]` — text runs split at 2,000 characters (never inside a surrogate pair); links set `href` and `text.link`; user/date mentions become `mention` objects with `plain_text` = the label; a page mention becomes a `mention` (`href` = `${origin}/p/<id>`) only when `ctx.visible(id)`, otherwise a plain `text` object whose content is the inaccessible-page label in `ctx.lang`, with `href: null` and no id (P7-R12/F5); colours map 1:1 (`<c>_background` for backgrounds).
  - `fromRichText(input: unknown): { ok: true; inline: InlineContent[] } | { ok: false; code: 'text_too_long' | 'invalid_rich_text'; params? }` — a `text.content` over 2,000 characters → `text_too_long { max: 2000 }` (as Notion: refused, never truncated); over 100 items → `invalid_rich_text`.
  - `toNotionProperty(prop: PropertyDef, ctx: { dataSourceOf(dbId: string): string; dbOf(dsId: string): string }): object` → `{ id, name, type, description, [type]: config }` with: `phone` → `phone_number`; select/multi_select `options [{ id, name, color, description: null }]`; status `options` + `groups [{ id: 'to_do'|'in_progress'|'complete', name: 'To-do'|'In progress'|'Complete', color: 'gray'|'blue'|'green', option_ids }]`; number `{ format }` (Notion's names; an ISO currency without a Notion name → `'number'`); formula `{ expression }`; relation `{ data_source_id, database_id, type: 'dual_property' | 'single_property', dual_property?: { synced_property_id, synced_property_name } }`; rollup `{ relation_property_id, relation_property_name, rollup_property_id, rollup_property_name, function }` (Plan 4 names equal Notion's); unique_id `{ prefix }`; place `{}`. Its input schema has already passed the worker's `hideTargets` (P4-R62/R64 M1), so a masked relation target arrives without an id and is emitted without `data_source_id`/`database_id`, and a masked rollup target without names (P7-R12/F5).
  - `fromNotionPropertyInput(name: string, input: unknown): { ok: true; input: PropertyInput } | { ok: false; code: 'invalid_schema' }` — the inverse for create/update (`phone_number` and `phone` both accepted).
  - `toNotionValue(prop: PropertyDef, value: unknown, ctx: NotionCtx): object`: title/rich_text `toRichText` (complete, split into 2,000-character objects), number, `select { id, name, color } | null`, `status`, `multi_select`, `date { start, end, time_zone: null } | null` (wall time + `tz` → ISO with the zone's offset, date-only stays `YYYY-MM-DD`), `people [{ object: 'user', id, name? }]` (`name` only for people the reader may list, P4-R65; first 25, `has_more`; P7-R29/F22), `files [{ name, type: 'file', file: { url: <absolute /api/files URL>, expiry_time: now + 1 h } } | { name, type: 'external', external: { url } }]`, checkbox, url, email, `phone_number`, `relation [{ id }]` (visible only, first 25, `has_more`), `formula { type: 'string'|'number'|'boolean'|'date', … }` (error or `restricted` → `null` of the declared type; list results → `string` joined by ", "), `rollup { type: 'number'|'date'|'array', …, function }`, `unique_id { prefix, number }`, `created_time`/`last_edited_time` ISO, `created_by`/`last_edited_by` `{ object: 'user', id }`, `place { name, address, lat, lon }`.
  - `fromNotionValue(prop: PropertyDef, input: unknown): { ok: true; value: unknown } | { ok: false; code: 'invalid_property_value' | 'property_read_only' | 'text_too_long'; params? }` — produces Plan 4 `normalizeValue` input: select/status by `{ name }` or `{ id }`, multi_select list, date `{ start, end?, time_zone? }` (an offset date-time is stored as UTC wall time with `tz: null` unless `time_zone` is given), people `[{ id }]`, relation `[{ id }]` (the agent-write merge with unseen targets happens in `writeValues`, Task 4), files external URLs or `{ type: 'file_upload', file_upload: { id } }` (Task 7 resolves), checkbox, number, url, email, `phone_number`, title/rich_text via `fromRichText`.
  - `type NotionRowInput = { id: string; title: InlineContent[]; icon: string | null; cover: string | null; created_at: number; created_by: string; edited_at: number; edited_by: string; trashed_at: number | null; locked: boolean; unique_num: number | null; values: Record<string, unknown>; computed: Record<string, unknown>; hidden?: Record<string, number> }` (P7-R15/F8). The Workspace DO maps its cached row to it (Task 3); T2's fixtures use it.
  - `toNotionPage(p: { row?: NotionRowInput; meta: PageMeta }, schema: Schema | null, ctx: NotionCtx & { properties?: string[] }): object` with `PageMeta = { id; parent_kind; parent_id; space_kind; db_id?; icon; cover; locked; trashed_at; created_at; created_by; edited_at; edited_by; title }` → `{ object: 'page', id, created_time, last_edited_time (= edited_at), created_by, last_edited_by, cover, icon, parent, archived, in_trash, is_locked, properties, url: ${origin}/p/<id>, public_url: null }`. Parent: a row whose database `ctx.visible(db_id)` → `{ type: 'data_source_id', data_source_id, database_id }`, a row whose database is hidden → `{ type: 'workspace', workspace: true }` (P7-R12/F5); under a page → `{ type: 'page_id', page_id }`; teamspace or private root → `{ type: 'workspace', workspace: true }`. Icon: an emoji → `{ type: 'emoji', emoji }`; `/api/files/…` → `{ type: 'file', file: { url, expiry_time } }`; an http(s) URL → `external`; anything else → `null`. A plain page has `properties: { title: { id: 'title', type: 'title', title } }`. `properties` filters by property id or name (`filter_properties`, ids already decoded by the route).
  - `fromNotionFilter(schema: Schema, f: unknown): { ok: true; filter: Filter } | { ok: false; code: 'invalid_filter'; params?: { property?: string } }` — `{ and | or: [...] }` up to two nested levels (Notion's limit); property filters `{ property: <name|id>, <type key>: { <condition>: value } }` for every type key Notion has (`title, rich_text, number, checkbox, select, multi_select, status, date, people, files, relation, formula: { string|number|checkbox|date }, rollup: { any|every|none|number|date }, unique_id, phone_number, url, email, created_time, last_edited_time, created_by, last_edited_by`), `{ timestamp: 'created_time'|'last_edited_time', <same>: {...} }`; condition names map 1:1 to Plan 4's (`is_empty: true` → `is_empty`); select/status/multi_select values are option names (mapped to ids; an unknown name matches no row); status also takes Notion group names; `people contains 'me'` is not Notion's and is not accepted here. A value that is a `{"$hidden": n}` object is passed through unchanged in the value slot for Plan 5's `keepUnseen` (P7-R22/F15). A date or timestamp value with a time keeps its instant (below).
  - `toNotionFilter(schema, filter: Filter): object` — the inverse (Task 7 views); a value masked by Plan 5 is written as `{"$hidden": n}` in the value slot (a documented non-Notion object).
  - Instant precision (P7-R10/F3): in `shared/src/database/dates.ts` and `shared/src/query/filter.ts`, a date or timestamp condition value matching `YYYY-MM-DDTHH:mm[:ss[.sss]](Z|±hh:mm)` compares epoch ms against the cell's instant (`created_time`/`last_edited_time`, or a timed date value); a date-only value keeps today's day semantics. The web filter UI keeps sending days, so the app's behaviour is unchanged.
  - `fromNotionSorts(schema, sorts: unknown): { ok: true; sorts: Sort[] } | { ok: false; code: 'invalid_sort' }` and `toNotionSorts`.
- New error codes: `text_too_long` 400 "Bir metin parçası en çok {max} karakter olabilir."; `invalid_rich_text` 400 "Zengin metin geçersiz.".

- [ ] **Step 1: Write the failing tests.**
  - `notion-ids.test.ts`: `41d12a4d760b818cb21ef9ac452e877e` → `41d12a4d-760b-818c-b21e-f9ac452e877e`; `collection://41D12A4D-…` → lowercase id; `https://www.notion.so/Merkez-41d12a4d760b818cb21ef9ac452e877e?pvs=4` → the id; `https://ernation.example/p/<uuid>` → the id; `GOREV-2` → unique; `"hello"` → null.
  - `notion-rich-text.test.ts`: `long text splits into 2,000-character objects` (4,500 chars → 3 objects, `plain_text` joined equals input; an emoji at position 1,999 is not split); bold+link round-trips; a user mention → `{ type: 'mention', mention: { type: 'user', user: { object: 'user', id } }, plain_text: '@Ad' }`; `a mention of a hidden page renders "Erişilemeyen sayfa" with no id or href` (and "Inaccessible page" with `lang: 'en'`); `a 2,001-character text.content → text_too_long {max: 2000}`.
  - `notion-values.test.ts`: every type of the fixture → expected JSON; `phone is phone_number`; `a relation of 30 ids shows 25 and has_more true`; `a relation to a hidden row omits it`; `a relation property whose target database is masked has no data_source_id or database_id`; `date values keep their instant and offset both ways` (`{start:'2026-12-01T00:30', tz:'Europe/Istanbul'}` → `"2026-12-01T00:30:00.000+03:00"`; `'2026-12-01'` stays; input `"2026-11-30T21:30:00.000Z"` stores the same instant); `a restricted formula → {type: 'number', number: null}`; `a status value by group-less name round-trips; an unknown status name → invalid_property_value`; `formula and created_time inputs → property_read_only`; `toNotionPage` of a row has `parent.type 'data_source_id'` and `properties` limited to `['title']` when asked; `toNotionPage of a row whose database is hidden has parent {type: 'workspace', workspace: true} and names no database id`; `NotionRowInput fixtures compile without worker imports`.
  - `notion-filters.test.ts`: Atlas's filter `{ timestamp: 'last_edited_time', last_edited_time: { on_or_after: '2026-11-20T10:00:00.000Z' } }` → Plan 4 timestamp condition carrying the instant; `{ and: [{ property: 'Durum', status: { equals: 'Tamamlandı' } }, { or: [...] }] }` → nested groups; three levels → `invalid_filter`; `select equals an unknown option matches nothing`; `a filter by property id works like by name`; `phone_number contains`; `rollup any number greater_than`; `a {"$hidden": 1} relation value survives fromNotionFilter and toNotionFilter unchanged`; `toNotionFilter(fromNotionFilter(x))` equals `x` for every fixture filter; sorts by property and by timestamp.
  - Matcher tests (beside `shared/src/query/filter.ts`): `a timestamp filter with a time compares instants` (rows edited at 10:00Z and 10:05Z; `on_or_after 10:03Z` → only 10:05Z; `before 10:03Z` → only 10:00Z; `on_or_before 10:05Z` → both); `a timed date property value compares instants`; `a date-only value keeps day semantics`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- notion filter dates`. Expected: FAIL.
- [ ] **Step 3: Implement** the module (pure TypeScript, no dependency; offsets via `Intl.DateTimeFormat` parts as Plan 4's `dates.ts`) and the instant comparison.
- [ ] **Step 4: Run.** `npm test -w shared && npm run typecheck`. Expected: PASS (the existing day-granular filter tests unchanged).
- [ ] **Step 5: Commit.** `git commit -m "feat(shared): Notion object model for ids, rich text, properties, values, pages and filters; instant filters"`

### Task 3: Data sources, databases, queries and property items (`/v1`), data source ids and the change log's `rows=1` mode (migration 0027)

**Files:**
- Create: `worker/migrations/0027_data_source_ids.sql`, `worker/src/v1/data-sources.ts`, `worker/src/v1/databases.ts`, `worker/test/v1-data-sources.test.ts`
- Modify:
  - `worker/src/databases/workspace-do.ts` + `worker/src/databases/query.ts` (`format: 'notion'`, keyset cursor, context rows dropped, `propertyItems`, cached row → `NotionRowInput`), `worker/src/databases/schema-mask.ts` (data-source objects through `hideTargets`);
  - `worker/src/changes.ts` (`rows=1` mode, `ds`, `db`), `worker/src/pages/routes.ts` (`rows` query parameter);
  - `worker/src/databases/address.ts` (`addressesStmt` data-source ids, `dataSourceStmt`), `worker/src/mcp/tools.ts` (`resolveIds` uses it);
  - every `INSERT INTO databases` copy leaves `data_source_id` NULL (P7-R17/F10): `worker/src/pages/write.ts`, `worker/src/pages/duplicate.ts`, `worker/src/databases/duplicate.ts`, and Plan 6's template and import copy paths (files re-read at dispatch);
  - `worker/src/v1/routes.ts`, `worker/test/changes.test.ts`, `worker/test/quota.test.ts`, `worker/test/mcp.test.ts`, `worker/test/duplicate.test.ts`, `worker/bench/mcp-cpu.mjs`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, spec §4, §8, §12

**Migration 0027** (`0027_data_source_ids.sql`):

```sql
ALTER TABLE databases ADD COLUMN data_source_id TEXT;
CREATE UNIQUE INDEX databases_data_source ON databases (data_source_id) WHERE data_source_id IS NOT NULL;
```

**Interfaces:**
- Consumes: Task 1 door, `requireCapability`; Task 2 `parseRef`, `NotionRowInput`, `toNotionProperty`, `toNotionPage`, `toNotionValue`, `fromNotionFilter`, `fromNotionSorts`, `fromNotionPropertyInput`; Plan 4 `Workspace.query(by: Caller, dbId: string, input: unknown, access: { level: Level })`, `rows`, `updateSchema`, `POST /api/databases` function, `pageAccess(db, me, id, extra)`, `addressesStmt`, `resolveIds`, `directId`, `hideTargets`, the cursor module `shared/src/query/cursor.ts` (`{ d, o, v, g? }`), `shared/src/query/run.ts` (sub-item scope); `changesBody(db, userId, since)`; Plan 5 views and `linked_views`.
- Produces:
  - Id resolution, one path (P7-R14/F7): `addressesStmt(db: D1Database, addresses: string[], userId: string, dataSourceIds: string[] = []): D1PreparedStatement` also maps each data-source id to its database (`databases.data_source_id`) in the same single statement; `dataSourceStmt(db: D1Database, id: string, userId: string): D1PreparedStatement` = `addressesStmt(db, [], userId, [id])`. `resolveIds` issues the data-source lookup only when an input is a `collection://` form or a direct id that misses as a page. `/v1` routes that take a data-source id pass `dataSourceStmt` as `pageAccess(db, me, id, [dataSourceStmt(…)])`'s extra statement, so a warm query by database id or by a data source id equal to it stays at 2 D1 calls + 1 DO call; a Notion data source id that differs from its database id (after Plan 8) adds one access read of the resolved database (Plan 8 re-measures). No `resolveRef`, no `worker/src/v1/resolve.ts`.
  - `QueryInput.format` gains `'notion'`. With it the DO answers the Notion list text `{ object: 'list', results: [page objects], next_cursor, has_more, type: 'page_or_data_source', page_or_data_source: {} }` built with `toNotionPage` per row (its cached row mapped to `NotionRowInput`), and:
    - **keyset cursor** (P7-R31/F24), only in this format: base64url `{ d: <database>, k: <sort key values of the last row>, id }`; the key is the sort values + id, and with no sort it is (`created_at`, id), not `position`, so rows created during a walk land after the cursor. The next page starts strictly after that key; another database's cursor → `invalid_cursor`. Web offset cursors (`{ d, o, v, g? }`, P4-R33) are unchanged;
    - `context: true` sub-item entries are dropped; every passing row, parent or child, is listed flat, as Notion does (P7-R30/F23).
  - `Workspace.propertyItems(by: Caller, rowId: string, propId: string, opts: { cursor?: string; page_size: number }): Promise<DbResult<string>>` → title/rich_text/people/relation as `{ object: 'list', results: [{ object: 'property_item', id, type, [type]: … }], next_cursor, has_more, type: 'property_item', property_item: { id, type, next_url: null } }`; other types → one `property_item` object.
  - Routes (capability `read_content` unless noted; `:propId` and every `filter_properties` value are URL-decoded exactly once, P7-R47/F40):
    - `GET /v1/databases/:id` → `{ object: 'database', id, title, description, icon, cover, parent, is_inline, is_locked, in_trash, archived, created_time, last_edited_time, url, data_sources: [{ id: <data source id>, name: <title> }] }`.
    - `POST /v1/databases` (`insert_content`) `{ parent: { type: 'page_id', page_id } | { type: 'workspace' } → 400, title, icon?, is_inline?, initial_data_source: { properties } }` → the database object (properties without relation/rollup/formula; those through PATCH, as Plan 4's route). The new database's `data_source_id` stays NULL (its data source id is its own id).
    - `PATCH /v1/databases/:id` (`update_content`) `{ title?, icon?, cover?, in_trash?, is_inline?, is_locked? }`.
    - `GET /v1/data_sources/:id` → `{ object: 'data_source', id, title, description, properties: { <name>: toNotionProperty }, parent: { type: 'database_id', database_id }, database_parent: <the database's parent>, created_time, last_edited_time, in_trash, archived, url }`; the schema passes `hideTargets` first (P7-R12/F5).
    - `PATCH /v1/data_sources/:id` (`update_content`) `{ title?, properties?: { <name or id>: <property input> | { name } | null } }` → schema ops (add, rename, change type, delete) in one `updateSchema` call.
    - `POST /v1/data_sources` → 400 `single_data_source`.
    - `POST /v1/data_sources/:id/query?filter_properties=<id>` (repeated or `filter_properties[]=`) `{ filter?, sorts?, start_cursor?, page_size? }` (body ≤ 64 KB) → the DO text passed through.
    - `GET /v1/pages/:id/properties/:propId?start_cursor&page_size` → `propertyItems`.
  - Change log (P7-R8/F1, P7-R9/F2, P7-R12/F5): `changesBody(db: D1Database, userId: string, since: number, opts: { rows?: boolean } = {}): Promise<string>`; `GET /api/changes?since=N&rows=1` sets `rows`.
    - Default mode: unchanged (the web tree-sync; idle poll reads 5 rows; P4-R83 I5's saving kept).
    - `rows=1` mode: the "moved" test and the returned `seq` use the log top `(SELECT MAX(seq) FROM changes)` (one primary-key row) instead of `meta.seq`, so database writes are seen; an idle poll reads ≤ 6 rows. Each entry gains, when the caller can see the database: for a row page, `"ds": <its data source id>`; for an entry whose page is a database (the aggregated `row`, `computed`, `schema` incl. view writes), `"ds": COALESCE(data_source_id, page_id)` and `"db": true`. A host page's `schema` entry for a new linked view carries neither. An entry whose database the caller cannot see carries no `ds` and no `db`. One join to `databases`, run only when the log has moved.
  - Copies (P7-R17/F10): every path that copies a `databases` row (page duplicate, database duplicate, the trash/restore writer in `pages/write.ts`, Plan 6 templates and import) leaves `data_source_id` NULL; a version restore keeps the current value.
- New error codes: `single_data_source` 400 "Bir veritabanında tek veri kaynağı olabilir (birden çok kaynak Aşama 2'de)."; `not_a_database` exists (Plan 4).

- [ ] **Step 0: Re-read the merged signatures** (P7-R49/F42): `Workspace.query`, `pageAccess`, `addressesStmt`/`resolveIds`, `hideTargets`, `changesBody`, `shared/src/query/cursor.ts` and `run.ts`, Plan 5's view writers and Plan 6's template/import copy paths on `main`. Where a name differs from this plan, use the merged name and note it in the task report.
- [ ] **Step 1: Write the failing tests** (`v1-data-sources.test.ts`, with an invented "Görevler" database of every type):
  - `GET data source returns properties by name with Notion types (phone_number) and status groups To-do / In progress / Complete`;
  - `a data_source_id set in D1 resolves for GET, query and MCP fetch; the database id resolves too`;
  - `Atlas's query shape`: `POST …/query?filter_properties=title` with `page_size 100`, a `last_edited_time on_or_after` filter and an ascending timestamp sort returns only `properties.title`, oldest edit first, `has_more`/`next_cursor` like Notion;
  - `on_or_after 10:03Z returns only the 10:05Z row` (rows edited at 10:00Z and 10:05Z; also `before` and `on_or_before` at an instant; a date-only value unchanged; P7-R10/F3);
  - `a cursor walk misses no live row when rows are created, edited and trashed between pages` (250 rows, page_size 100; between pages create 3, trash 2 not yet returned, edit 1 already returned; every live row at the end appears at least once), run once with the default order and once with the ascending `last_edited_time` sort;
  - `a filter matching only a sub-item does not return its parent` (P7-R30/F23);
  - `a malformed start_cursor → 400 validation_error (invalid_cursor)`; `an unknown property in a filter → 400 validation_error with ernation_code invalid_filter`;
  - `property items page a 30-item relation as 25 + 5`; `a property id containing %3A works in /properties/:propId and in filter_properties` (P7-R47/F40);
  - `a token never sees a row its person cannot see, in query, property items or changes` (row with its own ACL; `/api/changes?rows=1` gives it `page_id ''` and no `ds`);
  - `a relation to a hidden database shows no data_source_id or database_id in GET data source` (P7-R12/F5);
  - `PATCH data source adds a two-way relation, renames a property and deletes one`; `a read_content token cannot PATCH (403 restricted_resource)`;
  - `POST /v1/databases under a page creates a database whose data source id equals its id`; `POST /v1/data_sources → single_data_source`.
  - `changes.test.ts`: `a value write appears in the rows=1 poll (with ds) and not in the default poll`; `an idle rows=1 poll reads ≤ 6 rows`; `the default idle poll still reads 5 rows`; `a database share logs one entry with ds and db true`; `a computed-only change and a view edit log entries with ds and db true`; `a row whose database is hidden carries no ds in the rows=1 poll`.
  - `mcp.test.ts`: `fetch and query accept collection://<data source id> and a notion.so URL`; `a direct id that misses as a page resolves as a data source id`.
  - `duplicate.test.ts`: `duplicating a database that has a data_source_id gives the copy NULL; the copy resolves by its own id only`.
  - `quota.test.ts`: `a warm /v1 query of 100 rows by database id reads ≤ 35 rows and is 2 D1 calls + 1 DO call in the Worker`.
- [ ] **Step 2: Run and see them fail.** `npm test -w worker -- v1-data-sources changes mcp duplicate quota`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the bench.** `npm run typecheck && npm test`. Expected: PASS. `node worker/bench/mcp-cpu.mjs` with a `/v1 query` case (DO stubbed with recorded text). Expected: Workers estimate ≤ 10 ms.
- [ ] **Step 5: Update the spec.**
  - §4 `databases.data_source_id` ("Notion'un veri kaynağı kimliği, Plan 8 korur; yoksa veritabanı kimliği; kopyalar NULL alır").
  - §8 the `/v1` data-source surface; keyset cursors in `/v1` as a recorded deviation from P4-R33 (P7-R31/F24).
  - §12 "Yoklanan sıra" gains the `rows=1` mode (log top instead of `meta.seq`, ≤ 6 rows idle, `ds`/`db`); the measured rows and CPU of a `/v1` query.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): Notion-shaped databases, data sources, queries and property items; database-aware change log"`

### Task 4: Pages, Markdown endpoints and match-based content edits (REST + MCP)

**Files:**
- Create: `worker/src/v1/pages.ts`, `shared/src/blocks/markdown-edit.ts`, `shared/test/markdown-edit.test.ts`, `worker/test/v1-pages.test.ts`
- Modify: `worker/src/rooms/page-room.ts` (`editContent` RPC), `worker/src/content/content.ts`, `worker/src/mcp/tools.ts` (`update-page` content modes; `fetch` markdown masks hidden references), `worker/src/v1/routes.ts`, `worker/test/content.test.ts`, `worker/test/mcp.test.ts`, `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, `shared/src/blocks/index.ts`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, spec §8

**Interfaces:**
- Consumes: Task 2 `toNotionPage`, `fromNotionValue`, `fromRichText`, `NotionCtx`; Task 3 `resolveIds`/`dataSourceStmt`; Plan 1/3 `createPages`, `patchPage`, `movePage`, `trashPage`, `restorePage`, content read (`paging.ts`), `PageRoom.writeContent` and its block validation (Plan 5 Task 10 `<database id="…" [link="…"]/>` rules, Plan 6 button rules); Plan 4 `createRows`, `writeValues` with agent semantics; Plan 6 thread marks in Yjs; Plan 6's inaccessible-page label.
- Produces:
  - `type MarkdownEdit = { mode: 'insert'; markdown: string; after?: string; before?: string } | { mode: 'update'; updates: { old_str: string; new_str: string; replace_all?: boolean }[] /* ≤ 100 */ }`.
  - `planMarkdownEdit(blocks: Block[], edit: MarkdownEdit): { ok: true; ops: BlockEditOp[]; warnings: string[] } | { ok: false; code: 'anchor_not_found' | 'anchor_ambiguous' | 'match_not_found' | 'match_spans_blocks'; params? }` — each top-level block rendered alone with `blocksToMarkdown`; an `after`/`before` anchor must match the start of exactly one top-level block's markdown (leading whitespace ignored); `insert` with no anchor appends; each `old_str` must lie inside the inline text of one block (a nested block counts as its own block; else `match_spans_blocks`) and, without `replace_all`, match once (else `anchor_ambiguous`); unmatched updates become `warnings`; none matched → `match_not_found`. The planner maps a markdown match to plain-text offsets of that block's inline content; a match edge that falls inside markup is widened to the enclosing formatted run.
  - `type BlockEditOp = { op: 'insert'; after: string | null; blocks: Block[] } | { op: 'splice'; id: string; from: number; to: number; inline: InlineContent[] }` (P7-R24/F17). `splice` edits the block's `Y.XmlText` in place (delete `from..to`, insert `inline` with its marks): the block id, marks outside the range and Plan 6 thread marks survive; a mark overlapping the replaced range shrinks as Yjs does for typing. `insert` never touches existing blocks.
  - `PageRoom.editContent(edit: MarkdownEdit, by: { id: string; connection?: string }, opts: { ifUnchangedSince?: number }): Promise<{ ok: true; edited_at: number; warnings: string[] } | { ok: false; status; code; params? }>` — one Yjs transaction in the room's write queue, D1 copy as `writeContent` does; inserted markdown passes `writeContent`'s block validation (Plan 5 `<database>` rules, Plan 6 button rules; P7-R46/F39); same refusals (`page_conflict` with `current_markdown`, `page_locked`, `content_too_large`, `page_content_full`, `content_save_retry`).
  - MCP `update-page` `content` gains `{ mode: 'insert', markdown, after?, before? }` and `{ mode: 'update', updates }` (the `replace`/`append` modes stay); result carries `warnings`. Property writes keep `properties_if_unchanged_since` against `properties_edited_at`; `if_unchanged_since` guards the body only (P4-R23).
  - MCP `fetch` markdown renders references to pages the caller cannot see as the inaccessible-page label with no id or link (Plan 6 F1 carry; P7-R12/F5).
  - `/v1` routes:
    - `GET /v1/pages/:id` → `toNotionPage` (a database id → 400 `validation_error`, `ernation_code` `not_a_page`); a row whose database the caller cannot see gets the `workspace` parent.
    - `POST /v1/pages` (`insert_content`) `{ parent: { page_id } | { database_id } | { data_source_id }, properties, icon?, cover?, markdown?, children? (Task 5) }` → the page; a database parent goes through `createRows`.
    - `PATCH /v1/pages/:id` (`update_content`) `{ properties?, icon?, cover?, in_trash?, archived?, is_locked? }` — properties through `writeValues` with Plan 4's agent semantics (P7-R23/F16: a relation list keeps targets the writer cannot see and `[]` keeps unseen ones; people follow P4-R65/R66; `{hidden: n}` items never reach the write); title/icon/cover/lock through `patchPage`; `in_trash` true/false through trash/restore.
    - `POST /v1/pages/:id/move` (`update_content`) `{ parent: { page_id } | { data_source_id } | { type: 'workspace' } }` → 400 for workspace (ErNation needs a teamspace; use the app or MCP `move-pages`).
    - `GET /v1/pages/:id/markdown?start_offset=` → `{ object: 'page_markdown', id, markdown, truncated: boolean, next_offset: number | null }` (Plan 3's 400,000-character windows; hidden references masked).
    - `PATCH /v1/pages/:id/markdown` (`update_content`) `{ type: 'replace_content', replace_content: { new_str } } | { type: 'insert_content', insert_content: { content, after?, before? } } | { type: 'update_content', update_content: { content_updates: [{ old_str, new_str, replace_all_matches? }] } }` plus `if_unchanged_since?` → `{ object: 'page_markdown', id, edited_at, warnings }`. (Shape follows Notion's MCP `update-page`; Notion's REST spelling is unverified and no consumer uses it today.)
- New error codes: `not_a_page` 400 "Bu bir veritabanı; sayfa değil."; `anchor_not_found` 400 "“{anchor}” ile başlayan blok bulunamadı."; `anchor_ambiguous` 400 "“{anchor}” birden çok yerde geçiyor; daha uzun bir parça verin."; `match_not_found` 400 "Değiştirilecek metin bulunamadı."; `match_spans_blocks` 400 "Değiştirilecek metin tek bir bloğun içinde olmalı.".

- [ ] **Step 1: Write the failing tests.**
  - `markdown-edit.test.ts`: `insert after "## Değişiklik günlüğü" goes right after that heading`; `before an anchor`; `an anchor found twice → anchor_ambiguous`; `update yields one splice inside one paragraph and no op on other blocks`; `old_str across two blocks → match_spans_blocks`; `one of two updates unmatched → a warning, the other applied`; `replace_all splices every match in a block`; `a match edge inside **bold** widens to the bold run`.
  - `v1-pages.test.ts`:
    - `GET a row page has properties and parent data_source_id; GET a plain page has only title`; `a row whose database the token cannot see has a workspace parent`;
    - `POST a row with Notion property values creates it (select by name adds the option)`; `a 2,001-character text object is refused` (400 `validation_error`, `ernation_code text_too_long`);
    - `a member PATCHes a relation with only the visible ids → the hidden target stays`; `a people write of a non-listable person is refused as the app's agent write refuses it`;
    - `PATCH properties with a stale properties_if_unchanged_since → 409 conflict_error`; `PATCH in_trash true then false trashes and restores`; `POST move into a data source makes it a row`;
    - `GET markdown in windows joins to the body`; `GET markdown renders a mention of a hidden page as "Erişilemeyen sayfa" with no id or link`;
    - `PATCH markdown insert_content after a heading keeps an inline comment on another block` (Plan 6 thread mark survives);
    - `PATCH markdown update_content: an inline comment on the edited paragraph outside the replaced text survives; one inside it ends at the range edge`;
    - `markdown insert of a <database> tag and a button follows Plan 5 and Plan 6 rules` (refused or accepted exactly as `writeContent` does);
    - `a read_content token cannot PATCH`.
  - `mcp.test.ts`: `update-page content insert after an anchor`; `update-page content update with a stale if_unchanged_since → page_conflict with current_markdown`; `fetch masks a mention of a hidden page`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- markdown-edit && npm test -w worker -- v1-pages content mcp`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update `instructions.md`, `AI-KULLANIM.md` and the plugin skill (insert/update modes: prefer them over `replace`; property locks use `properties_if_unchanged_since`).
- [ ] **Step 4: Run.** `npm run typecheck && npm test`; `node worker/bench/mcp-cpu.mjs` (case `update-page insert`). Expected: PASS; estimate ≤ 10 ms.
- [ ] **Step 5: Update the spec.** §8 "Sayfa gövdesi": `update-page` modes `insert` and `update` (in-place splice keeps comments); `/v1` pages and markdown; hidden references masked in `/v1` markdown and MCP `fetch`.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): Notion-shaped pages, Markdown endpoints and anchor/match content edits"`

### Task 5: Blocks (`/v1/blocks`) and the container block index (migration 0028)

**Files:**
- Create: `worker/migrations/0028_block_index.sql`, `shared/src/notion/blocks.ts`, `shared/test/notion-blocks.test.ts`, `worker/src/v1/blocks.ts`, `worker/test/v1-blocks.test.ts`
- Modify: `shared/src/notion/index.ts`, `worker/src/rooms/page-room.ts` (`blockChildren`, `blockOps`; `d1Copy` appends the block-index diff), `worker/src/rooms/flush.ts`, `worker/src/databases/backfill.ts` + `worker/src/databases/workspace-do.ts` (Plan 6's backfill job gains the `block_index` pass), `worker/src/pages/write.ts` (`purgeStatements` deletes `block_index` rows of the purged set), `worker/src/v1/pages.ts` (`children` on create), `worker/test/room.test.ts`, `worker/test/backfill.test.ts`, `worker/test/purge.test.ts`, `worker/test/quota.test.ts`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, spec §4, §8, §12

**Migration 0028** (`0028_block_index.sql`; only blocks that have children are indexed, so a page edit writes rows only when a container appears or disappears):

```sql
CREATE TABLE block_index (block_id TEXT PRIMARY KEY, page_id TEXT NOT NULL);
CREATE INDEX block_index_page ON block_index (page_id);
INSERT INTO meta (key, value) VALUES ('block_index_backfill', '0'); -- the last rid done, or 'done'
```

**Interfaces:**
- Consumes: Plan 3 `Block` types and block specs (paragraph, heading, lists, checkListItem, quote, callout, toggle, codeBlock, divider, table, columnList/column, image/file/video/audio/pdf, bookmark, equation, subpage, page-link); Plan 5 Task 10 `database` block `{ databaseId, linkId }` and its markdown `<database id="…" [link="…"]/>`; Plan 6 `button` block, `d1Copy` ref-diff pattern, `Workspace.backfill()` (`worker/src/databases/backfill.ts`, `BACKFILL_AT_KEY`, `schedule()`); PR #8 `purgeStatements(db, set, binds, now)`; Task 2 `toRichText`/`fromRichText`, `NotionCtx`.
- Produces:
  - `toNotionBlock(b: Block, ctx: NotionCtx & { pageId: string }): NotionBlock` and `fromNotionBlocks(input: unknown, newId: () => string): { ok: true; blocks: Block[] } | { ok: false; code: 'invalid_block' | 'too_many_blocks' | 'text_too_long'; params? }`; `MAX_BLOCKS_PER_REQUEST = 100`, two nesting levels per request.
  - Mapping (P7-R46/F39, P7-R12/F5):
    - paragraph ↔ `paragraph`; heading 1–3 ↔ `heading_1..3` (levels 4–6 → `heading_3` out, Notion `heading_4` in → level 4); bullet/numbered/check list ↔ `bulleted_list_item`/`numbered_list_item`/`to_do { checked }`; quote; callout `{ icon: { type: 'emoji' }, color }`; toggle; codeBlock ↔ `code { language, rich_text }` (`'plain text'` ↔ `text`); divider; table ↔ `table { table_width, has_column_header, has_row_header }` + `table_row { cells }`; columnList/column ↔ `column_list`/`column`; bookmark; equation.
    - subpage → `child_page { title }`; a subpage the reader cannot see → `child_page { title: <inaccessible-page label> }` with `has_children: false`.
    - page-link → `link_to_page { type: 'page_id', page_id }`; a hidden target → a `paragraph` whose rich text is the inaccessible-page label (no id, no `href`).
    - Plan 5 `database` block: an inline database (`linkId` = '') → `child_database { title }` (a hidden database → the inaccessible-page label); a linked view (`linkId` ≠ '') → `unsupported` (Notion's API shape for linked views is unverified; parity note).
    - Plan 6 `button` → `unsupported`.
    - media → `image|file|video|audio|pdf` (`file` with absolute URL + `expiry_time`, or `external`). On input, media `{ type: 'file_upload' }` → `invalid_block` until Task 7 adds resolution (P7-R39/F32).
    - anything else → `unsupported`.
    - Every block: `{ object: 'block', id, parent: { type: 'page_id' | 'block_id', … }, created_time, last_edited_time, created_by, last_edited_by, has_children, in_trash: false, archived: false, type, [type] }` (block times = the page's).
  - `PageRoom.blockChildren(parentId: string | null, cursor: number, size: number): Promise<{ ok: true; text: string /* Notion list JSON */ } | { ok: false; code }>` — from the room's document (no D1 read of `content_json` in the Worker). The name avoids the `readBlocks` helper `page-room.ts` already imports (P7-R35/F28).
  - `type BlockOp = { op: 'append'; parent: string | null; after?: string; blocks: Block[] } | { op: 'update'; id: string; block: Partial<Block> } | { op: 'delete'; id: string }`; `PageRoom.blockOps(ops: BlockOp[], by: { id: string; connection?: string }): Promise<{ ok: true; text: string } | { ok: false; status; code; params? }>` — one Yjs transaction, D1 copy like `writeContent`, same refusals.
  - `d1Copy` writes the diff of container block ids (`INSERT OR REPLACE` new, `DELETE` gone) kept in the room's SQLite, in the copy's batch (Plan 6's refs pattern). `purgeStatements` deletes the purged pages' `block_index` rows (PR #8 moved the deletes there; `purgeTrash` is not edited).
  - Backfill (P7-R25/F18): Plan 6's bounded backfill framework (Plan 6 F17) gains a second pass with its own watermark `meta.block_index_backfill` (rid watermark, 200 pages a step, the DO's one alarm through `schedule()` and `BACKFILL_AT_KEY`; Plan 6 F18; nothing calls `setAlarm` directly). It writes the container rows of pages never opened since deploy and ends with `'done'`. The refs pass has finished in production before Plan 7, so this pass does not depend on it.
  - Fallback until `done`: a page-level `GET /v1/blocks/<page id>/children` (the start of every walk, so the page id is in the request's parent chain) on a page with no `block_index` rows reads that page's `content_json` once and writes its container rows in the same D1 batch, so the walk's next container calls resolve.
  - Routes: `GET /v1/blocks/:id` (a page id → its `child_page` block; a container id → that block); `GET /v1/blocks/:id/children?start_cursor&page_size` (`read_content`; page id or container id); `PATCH /v1/blocks/:id/children` (`insert_content`) `{ children ≤ 100, after? }` (page or container); `PATCH /v1/blocks/:id` (`update_content`) `{ <type>: { … }, in_trash? }` and `DELETE /v1/blocks/:id` (`update_content`) for containers. **Deviation (recorded in spec §8; P7-R4):** a leaf block (one without children) is not indexed, so `GET`, `PATCH` and `DELETE /v1/blocks/<leaf id>` answer 404 `block_not_found`; leaves are read through their parent's children list (what every Notion client walking a page does) and edited through the Markdown endpoints or MCP `update-page`. Indexing every block would cost a D1 write per new paragraph and a one-time backfill of every block. A database page → 400 `database_has_no_content`.
- New error codes: `block_not_found` 404 "Blok bulunamadı."; `invalid_block` 400 "Blok geçersiz."; `too_many_blocks` 400 "Bir istekte en çok {max} blok gönderilebilir.".

- [ ] **Step 0: Re-read the merged signatures** (P7-R49/F42): Plan 5's `database` block and markdown tag, Plan 6's `button` block, `d1Copy` refs diff, `Workspace.backfill()`/`BACKFILL_AT_KEY`/`schedule()`, and `purgeStatements` on `main`. Use the merged names and note any difference in the task report.
- [ ] **Step 1: Write the failing tests.**
  - `notion-blocks.test.ts`: every mapped type both ways on an invented page; `an inline database → child_database; a linked view → unsupported; a button → unsupported`; `child_page, link_to_page and child_database of hidden pages carry no id or title`; `a file_upload media block → invalid_block`; `a 101-block request → too_many_blocks {max: 100}`; `three nesting levels → invalid_block`; `an unknown Notion type → invalid_block`; `an unknown BlockNote type → unsupported`.
  - `v1-blocks.test.ts`: `notion-export's walk`: children of the page, then children of a toggle, a column_list, each column and a table, all reachable by id; `paging 150 blocks in 100 + 50`; `append 3 blocks after a given block appears live in an open room`; `update a paragraph's rich_text`; `delete a block`; `a block of a page the token cannot see → 404 object_not_found`; `a database page → 400 database_has_no_content`; `a page never opened since deploy serves a toggle's children` (backfill not done; P7-R25/F18).
  - `room.test.ts`: `a flush that adds a toggle writes 1 block_index row; an edit inside it writes none; deleting it removes the row`.
  - `backfill.test.ts`: `the block_index pass indexes the containers of a page nobody opened, 200 pages a step through schedule(), and ends with meta.block_index_backfill = 'done'`.
  - `purge.test.ts`: `purgeStatements deletes the purged pages' block_index rows` (re-measure the rows-written pin).
  - `quota.test.ts`: `GET children of a container reads ≤ 12 rows and makes 1 room call`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- notion-blocks && npm test -w worker -- v1-blocks room backfill purge quota`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5: Update the spec.** §4 `block_index` (only containers; diff written with the D1 copy; its backfill pass); §8 the leaf-block deviation, the linked-view and button `unsupported` notes; §12 rows per children call and per flush.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): Notion-shaped blocks with a container block index"`

### Task 6: Search, comments and backlinks (REST + MCP; migration 0029)

**Files:**
- Create: `worker/migrations/0029_comment_via.sql`, `worker/src/v1/search.ts`, `worker/src/v1/comments.ts`, `worker/test/v1-search-comments.test.ts`
- Modify: `worker/src/search/search.ts` (`kinds` filter; `listRecent`), `worker/src/comments/routes.ts` (thread writes open to agents holding `insert_comments`), `worker/src/comments/thread-ops.ts` + `worker/src/rooms/page-room.ts` (`threadOp`'s `by.connection`; `comments.via` written), `worker/src/comments/notify.ts` (notifications name the connection), `worker/src/mcp/tools.ts` (`search` widened; `fetch` backlinks; comment tools), `worker/src/v1/routes.ts`, `worker/test/search.test.ts`, `worker/test/comments.test.ts` (Plan 6's thread tests: the `account_session_required` case becomes the capability case), `worker/test/mcp.test.ts`, `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, `worker/bench/mcp-cpu.mjs`, spec §8, §12

**Migration 0029** (`0029_comment_via.sql`; P7-R19/F12):

```sql
ALTER TABLE comments ADD COLUMN via TEXT; -- 't:<token id>' | 'o:<grant id>' for agent comments; NULL for the web session
```

**Interfaces:**
- Consumes: Plan 6 `searchPages(db, me, SearchInput)` with `SearchInput = { q; title_only?; created_by?; teamspaces?; in?; date?; sort?; limit 1..50; cursor? }`, P6-R5 short-query rule (2-character CJK words searched), `PageRoom.threadOp(op, by: { id; name; level })`, D1 `comment_threads` (incl. `block_id`)/`comments`, `page_links`; Task 1 `apiCapability` (thread writes need `insert_comments`); Task 2 `toRichText`, `fromRichText`, `toNotionPage`; Task 3 `resolveIds`, the data source object builder.
- Produces:
  - `SearchInput.kinds?: ('page' | 'database' | 'row')[]`; `listRecent(db, me, { kinds, limit, cursor }): Promise<string>` — visible pages by `edited_at DESC` (the tree's visibility rule; reads grow with the visible set, measured).
  - `POST /v1/search` (`read_content`) `{ query?, filter?: { property: 'object', value: 'page' | 'data_source' }, sort?: { timestamp: 'last_edited_time', direction }, start_cursor?, page_size? }` → list of page objects or data source objects (title search as Notion's; an empty query lists recent). At most 50 results per response (Plan 6 `limit`) with `has_more`; a `page_size` over 50 is clamped. A 1–2 character query follows P6-R5: a CJK word is searched, any other short query answers an empty list, not an error (P7-R37/F30).
  - Comments (Notion objects: `{ object: 'comment', id, parent: { type: 'page_id' | 'block_id', … }, discussion_id: <thread id>, created_time, last_edited_time, created_by: { object: 'user', id }, rich_text, display_name: { type: 'user', resolved_name } }`):
    - `GET /v1/comments?block_id=<page or block>&start_cursor&page_size` (`read_comments`) — a page id lists the page's threads; any other id resolves through `comment_threads.block_id` in D1 (leaf blocks included); a block with no thread → an empty list, not 404 (P7-R38/F31). Open threads first; resolved threads too (Notion lists unresolved only: ErNation adds `resolved: boolean` and `?include_resolved=true`);
    - `POST /v1/comments` (`insert_comments`) `{ parent: { page_id } | discussion_id, rich_text }` → a new page-level thread or a reply, through `threadOp` (`create` / `add`);
    - `PATCH /v1/comments/:id` and `DELETE /v1/comments/:id` (`insert_comments`; own comments, Plan 6 rules) → `edit` / `delete_comment soft`.
  - Agent attribution (P7-R19/F12): `threadOp`'s `by` becomes `{ id: string; name: string; level: Level; connection?: string }`. Thread REST writes (`/api/pages/:id/threads…`) accept agents holding `insert_comments` (Plan 6's session-only check is lifted for them; Task 1's `apiCapability` gates them). The room stores `comments.via` = `me.connection.id` (`'t:<token id>'` or `'o:<grant id>'`) for agents and NULL for the web session; the comment notification names the connection label.
  - MCP tools (Notion MCP counterparts, names without the `notion-` prefix): `create-comment { page, discussion?, markdown }`, `get-comments { page, include_resolved?, discussion? }`, `update-comment { comment, markdown }`, `delete-comment { comment }`, `set-discussion-resolved { discussion, resolved }`, `set-comment-reaction { comment, emoji, on }`. Capabilities `read_comments`/`insert_comments`.
  - MCP `search` gains `title_only?: boolean` (default `false`: titles, bodies and row values, with `hit` and `snippet`), `filters?: { created_by?, teamspaces?, in?, date? }`, `sort?`, `query_type?: 'pages' | 'users'` (users: name/email folded prefix over `listableUserSql`, ≤ 20, `read_user_info`).
  - MCP `fetch` of a page gains `backlinks: [{ id, title, url }]` (≤ 50 visible, newest first) and `backlinks_more: boolean`.

- [ ] **Step 0: Re-read the merged signatures** (P7-R49/F42): Plan 6's `searchPages`/`SearchInput`, `threadOp` and its `by`, the thread routes and their session check, `comment_threads`/`comments` columns, `page_links` and notifications on `main`. Use the merged names and note any difference in the task report.
- [ ] **Step 1: Write the failing tests.**
  - `v1-search-comments.test.ts`:
    - `Atlas's diagnose search: filter object data_source returns the visible databases' data sources with title[].plain_text`; `a query finds a page by a folded title`; `a page the token cannot see is never returned`;
    - `page_size 100 answers 50 results and has_more`; `a 2-character CJK query finds a page; a 2-letter Latin query answers an empty list`;
    - `POST a page comment, reply by discussion_id, GET lists both with the same discussion_id`;
    - `GET /v1/comments?block_id=<leaf paragraph with a thread> lists it; a leaf block with no thread → an empty list`;
    - `a token comment stores via 't:<id>'`; `an OAuth comment stores via 'o:<id>'`; `a session comment stores via NULL`; `the comment notification names the connection`;
    - `PATCH another person's comment → 403 restricted_resource`; `a read_content token cannot POST comments (restricted_resource, ernation_code capability_missing)`; `a comment on a page the token cannot see → 404`.
  - `comments.test.ts`: `a token's thread write over /api with insert_comments succeeds; without it → 403 capability_missing`.
  - `mcp.test.ts`: `EXPECTED_TOOLS` gains the six comment tools; `search finds a body word with a snippet`; `search query_type users finds a person by email prefix`; `fetch lists backlinks`; `create-comment then set-discussion-resolved hides it from get-comments without include_resolved`.
  - `search.test.ts`: `kinds ['database'] returns only databases`.
- [ ] **Step 2: Run and see them fail.** `npm test -w worker -- v1-search-comments comments mcp search`. Expected: FAIL.
- [ ] **Step 3: Implement** and update the docs and plugin skill.
- [ ] **Step 4: Run.** `npm run typecheck && npm test`; bench cases `/v1/search`, `get-comments`. Expected: PASS; estimates ≤ 10 ms.
- [ ] **Step 5: Update the spec.** §4 `comments.via`; §8 tool list (comments, widened search, backlinks), agent comments attributed by connection, `/v1/search` 50-result pages; §12 rows per call.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): Notion-shaped search and comments with connection attribution; MCP comments, full search and backlinks"`

### Task 7: Views, file uploads, versions and favorites (REST + MCP; migration 0030)

**Files:**
- Create: `worker/migrations/0030_file_uploads.sql`, `worker/src/v1/views.ts`, `worker/src/v1/file-uploads.ts`, `worker/test/v1-views-files.test.ts`
- Modify: `worker/src/files/routes.ts` + `worker/src/files/files-do.ts` (staged uploads, attach), `worker/src/cron-budget.ts` (`CRON_D1_CALLS.uploads`), `worker/src/index.ts` (cron purge of expired uploads), `shared/src/notion/blocks.ts` (media `file_upload` resolution replaces Task 5's refusal), `worker/src/mcp/tools.ts`, `worker/src/v1/routes.ts`, `worker/test/mcp.test.ts`, `worker/test/cron.test.ts`, `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, `shared/src/errors.ts`, `web/src/i18n/en.ts`, spec §4, §8

**Migration 0030** (`0030_file_uploads.sql`):

```sql
CREATE TABLE file_uploads (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  size INTEGER, file_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending', 'uploaded', 'attached', 'expired')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX file_uploads_expiry ON file_uploads (expires_at) WHERE status IN ('pending', 'uploaded');
```

**Interfaces:**
- Consumes: Plan 5 `Workspace.updateViews`, `FullView`, `VIEW_TYPES`, `normalizeView`, `keepUnseen` (P5-R41/R61); Task 2 `toNotionFilter`/`fromNotionFilter`, `toNotionSorts`/`fromNotionSorts`, `fromNotionValue` (files); Task 5 `fromNotionBlocks`; Plan 3 `Files` DO (`put`, `Files.copyMany` per shard), `files_bytes`/`file_shards` reservations, PR #8's live-page check (PR8-R1 d), history routes (list, version, restore); favorites `PUT/DELETE /api/favorites/:pageId`; `cron-budget.ts` (`CRON_D1_CALLS`, `CRON_SUBREQUESTS = 50`).
- Produces:
  - View object: `{ object: 'view', id, name, type, parent: { type: 'database_id', database_id }, data_source_id, filter: <Notion filter> | null, sorts: <Notion sorts>, configuration: { group_by, sub_group_by, hidden_properties: string[], property_order: string[], open_in, … type-specific FullView fields as they are } }`. Routes: `GET /v1/databases/:id/views` (`read_content`), `GET /v1/views/:id` (found by scanning `databases.views` — reads = number of databases, measured), `POST /v1/views` (`update_content`) `{ database_id | data_source_id, type, name, filter?, sorts?, configuration? }`, `PATCH /v1/views/:id`, `DELETE /v1/views/:id` → `ViewOp`s. Linked views (Plan 5 `linked_views`) are not in the API (app only).
  - Masked view values (P7-R22/F15): a filter value the caller cannot see is written out as `{"$hidden": n}` in the value slot (documented non-Notion object); on input `fromNotionFilter` passes it unchanged so Plan 5's `keepUnseen` restores the stored id; a placeholder with no stored match → 400 `validation_error` (`ernation_code: 'invalid_view'`, P5-R61). MCP `create-view`/`update-view` follow the same rule.
  - File uploads (P7-R21/F14):
    - `POST /v1/file_uploads` (`insert_content`) `{ mode?: 'single_part', filename, content_type }` → `{ object: 'file_upload', id, status: 'pending', filename, content_type, upload_url: ${origin}/v1/file_uploads/<id>/send, expiry_time: +1 h }`; `multi_part` and `external_url` modes → 400 `validation_error`.
    - `POST /v1/file_uploads/:id/send` (multipart `file`, ≤ 20 MB and ≤ the workspace `max_file_mb`) → `status: 'uploaded'`; the bytes are staged in `Files` under the upload id and reserved in `files_bytes`/`file_shards` under the upload row (no page).
    - `GET /v1/file_uploads/:id`.
    - Attach: a `{ type: 'file_upload', file_upload: { id } }` value in a files property, a media block (resolved by `fromNotionBlocks` from this task on; P7-R39/F32) or an icon/cover runs PR #8's live-page check on the target page, `Files.copyMany` into that page (or moves the chunks), sets `status 'attached'` and frees the staging reservation in the same batch. A target page trashed or deleted meanwhile → refused, the staging reservation kept until expiry.
    - The daily cron purges expired uploads (1 h): it deletes their chunks through the `Files` shards and frees their reservations; it is counted in `cron-budget.ts` as `CRON_D1_CALLS.uploads`, with its subrequests inside `CRON_SUBREQUESTS = 50`, and `cron.test.ts` pins it. `purgeStatements` gains nothing for uploads (they have no page).
  - MCP: `create-view { database, type, name, filter?, sorts?, group_by?, … }`, `update-view { view, …, delete?: true }` (filters by property name, Plan 4 agent format, `$hidden` placeholders as above); `create-attachment { page, name, url } | { page, name, data_base64 (≤ 5 MB) }` → `{ url, markdown }` (the media tag to paste into content); `get-file-download-urls { urls }` → absolute URLs valid for the caller's credential; `list-versions { page }`, `get-version { page, version }` (markdown of that version, hidden references masked), `restore-version { page, version }` (`update_content`); `list-favorites`, `update-favorites { add?: id[], remove?: id[] }`. `duplicate-page` already exists (Plan 4) and is not added here (P7-R20/F13).
- New error codes: `upload_not_found` 404 "Yükleme bulunamadı."; `upload_expired` 400 "Yüklemenin süresi doldu; yeniden yükleyin."; `upload_not_ready` 409 "Dosya henüz gönderilmedi.".

- [ ] **Step 1: Write the failing tests.**
  - `v1-views-files.test.ts`:
    - `list views of a database; create a board grouped by status; patch its filter (Notion filter in, Notion filter out); delete it; deleting the last view → 400 (last_view)`; `a read_content token cannot create views`;
    - `a member PATCHes a view whose relation filter holds a hidden id → the stored id survives; no response carries it`; `a $hidden placeholder with no stored match → 400 invalid_view`;
    - `upload: create → send 1 KB → the bytes are reserved under the upload → attach to a files property → the page's files value has a file URL that downloads the bytes, and the staging reservation is freed`;
    - `a media block with a file_upload attaches it`;
    - `attaching to a page trashed after send → refused; the staging reservation stays until expiry`;
    - `send over 20 MB → 400`; `attaching before send → 409 upload_not_ready`; `attaching an already attached upload → 404 upload_not_found`; `another person's upload id → 404 upload_not_found`.
  - `mcp.test.ts`: `EXPECTED_TOOLS` gains `create-view, update-view, create-attachment, get-file-download-urls, list-versions, get-version, restore-version, list-favorites, update-favorites` (nine; `duplicate-page` is already listed); one happy path and one refusal (`page_not_found` or `capability_missing`) each.
  - `cron.test.ts`: `an upload older than 1 h is expired by the cron, its chunks dropped from the Files shards and its reservation freed`; `a whole cron run stays within cronD1Calls() and CRON_SUBREQUESTS with CRON_D1_CALLS.uploads counted`.
- [ ] **Step 2: Run and see them fail.** `npm test -w worker -- v1-views-files mcp cron`. Expected: FAIL.
- [ ] **Step 3: Implement** and update the docs and plugin skill.
- [ ] **Step 4: Run.** `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5: Update the spec.** §4 `file_uploads` and staging reservations; §8 tool list, `/v1` views (with the `$hidden` deviation) and uploads; §12 the cron budget line for uploads.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): views, file uploads, versions and favorites over REST and MCP"`

### Task 8: SQL mode — `SqlRunner` Durable Object and MCP `query` `mode: 'sql'`

**Files:**
- Create: `shared/src/notion/sql.ts`, `shared/test/notion-sql.test.ts`, `worker/src/databases/sql-runner.ts` (class `SqlRunner`), `worker/src/databases/sql.ts`, `worker/test/sql.test.ts`
- Modify: `worker/package.json` + `package-lock.json` (`sql.js` exact), `worker/wrangler.jsonc` (binding `SQL_RUNNER` → `SqlRunner`; DO migration `{ "tag": "v3", "new_sqlite_classes": ["SqlRunner"] }` appended), `worker/src/env.ts`, `worker/src/index.ts` (`export { SqlRunner }`), `worker/src/databases/workspace-do.ts` (`sql` RPC; it calls `SqlRunner`), `worker/src/mcp/tools.ts` (`query` modes), `worker/test/mcp.test.ts`, `worker/test/quota.test.ts`, `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`, `AGENTS.md` (DO tag `v3`), `shared/src/errors.ts`, `web/src/i18n/en.ts`, spec §3, §8, §12

**Interfaces:**
- Consumes: Plan 4 cache rows and visibility masking (the DO's `Visibility`; no visibility rule of its own, P7-R49/F42); Task 2 value model; Task 3 `resolveIds`.
- Produces:
  - `sqlTable(schema: Schema, dsId: string): { name: string /* "collection://<dsId>" */; create: string; columns: { name: string; prop: string | null }[] }` — Notion MCP's column conventions: `url`, `createdTime`, one column per property by name; a property named `id` or `url` becomes `userDefined:<name>`; date-like → `date:<Name>:start`, `date:<Name>:end`, `date:<Name>:is_datetime`; checkbox `'__YES__'`/`'__NO__'`; number, unique_id number → REAL/INTEGER; select/status → name; multi_select, people, relation, files → JSON array text (relation/people as URLs/ids); formula/rollup → their value (text for lists).
  - `sqlRows(schema, rows: NotionRowInput[], ctx): unknown[][]` in column order.
  - `Workspace.sql(by: Caller, dsIds: string[] /* ≤ 10 */, query: string, params: unknown[]): Promise<DbResult<string /* { columns, rows, has_more } */>>` (P7-R32/F25) — builds the tables (only the caller's visible rows, masked like `query`) inside the DO, calls `env.SQL_RUNNER.get(idFromName('sql:' + by.id)).run(tablesJson, query, params)` DO-to-DO, and returns the result text. The Worker makes one DO call and never holds the tables. `sqlTables` is a private helper of the DO, not an RPC.
  - `class SqlRunner extends DurableObject<Env>`: `run(tablesJson: string, sql: string, params: unknown[]): Promise<string /* { columns, rows (≤ 100), has_more } or { error: { code, message } } */>` — `initSqlJs` once per isolate with the Workers-imported wasm; a fresh in-memory database per call: create tables, insert rows in one transaction, `PRAGMA query_only = ON`, then exactly one statement (`db.prepare`; more than one → `sql_invalid`), bind `params` (≤ 100), step at most 101 rows; no storage writes ever. Addressed `idFromName('sql:' + caller id)` so a runaway query resets only that caller's runner.
  - MCP `query`: `mode?: 'rows' | 'sql'` (default `rows` = Plan 4); `database` becomes optional and a zod refine requires exactly one of `database` (rows) and `data_sources` (sql); `sql` takes `{ data_sources: string[] /* ids, collection:// URLs, ≤ 10 */, query: string /* ≤ 20,000 chars */, params?: (string | number | boolean | null)[] }` → `{ columns, rows, has_more }` through `Workspace.sql`. A runner reset or exception → `sql_timeout`.
- New error codes: `sql_invalid` 400 "SQL sorgusu geçersiz: {message}"; `sql_read_only` 400 "SQL kipi yalnız okur."; `sql_timeout` 503 "SQL sorgusu çok uzun sürdü."; `sql_too_many_tables` 400 "Bir sorguda en çok {max} veri kaynağı.".

- [ ] **Step 1: Write the failing tests.**
  - `notion-sql.test.ts`: column names for the fixture (`date:Tarih:start`, `userDefined:URL`, checkbox `__YES__`, multi_select JSON); rows in column order.
  - `sql.test.ts`: `SELECT count(*) FROM "collection://<ds>" WHERE "Durum" = ?` with params → the count; `a join of two data sources by relation URL`; `INSERT/UPDATE/DROP → sql_read_only`; `two statements → sql_invalid`; `a table not listed → sql_invalid (no such table)`; `a syntax error → sql_invalid with SQLite's message`; `150 result rows → 100 rows and has_more`; `a SQL table holds only the caller's visible rows` (Review Focus 1); `eleven data sources → sql_too_many_tables {max: 10}`; `a runner that throws → sql_timeout`; `no storage row is written by a query` (`runInDurableObject`: `ctx.storage.sql.databaseSize` unchanged).
  - `mcp.test.ts`: `query mode sql with data_sources and no database returns columns and rows`; `query with both database and data_sources, or neither, → invalid input`; `mode rows still answers like Plan 4`.
  - `quota.test.ts`: `an MCP SQL query is one DO call in the Worker`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- notion-sql && npm test -w worker -- sql mcp quota`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add `sql.js` at an exact version ≥ 14 days old (`npm view sql.js time`).
- [ ] **Step 4: Run and check the size gate** (P7-R26/F19).
  - `npm run typecheck && npm test`. Expected: PASS.
  - `npx wrangler deploy --dry-run --outdir /tmp/ern-bundle --config worker/wrangler.jsonc`, then gzip-size the output. Expected: ≤ 3 MB compressed and the `v3` migration listed.
  - Ask the controller to run `npx wrangler versions upload --config worker/wrangler.jsonc`. Expected: the account accepts the script size and the `v3` class.
  - Either over the limit or refused → stop and report BLOCKED (P7-R7 fallback is a USER STEP decision: lazy-load or SQL mode to Aşama 2).
  - Bench: a `SqlRunner.run` over 3,000 rows (DO CPU, recorded) ≤ 500 ms median.
- [ ] **Step 5: Update the spec.** §3 adds the `SqlRunner` DO (no stored data; called by the Workspace DO); §8 `query` SQL mode; §12 the bundle size and SQL CPU.
- [ ] **Step 6: Commit.** `git commit -m "feat(mcp): read-only SQL mode over data sources in a SqlRunner Durable Object"`

### Task 9: Chairman/Atlas compatibility suite (private `chairman-atlas`, branch `ernation-sync`)

Done in `~/Documents/GitHub/chairman-atlas` after `git pull` on `main`. ErNation runs from its own worktrees, never from the user's `../ernation` working tree (P7-R28/F21): `../ernation-p7-main` (detached at `main`) and `../ernation-p7` (branch `plan-07-atlas`, or the existing worktree that holds it). Atlas code is not changed in this task.

**Files (chairman-atlas):**
- Create: `scripts/ernation-compat/record.js`, `scripts/ernation-compat/local.js`, `scripts/ernation-compat/seed.js`, `scripts/ernation-compat/shape.js`, `scripts/ernation-compat/skill-flow.js`, `scripts/ernation-compat/skill-steps.json`, `scripts/check-ernation-compat.js`, `scripts/fixtures/ernation-golden/requests.json`, `scripts/fixtures/ernation-golden/responses/*.json`
- Modify: `package.json` (`"check:ernation": "node scripts/check-ernation-compat.js"`; not part of `npm run check`, which must keep running without ErNation), `docs/SISTEM.md` (a "ErNation uyumluluk paketi" section), `AGENTS.md` (when to run it)

**Interfaces:**
- Consumes: Atlas `src/notion.js` (`fetchRaw`, `diagnose`, `normalizeRow`, `KINDS`, `RAW_KEYS`, `setApiBase`, `call`), `server/sync.js` (`syncOnce`, `changesBody`, `ensureSchema`), `src/notion-export.js` (`exportNotion`), `scripts/fixtures/fake-d1.js`, `scripts/fixtures/atlas-test-data.json`, `notion/schema/*.json` (7 tables incl. `coord.json`; `cleanProperty` output: option names only, status groups as name lists, rollup `{ relation, property, function }`, relation `{ data_source_id, dual }`, formula `{ expression }`), `notion/pages/*.md`; ErNation `/v1` (Tasks 1–8), `/api` (Plan 4 database and page routes), `/mcp`, `/api/changes`, `e2e/serve.mjs` (`E2E_STATE`, `E2E_PORT`; P5-R65), `/auth/invite` + `x-bootstrap`, `/auth/join`, `shared/src/kdf.ts` parameters.
- Produces:
  - `record.js` (run once by the user holding `NOTION_TOKEN` in their own shell; never in chat; USER STEP, P7-R6): wraps `fetch`, runs `diagnose`, `fetchRaw`, one Notion-mode `syncOnce` fill + incremental pass, and `exportNotion` into a temp dir against real Notion; writes every request (`method`, path with ids, body) to `requests.json` and each distinct response kind (data source query page, page, property item list, data source, users/me, search, blocks children per block type) to `responses/<kind>.json` with volatile values masked (`request_id`, signed URLs, `expiry_time`, timestamps → `"<iso>"`). Without `NOTION_TOKEN` it refuses and says so; `--requests-only` records requests from the mock.
  - `local.js`: `startErnation({ dir, port: 8798, state: 'e2e/.state-atlas' }) → { origin, stop, session, fullToken, readToken }` — spawns `node e2e/serve.mjs` in `dir` with `E2E_PORT=8798` and `E2E_STATE=e2e/.state-atlas` (`serve.mjs` wipes its state folder, so never the default), reads the throwaway secret from `<dir>/e2e/.state-atlas/.dev.vars`, bootstraps an owner (`POST /auth/invite` with `x-bootstrap`, `GET /auth/salt`, `POST /auth/join` with the PBKDF2 key from `node:crypto` webcrypto: SHA-256, 600,000 rounds, 32 bytes, base64url; `Origin` header = origin), keeps the owner's session cookie (sessions are not rate limited; P7-R27/F20), and mints one all-capability token and one `read_content` token through `POST /api/tokens`. Session and tokens live in memory only.
  - `seed.js`: `seedChairman(origin, session) → { sources: { mechanics, ui, tests, log, work, evidence, coord }, idMap: Map<fixtureId, ernationId> }` (P7-R27/F20) — seeds through `/api` with the owner session: a teamspace page, the 7 databases from `notion/schema/*.json` (plain properties first, then relations as dual properties, then rollups, then formulas; the `cleanProperty` shapes converted to Plan 4 schema-op inputs), the rules and protocol pages from `notion/pages/*.md`, and the fixture rows (`atlas-test-data.json`, plus the 30-item relation rows of `check-web-sync.js`). A seed step with no `/api` route uses a dedicated seeding token through `/v1` (Notion property inputs) and waits out every 429 by its `Retry-After`.
  - `shape.js`: `shapeCovers(golden: unknown, actual: unknown, ignore: string[]): string[]` — every JSON path of the golden (arrays collapsed to `[]`, property maps collapsed by property `type`) exists in the actual with the same JSON type (`null` matches any); returns the missing paths.
  - `skill-steps.json` (P7-R41/F34): the `/chairman-memory` flow as data, one entry per step `{ step: string, tool: string, args: object /* "$sources.<key>", "$row", "$stamp" placeholders */, expect?: { error?: string, has?: string[] } }`, in the command's order: fetch the rules page by title search; `query` Çalışma Günlüğü sorted by Tarih descending, `page_size 10`; `query` Koordinasyon with `Durum ≠ Kapandı` and `Kime ∈ {Herkes, AI Mekanik}`; page through every Mekanikler row (formula columns come back as values, not refs); lock a row (`update-page` properties "Üzerinde Çalışan", "Kilit Zamanı" with time and `properties_if_unchanged_since` = the row's `properties_edited_at` from `fetch`/`query`; P7-R11/F4); a second lock with the stale stamp → `page_conflict` with `current_properties`; insert a line after "## Değişiklik günlüğü" in that row's body (`update-page` content `insert`); create a Çalışma Günlüğü row with relations to the row; unlock; every id passed as the skill's `collection://…` form.
  - `skill-flow.js`: `runSkillFlow(origin, token, sources, steps = skill-steps.json) → { calls: number }` (throws on a failed step) — JSON-RPC over `/mcp` (`initialize`, then `tools/call`; accepts JSON or SSE answers) replaying `skill-steps.json` exactly; honours 429 `Retry-After`.
  - `check-ernation-compat.js` (`ERNATION_DIR` default `../ernation-p7`): starts ErNation, seeds, then asserts (every check honours 429 `Retry-After` and prints the calls it made):
    1. **Requests**: every recorded request, ids mapped through `idMap`/`sources`, answers 2xx from ErNation with the `read_content` token.
    2. **Shapes**: `shapeCovers(golden, actual)` is empty for every recorded response kind (`SHAPE_IGNORE` lists Notion-only fields, e.g. `public_url`, `request_id`, `developer_survey`).
    3. **Values**: `fetchRaw(readToken, sources)` against `${origin}/v1` equals the fixture rows after id mapping, ignoring `url`, `created`, `edited` — the same comparison `check-web-sync.js` makes against the mock.
    4. **Config switch only**: unmodified Notion-mode `syncOnce` with `NOTION_TOKEN` = the read token and `NOTION_API` = `${origin}/v1` fills a `fakeD1` mirror equal to (3), inside `MAX_NOTION_CALLS` per run; after one row edit, the next incremental pass's timestamp query returns that row only, not the day's whole edit set (instant filters, P7-R10/F3). (In production the Atlas Worker also needs Task 10's `ERNATION` service binding: a fetch from one Worker to another of the same account through `workers.dev` fails without `global_fetch_strictly_public`.)
    5. **Schema**: `exportNotion` against ErNation (fetch rewritten from `api.notion.com/v1` to `${origin}/v1`) writes `schema/*.json` equal to `notion/schema/*.json` except ids (names, types, options, status groups, relations and their dual names, rollup functions, formula expressions, number formats, prefixes).
    6. **Skill**: `runSkillFlow` passes, including the second lock's `page_conflict` with `current_properties`.
    Prints a one-line summary per check with its call count; exit 0 only when all pass.

- [ ] **Step 1: Capture the requests and record the goldens.** The request list comes from running the code paths with the existing mock (no token): `node scripts/ernation-compat/record.js --requests-only`. Expected: `requests.json` lists the data source query (with and without the timestamp filter, `filter_properties=title`), property items, pages, users/me, data sources, search, block children. Response goldens need real Notion: **USER STEP (P7-R6)** — ask the controller to have the user run `NOTION_TOKEN=… node scripts/ernation-compat/record.js` in their own terminal (the token never enters the chat or a file). Until then the suite runs checks 1, 3–6 and marks 2 "skipped: no goldens".
- [ ] **Step 2: Write the suite and run it against ErNation before Tasks 1–8 land.** `git -C ../ernation worktree add --detach ../ernation-p7-main main`, then `ERNATION_DIR=../ernation-p7-main npm run check:ernation`. Expected: FAIL on check 1 (`/v1` 404). The user's `../ernation` working tree is never checked out or changed.
- [ ] **Step 3: Run it against `plan-07-atlas`.** `git -C ../ernation worktree add ../ernation-p7 plan-07-atlas` unless a worktree already holds that branch (then point `ERNATION_DIR` at it), then `ERNATION_DIR=../ernation-p7 npm run check:ernation`. Expected: all six checks PASS. A failure is a bug in ErNation's Tasks 1–8: report it with the failing path or step, fix it there (with a test in ErNation's own suite using invented data), and re-run.
- [ ] **Step 4: Run Atlas's own checks.** `npm run check`. Expected: PASS (unchanged). Then remove `../ernation-p7-main` (`git -C ../ernation worktree remove ../ernation-p7-main`); `../ernation-p7` stays for Tasks 10 and 11.
- [ ] **Step 5: Commit on `ernation-sync`** (private repo; goldens contain Chairman data and stay here; not pushed to Atlas `main`, P7-R5). `git commit -m "test: ErNation compatibility suite from Atlas's and /chairman-memory's real calls"`

### Task 10: Atlas — config switch and change-log sync (private `chairman-atlas`, branch `ernation-sync`)

**Files (chairman-atlas):**
- Modify: `src/notion.js` (`setFetch`, `apiBase`, `NOTION_API` from `process.env` in Node; error text `json.message ?? json.error`), `src/notion-export.js` (uses `notion.call`'s base and fetch; keeps its 429 retry), `worker/index.mjs` (`prepare(env)`: `if (env.ERNATION) notion.setFetch((url, init) => env.ERNATION.fetch(url, init))`; base from `env.NOTION_API`), `server/sync.js` (ErNation mode in both parts), `wrangler.jsonc` (`services` += `{ "binding": "ERNATION", "service": "ernation" }`; `vars`: `SYNC_SOURCE: "notion"` — the switch stays off on this branch), `scripts/check-web-sync.js`, `scripts/fixtures/notion-mock.js` (an ErNation change log: `GET /api/changes?since&rows=1` with `epoch`, `seq`, `more`, `changes: [{ seq, page_id, kind, ds?, db? }]`; a `GET /v1/data_sources/:id`; errors `{ error, code }`), `docs/SISTEM.md` (Web Atlas › ErNation), `AGENTS.md`

**Interfaces:**
- Consumes: ErNation `/api/changes?rows=1` (`ds`, `db` from Task 3), `/v1` (Tasks 1–3); Atlas `createRun`, `store`, `forget`, `changes`, `sweep`, `explain`, `KINDS`, `PARTS = { a: ['mechanics', 'ui', 'bugs', 'logs'], b: ['work', 'evidence'] }`, `ROWS_PER_RUN`, `MAX_NOTION_CALLS`.
- Produces:
  - `notion.setFetch(fn: typeof fetch): void`, `notion.apiBase(): string`.
  - Error texts (P7-R43/F36): in ErNation mode `call()` and the change-log fetch read `json.message ?? json.error`; `explain(err)` keys on status as below.
  - Atlas meta keys: `ern_seq` (change-log watermark), `ern_marks` (JSON `{ [source key]: { since?: true, full?: true, schema?: true } }`), `ern_pending` (row ids to check), `ern_sweep_due`, `ern_schema_hash` (JSON `{ [source key]: hash }`).
  - `syncOnce` in ErNation mode (`env.SYNC_SOURCE === 'ernation'`), split across the existing parts (P7-R13/F6):
    1. First run after the switch (`meta.source !== 'ernation'`): new epoch, `ready = 0`, rows cleared → the existing first fill reads every source from ErNation (150 rows a run), each part filling its own sources as today.
    2. **Part `a`**, otherwise: one call `GET <origin of NOTION_API>/api/changes?since=<meta.ern_seq>&rows=1` with the token (P7-R8/F1). Idle → done (one ErNation call, ≤ 6 D1 rows read there).
    3. A different `epoch` → refill as in 1. Otherwise each entry (P7-R9/F2):
       - `page_id ''` → `meta.ern_sweep_due`.
       - `ds` of a mirrored source, no `db` → mark `since` for that source; its `page_id` joins the pending candidates.
       - `db: true` with kind `row` (aggregated: share, move, trash, restore, PR #8's relation cleanup) or `computed` → mark `full`: an unfiltered query paged by 100 under `ROWS_PER_RUN`, whose stored-JSON comparison writes only rows that changed. Never by `dbv`.
       - `db: true` with kind `schema` → mark `schema`: one `GET /v1/data_sources/:id`; Atlas hashes the names, types and option names of the properties it reads (`KINDS`) and compares with `meta.ern_schema_hash`; only a difference marks `full` (and stores the new hash).
       - Part `a` runs the marks of its small sources (`mechanics`, `ui`, `bugs`, `logs`) and writes the marks of `work`/`evidence` to `meta.ern_marks`.
    4. **Part `b`**: runs the marks of `work`/`evidence`, the ≤ 5 pending page checks, and one sweep page when due. Nothing marked, pending or due → no call.
    5. Marked sources with `since` run the existing `changes([keys])` (timestamp watermark queries, now instant-precise). Ids from the log that the query did not return and that the mirror holds go to `meta.ern_pending`; up to 5 per run are checked with `GET /v1/pages/:id` (`in_trash`, 404 or another data source → `forget` or `store` under the right source).
    6. `ern_sweep_due` runs one sweep page (the existing `sweep`) per run until a pass completes, then clears it. No sweep otherwise.
    7. `ern_seq` advances only after part `a`'s writes (including the marks) succeed, in its final meta batch; a mark is cleared only by the part that ran it, after its writes succeed; `more: true` continues next run. Both parts keep `ROWS_PER_RUN` and `MAX_NOTION_CALLS`.
  - `explain(err)` ErNation texts when `SYNC_SOURCE === 'ernation'`: 401 "Sunucudaki ErNation anahtarı geçersiz ya da iptal edildi. Ayarlar › Bağlantılar'dan yeni bir salt okunur anahtar oluşturup Cloudflare › chairman-atlas › NOTION_TOKEN'a girin."; 404 "ErNation anahtarının hesabı tablolara erişemiyor: hesap The Chairman teamspace'inde olmalı."; 429 "ErNation hız sınırı. Bir dakika içinde tekrar denenecek."; 503 "ErNation şu an yanıt vermiyor; bir dakika sonra yeniden denenecek."; any other status shows `json.message ?? json.error`.
- Budget (record in `docs/SISTEM.md` and ErNation spec §12 at Go-live): idle 1 ErNation request/min in part `a` and none in part `b` (1,440/day, ≤ 8,640 D1 rows read) vs 7 Notion queries/min today; a busy minute ≤ 1 + changed sources + schema checks + 5.

- [ ] **Step 1: Write the failing checks** in `scripts/check-web-sync.js` (ErNation pass, mock with change log):
  - `an idle ErNation run makes exactly one call (/api/changes?rows=1) in part a and none in part b`;
  - `an edit in one source makes one changes call and one query of that source only`;
  - `a burst on work is read by part b; part a stays one call`;
  - `a trashed row is forgotten without a sweep` (log entry + `GET /v1/pages/:id` → `in_trash`);
  - `a share of a database re-reads it`; `a rollup change on a mirrored source arrives`; `a view edit costs one call and no re-read`; `a property rename re-reads`;
  - `a new ErNation epoch refills every source`;
  - `an entry with page_id "" schedules a sweep that runs to the end of one pass`;
  - `the first ErNation run after Notion mode starts a new epoch and refills`;
  - `a 429 or 503 keeps the change-log watermark and reports the reason`; `a /api/changes error {error, code} shows its text`;
  - `with SYNC_SOURCE unset the Notion path is unchanged` (the existing checks still pass);
  - `notion-export uses NOTION_API when set` (mock records the base).
- [ ] **Step 2: Run and see them fail.** `node scripts/check-web-sync.js`. Expected: FAIL on the ErNation pass.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.**
  - `npm run check` (all). Expected: PASS.
  - `ERNATION_DIR=../ernation-p7 npm run check:ernation` with the ErNation-mode sync added as check 7: `syncOnce` parts `a` and `b` with `SYNC_SOURCE=ernation` over the local ErNation fill the same mirror; an edit made through `/v1` arrives in the next run with 2 calls; a view edit costs no re-read. Expected: PASS.
  - Local Worker e2e: `npx wrangler dev --test-scheduled` with `.dev.vars` `SYNC_SOURCE=ernation`, `NOTION_API=http://127.0.0.1:8798/v1` and a local token (service binding absent locally → global fetch), then `curl /cdn-cgi/handler/scheduled` and `curl /api/changes?since=0`. Expected: the mirror fills.
- [ ] **Step 5: Commit on `ernation-sync`** (not pushed to Atlas `main`, P7-R5). `git commit -m "feat(web): ErNation source for the Web Atlas sync through its change log (switch off)"`

### Task 11: `/chairman-memory` and the setup guide for ErNation (private `chairman-atlas`, branch `ernation-skill`)

Branch `ernation-skill` from `ernation-sync`. This text ships only at Plan 8's cutover (it names ErNation tools; releasing it earlier would break every AI while the data is still in Notion). The branch stays unmerged until then (P7-R5, USER STEP).

**Files (chairman-atlas):**
- Modify: `src/ai-commands/chairman-memory.md`, `src/ai-install.js` (`DESCRIPTION`: "ErNation'dan kaldığın yeri bul…"), `docs/guide-template.md` (section 6: connect ErNation), `docs/CHAIRMAN_ATLAS_AI_KURULUM.md` (regenerated by `npm run guide`), `docs/SISTEM.md`
- Create: `scripts/check-ai-command.js` (added to `npm run check`)

**Interfaces:**
- Consumes: ErNation MCP tool names and shapes after Task 8 (`search`, `fetch`, `query` rows/sql, `create-pages`, `update-page` with `properties` + `properties_if_unchanged_since`, content `insert`/`update` + `if_unchanged_since`, comment tools), id forms accepted by `resolveIds` (`collection://…`, notion.so URLs; Task 3); Task 9 `scripts/ernation-compat/skill-steps.json`.
- Produces (the command text; Turkish, same section order and rules as today):
  - §0.1: "ErNation MCP araçların (`ernation` sunucusu) var mı? Yoksa kurulum rehberinin 6. bölümü."
  - §0.2: "çelişkide Notion kazanır" → "çelişkide ErNation kazanır" (P7-R42/F35).
  - Sabitler: the 7 tables keep their `collection://<id>` ids (ErNation resolves them; Plan 8 keeps the ids); hub and rules pages as ErNation URLs `https://ernation.chairman-atlas.workers.dev/p/<id>`; the rules page is named "📘 Çalışma Kuralları" (Plan 8 renames the page at import; Task 12 records it for Plan 8).
  - §1.7: "`query` ile (sayfa başına 100, `next_cursor` bitene kadar) çek; formül ve roll-up kolonları ErNation'da değerleriyle gelir — yine de onlara yazma." (`formulaResult://` text removed.)
  - §3.4 lock (P7-R11/F4): `update-page` `properties` with `properties_if_unchanged_since` = the row's `properties_edited_at` (from `fetch`/`query`); on `page_conflict` read `current_properties`: someone else locked → step back.
  - §5.3: `update-page` `content: { mode: 'insert', after: '## Değişiklik günlüğü', markdown }`.
  - §5.5/Koordinasyon: `create-pages` with `parent: { type: 'database', id: 'collection://…' }`, a top-level `title` and properties by name (P7-R42/F35); the Cevap property appended by read-then-write with `properties_if_unchanged_since`.
  - §5.8 hub diagram: `fetch` the hub page, then `update-page` content `update` with `if_unchanged_since` (the body clock).
  - No "Notion" word remains outside the history note.
  - Guide section 6: Claude app "Özel bağlayıcı" URL `https://ernation.chairman-atlas.workers.dev/mcp` (OAuth); Claude Code `claude mcp add --transport http ernation https://ernation.chairman-atlas.workers.dev/mcp --header "Authorization: Bearer <ErNation anahtarı>"` (the person makes their own token in Ayarlar › Bağlantılar; never paste it into chat); Codex and Cursor equivalents from ErNation's `docs/AI-KULLANIM.md`.
  - `check-ai-command.js` asserts:
    - no `notion-` tool name, no `mode: rows`, no `formulaResult`, and no "Notion" word outside the history note;
    - the tool-name check (P7-R40/F33) covers only backticked words matching `^[a-z]+(-[a-z]+)*$` that appear in `ERNATION_TOOLS` or start with `notion-`, and each must be in `ERNATION_TOOLS` (copied from ErNation `EXPECTED_TOOLS` at the end of Task 8, with the ErNation commit in a comment); it also checks the parameter names it lists, `properties_if_unchanged_since` among them;
    - the lock step names `properties_if_unchanged_since`;
    - the tools and parameters the text names equal those of `scripts/ernation-compat/skill-steps.json` (P7-R41/F34);
    - all 7 `collection://` ids of `src/notion.js` `DEFAULT_SOURCES` + Koordinasyon are present.

- [ ] **Step 1: Write `check-ai-command.js`** and run it. `node scripts/check-ai-command.js`. Expected: FAIL (the current text names Notion tools).
- [ ] **Step 2: Rewrite the command and the guide template; update `skill-steps.json` if a step changed; `npm run guide`.**
- [ ] **Step 3: Run.** `npm run check` and `ERNATION_DIR=../ernation-p7 npm run check:ernation` (check 6 replays `skill-steps.json`, which `check-ai-command.js` ties to the text). Expected: PASS. Install into a temporary home to see the rendered skill: `HOME=$(mktemp -d) npx electron . --install-ai-commands` then read `$HOME/.claude/skills/chairman-memory/SKILL.md`. Expected: marker, release line and the new text; the real `~/.claude/skills` is untouched. Then remove `../ernation-p7` if Task 9 created it (`git -C ../ernation worktree remove ../ernation-p7`).
- [ ] **Step 4: Commit on `ernation-skill`** (not merged; P7-R5). `git commit -m "docs: /chairman-memory and the AI setup guide on ErNation MCP"`

### Task 12: Go live (controller)

No new code. After the final whole-branch review of `plan-07-atlas`:

- [ ] **Step 1: Before merge.** Confirm the controller's `wrangler versions upload` results from Tasks 1 and 8 are recorded (rate-limit binding accepted, script size accepted; P7-R26/F19). A refusal must already have its P7-R7 ruling from the user. Re-check the migration numbers against `main` (P7-R16/F9). Record the D1 size (`wrangler d1 info DB`). `ernation-sql` (Task 8, P7-R110) is a new script with its own DO migration: `wrangler versions upload` cannot create it, so its first check is its first `wrangler deploy` (`npm run deploy:sql`, harmless before the main Worker binds it), which proves the account accepts its size and its `SqlRunner` class; record its size from that deploy.
- [ ] **Step 2: Merge.** Before merging, set the Workers Builds deploy command to `npx wrangler deploy --config worker/wrangler.sql.jsonc && npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc && npx wrangler deploy --config worker/wrangler.jsonc` (docs/KURULUM.md §5): the SQL runner is its own Worker, `ernation-sql`, and deploys **first** (P7-R110; the main Worker binds its `SqlRunner` by `script_name`, which is refused while `ernation-sql` does not exist). Open the ErNation PR into `main`; merge when CI (test, e2e, sweep, secrets; the test job dry-runs both scripts) is green. Workers Builds deploys `ernation-sql` (its own DO tag `v1`: `SqlRunner`), applies migrations 0026–0030 (else `wrangler d1 migrations apply DB --remote`) and deploys `ernation` (no new DO tag in the main script: it keeps `v1`, `v2`). Check `wrangler deployments list --config worker/wrangler.sql.jsonc` and both scripts' sizes against 3 MB.
- [ ] **Step 3: Live smoke test** with an owner token and a `read_content` token: `GET /v1/users/me`; `POST /v1/search` for data sources; a `/v1` query with Atlas's filter; property items; blocks children of a page with a toggle; a comment round trip (its `via` stored); a view create/delete; a 1 KB upload attached to a test page; a value edit visible in `/api/changes?rows=1`; 181 calls in a minute → 429; MCP `query` rows and SQL, `update-page` insert, comment tools. Then trash the test page.
- [ ] **Step 4: CPU.** `wrangler tail` `cpuTime` for `/v1` query, pages, blocks children, search, comments, `/v1/file_uploads/:id/send` and MCP `query` sql: every Worker invocation < 10 ms; record medians and maxima in spec §12. Record `SqlRunner` and Workspace DO CPU for SQL. `SqlRunner` runs in `ernation-sql`: record its CPU with `npx wrangler tail ernation-sql --format json --config worker/wrangler.sql.jsonc` alongside the main Worker's tail.
- [ ] **Step 5: Compat suite.** Run it against the merged `main` (`ERNATION_DIR=../ernation-p7-main npm run check:ernation` in chairman-atlas, worktree re-created detached at the new `main` and removed afterwards). Expected: all checks PASS, with goldens if the user has recorded them.
- [ ] **Step 6: USER STEP — Atlas `main` (P7-R5).** Show the user the `ernation-sync` diff and ask whether to merge it into Atlas `main` now with `SYNC_SOURCE: "notion"` (no behaviour change; merging releases a new app build to every teammate and redeploys the Web Atlas) or to keep it on the branch until Plan 8. Merge only on the user's word, and tell Kutay's side first (they push to Atlas `main` often). `ernation-skill` stays unmerged until Plan 8's cutover.
- [ ] **Step 7: Hand over to Plan 8** (record in the ledger; the plan8 amend agent writes it into `plan8-draft.md`; P7-R45/F38):
  - Plan 8's migrations start at **0031** (Plan 7 ends at 0030); Plan 7's door maps 423 `import_locked` → Notion `restricted_resource` with `ernation_code`.
  - Plan 8 renames the rules page to "📘 Çalışma Kuralları" at import (Task 11's text names it so).
  - Cutover steps, all USER STEPS except the watch: the user creates the Atlas account or picks the member account in the Chairman teamspace and mints a `read_content` token; the user runs `wrangler secret put NOTION_TOKEN` in chairman-atlas; the user approves the push that sets `SYNC_SOURCE: "ernation"` and `NOTION_API: "https://ernation.chairman-atlas.workers.dev/v1"` (Web Atlas redeploy only); the controller watches the refill (~20 runs) and one day of request counts (ErNation + Atlas together < 30 % of 100,000); the user approves merging and releasing `ernation-skill`; teammates connect the ErNation MCP and restart Atlas.
- [ ] **Step 8: After a day.** D1 rows read by `/api/changes?rows=1` (Atlas's idle polls should be ≤ 8,640 rows/day), `/v1` and `/mcp` requests per token, rate-limit hits. Read the account's request counts for the day (ErNation + Atlas) and record in spec §12 whether service-binding calls count toward the 100,000 requests a day; until known, the budget assumes they do (P7-R44/F37). Compare with spec §12.
- [ ] **Step 9: Update the spec and parity.**
  - §7 (capabilities, the `/api` capability table, rate limit as built).
  - §8 (the `/v1` surface and its documented deviations, the Atlas sync design with `rows=1`, MCP tool list) and the Atlas sentence becomes "Atlas'ın arayüzü değişmez; ortak `src/notion.js` bir uygulama sürümüyle gelir" (P7-R48/F41).
  - §12 (numbers, service-binding accounting).
  - §15 (the suite's checks and where it runs; "7 veritabanı" already written by Task 1).
  - §16 (Plan 7 as built).
  - Parity §2.20 rows → done in 7 (`duplicate-page` done in 4; groups and webhooks → Aşama 2 as they are).
