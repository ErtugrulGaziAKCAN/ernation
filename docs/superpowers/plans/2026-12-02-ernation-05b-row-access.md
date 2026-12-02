# ErNation Plan 5b — Row access through a person property Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-02-ernation-05b-row-access.md`. Execution method: **subagent-driven** (chosen). Tasks run **serially**: Tasks 2–7 all change the permission engine or its consumers, and a mistake in one is a leak in every later one.

**Goal:** A people property can grant the people listed in it a level on that row's page (Notion's "row access", parity §2.10 Kişi "satır erişimi verebilir"). The grant lives inside the ACL layer, so every reader sees it through the same rule. A hidden row still looks exactly like a missing one everywhere.

**Architecture:**
- **Stored grants, derived by D1 triggers.** A people property's config gains `row_access: 'view' | 'comment' | 'edit_content' | 'edit' | 'full' | null`. A new table `row_access(page_id, user_id, database_id, level)` holds the grants derived from the rows' people values. It is written **only by triggers** on `pages` (row insert, props/template/parent change, delete), `databases` (insert, schema change) and `users` (delete). Every row writer stays in step without being touched: `writeValues`, cell edits, relation mirrors, `moveRows`, `submitForm`, `importRows`, `createRows`, version restore, duplicates, schema ops, Plan 7 `/v1` writes and the Plan 8 import. No request re-reads people values.
- **One synthetic ACL id per granted row, `r:<row>`.** A row never changes its `acl_id`, so pages inside a row's body keep inheriting the database's ACL and are **not** granted (notes: "applies to the row page itself"). `myAclsSql(uid)` also yields `('r:<row>', rank)` for the caller's own grants. A page is seen when its `acl_id` **or** its `r:<id>` is in the caller's set: `pageSeenSql` / `pageRankInSql`. `rankOnPageSql` and `pageAccess` take `max(ACL rank, row grant)`. Nothing outside `acl/acl.ts` writes a second rule. `rankOnAclSql` is the old ACL-only rank, used only where a rank is applied to every page that shares an ACL.
- **The Workspace DO keys visibility by page, not by ACL.** `Visibility.rank(acl)` becomes private. Every row check is `vis.rankOf(row)`, which takes `max(ACL rank, the reader's grant on row.id, the vouched page rank)`. The reader's grants are read per read, limited to the databases that read touches (index `row_access_user`). Their cost scales with the reader's own grants, never with rows × people.
- **Search** gets an `r<hex>` token for each row page's `search_acl`, so Plan 6's FTS ACL clause matches granted rows with no new rule.

**Tech Stack:** Existing only: Hono, D1 (+ FTS5, triggers), Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, React 19, Playwright 1.65.1, `lucide-react`. No new dependencies.

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md` §7 (levels, Devralma, Uygulama: "Görünürlük sorgusu tek SQL'dir; görünmeyen sayfa her uçta 404 döner"), §12 (quotas, measured rows read), §15, §17.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §2.10 Kişi row ("satır erişimi verebilir", Plan 4 → P4-R6 → Plan 5 → **5b**), §5 ("Kişi alanına göre satır erişiminin plan şartı" is unverified).
- Design notes and the carried tests: `.superpowers/sdd/plan5b-notes.md` (Plan 5 F2, ruling P5-R9; the Plan 6 carry from P6-R7). The Plan 5 pre-flight and rulings are in `.superpowers/sdd/plan5-preflight.md` and `plan5-rulings.md`.

## Before Task 1 (controller, at dispatch)

- **Prerequisite:** Plans 6, 7 and 8 are merged into `main`. This plan names files they add: `worker/src/search/search.ts`, `inbox/inbox.ts`, `pages/backlinks.ts`, `export/*`, `comments/notify.ts`, `databases/templates.ts` (Plan 6); `worker/src/v1/*`, `v1/api-capability.ts`, `visibleIdsStmt` in `acl/acl.ts` (Plan 7). If one of them is not merged yet, its task step shrinks to the files that exist, and the plan that merges later gets that step instead (the Task 3 guard test catches any site left behind).
- **Migration number:** live goes up to 0021. Plan 6 uses 0022–0027, Plan 7 0028–0032, Plan 8 0033–0035, so this plan uses **0036** (`worker/migrations/0036_row_access.sql`). **It renumbers at dispatch** to the next free number if Plan 8 or Plan 9 takes more numbers (Plan 9's draft has none yet; its ruling puts it after Plan 8). Every mention of 0036 below moves with it.
- **Re-run the call-site inventory:** `grep -rnE "myAclsSql|visibleAclIds|rankOnPageSql|pageAccess\(|levelOn\(|requireLevel\(|hasFullSql|new Visibility|acl_id IN \(SELECT acl_id" worker/src`. Compare it with the table in Task 3. Every hit belongs to exactly one task's file list. Append any new file to that task before dispatching it.

## Global Constraints

- **One rule.** Visibility and level are decided only in `worker/src/acl/acl.ts` (`myAclsSql`, `pageSeenSql`, `pageRankInSql`, `rankOnPageSql`, `rankOnAclSql`, `rowGrantRankSql`, `hasFullSql`, `pageAccess`) and, inside the DO, by `Visibility.rankOf`. AGENTS.md: "never write a second visibility rule"; every write is guarded in SQL by the same rule the read used.
- **Hidden = missing everywhere:** UI, search, backlinks, relations, rollups, formulas, `/v1`, MCP, exports, the change log, the Inbox, errors and logs. An invisible page is `404 page_not_found`, never 403. A grant-only reader never learns the database exists. Its id, title and other rows are masked exactly as for a row shared on its own with a `c:` ACL (today's case).
- **Templates:** template content never appears through the API (P7-R57). Grants are never derived for `template = 1` pages, and `rowGrantRankSql` ignores them.
- **Scope of a grant:** only the row page itself. Its sub-pages, the database, its views and its other rows get nothing. A grant counts only on a live teamspace page or on a private page that has its own `c:` ACL. It never counts under an implicit `p:` ACL (D3) or for a disabled account.
- **Level:** the higher of the ACL level and the grant, never lower. Setting or changing `row_access` needs `full` on the database (403 `forbidden`). It goes through `createSchemaEdit` (`if_schema_version`, F17). No new error codes.
- **Routes:** 5b adds **no** `/api` or `/v1` route; it extends existing answers. If an implementer finds a new route unavoidable, it gets its own row in `worker/src/v1/api-capability.ts` `ROWS`, and `worker/test/api-capability.test.ts` ("every mounted /api route has its own row") must pass.
- **D1 budget (spec §12):**
  - The idle `/api/changes` poll stays at **5** rows read.
  - `/api/tree` does not change: it calls `myAclsSql(uid, 'none')`, because rows are not in the tree.
  - `pageAccess` costs at most 1 more row.
  - `myAclsSql` with grants costs at most 3 rows per grant of the caller (the index entry, the row page, its teamspace).
  - A DO read costs at most 1 row per grant of the reader in the databases it touches.
  - A row write that does not change a granted people value writes **0** `row_access` rows. One that does writes only the grants that changed (upsert with `WHERE level IS NOT excluded.level`, delete only the users no longer listed).
  - Nothing re-reads every row's people values per request.
- **D1 limits:** 100 bound parameters per statement (pass JSON through `json_each`). Worker: 10 ms CPU, so the Worker never parses row lists.
- Each task ends with `npm run typecheck && npm test` green. Task 8 also runs `npm run build -w web && npx playwright test --project database` and `SWEEP_MATRIX=reduced npm run sweep`.
- **Copy:** every UI string exists in `tr` and `en`. **N** marks Notion's English wording (unverified, parity §5) and **O** marks ours. Every Turkish string is ours.
- **Docs:** each task edits the spec or AGENTS.md section it changes in its own commit (Task 2: spec §7 and AGENTS.md privacy rules; Task 5: spec §4 people config; Task 9: §12 numbers and the parity row).
- **Commits:** frequent, one per green step group. The controller merges; workers never push.

## Design decisions (each is in the task that owns it)

| # | Decision | Why |
|---|---|---|
| D1 | `r:<row>` is a **synthetic ACL id produced only by `myAclsSql`** (from `row_access`). It is never stored in `pages.acl_id` or `acl_grants`. | A row that moved to its own ACL would drag its sub-pages along and drift from the database's sharing. Pages that inherit the database ACL keep working unchanged. |
| D2 | Grants are written **only by triggers**, never by request code. | The notes list nine row writers, and Plans 7 and 8 add more. A trigger cannot be forgotten. In the same batch, grants are in place before any later statement (Plan 6 `assigned` notices: "grant statements before notification statements" holds by construction). |
| D3 | A grant under an implicit `p:` ACL (an unshared private database) counts for **nobody**. It starts to count once the owner shares the database (`c:`). | Spec §7: a private page is seen only by its owner unless shared. **Open question Q1.** |
| D4 | Editing a granted people value needs only what any value edit needs (`edit_content` on the row, listable people, P4-R65/66). Changing the `row_access` config needs `full`. | Notion parity: assigning someone shares the row. **Open question Q2.** |
| D5 | Deleting or retyping a people property that has `row_access` needs `edit` (the schema rule) and removes its grants in the same write. Only *setting or changing* `row_access` needs `full`. | Revoking is not sharing. **Open question Q3.** |
| D6 | A copy (database or page duplicate) keeps `row_access` only when the duplicator has `full` on the copy; otherwise the copy's config is `null`. A version restore keeps the current `row_access` values when the restorer lacks `full` on the database. The Plan 8 import writes `null`. | Otherwise someone with `edit` could share by duplicating or restoring. **Open question Q4.** |
| D7 | Grant-only readers get the granted row's change rows from `/api/changes` (the `rows=1` reader included) through `pageSeenSql`. Other rows of the database stay invisible to them. | One rule; Atlas (`?rows=1`) then stays complete. |
| D8 | A guest may list the people who hold a grant on a row the guest can see (the people named on that row), on top of today's u:-grant set (R19). | Otherwise a guest's own task would show its co-assignees as hidden people. |
| D9 | `search_acl` of a row page carries a second token `r<hex of id>`. Migration 0036 recreates the column and rebuilds `pages_fts`, as 0026 did. | FTS's ACL clause already turns `r:<id>` into `r<hex>`. **Open question Q5** (rebuild cost on production). |

## Review Focus

1. **A row's total rank written under its ACL key.** The DO's `vouched` (`rows.ts:944`, `{ acl: row.acl_id, rank: access.r }`) and `knownRanks` (`rows.ts` `out.set(p.acl_id, p.r)`) store a per-page rank under an ACL id. Once `r` includes a grant, every sibling row that shares that ACL would rise with it. Expected: siblings keep their ACL rank. Tests: Task 4 `a grant never raises the sibling rows in a write's answer`, Task 4 `knownRanks keeps ACL and page ranks apart`.
2. **Revocation in the same write.** Removing the person, turning `row_access` off, deleting or retyping the property, or deleting the person's account must make a grant-only guest get 404 at once: row page, room recheck, `GOREV-12` address, files, history, search, Inbox, MCP `fetch`, `/v1`. Tests: Task 1 triggers; Task 3 `revocation is immediate on every route`; Task 6 `removed from the property, the row leaves search and Inbox`.
3. **A grant-only reader learns nothing about the database.** The breadcrumb parent is masked, `database.title` is null, `/api/databases/:id` and its query return 404, a linked view shows "Erişiminiz olmayan bir veritabanı", relations from another database show only the granted row, rollups count only it, and backlinks from the database's other rows are absent. Tests: Task 3 `grant-only guest sees the row and nothing around it`, Task 4 `relations and rollups count only the granted row`.
4. **Inert grants.** Template rows, an unshared private database (`p:`), an archived teamspace, a disabled account and a trashed row (seen only as the trash rules allow) grant nothing. Tests: Task 2 `rowGrantRankSql is 0 where a grant does not apply`; Task 7 `a template row listing a guest stays 404 on /api, /v1 and MCP`.
5. **A reader with many grants.** 300 grants must not touch the idle poll (5), the tree (unchanged), or any request outside the grant's own reads. Tests: Task 9 quota rows.

---

### Task 1: `row_access` storage and the trigger-derived grants (migration 0036, people config)

**Files:**
- Create: `worker/migrations/0036_row_access.sql`
- Modify: `shared/src/database/types.ts` (`PeopleConfig`), `shared/src/database/schema.ts` (`case 'people'` config normalization, ~line 223)
- Test: `worker/test/row-access-store.test.ts` (new), `shared/test/schema.test.ts` (the people config cases)

**Interfaces:**
- Produces:
  - `type GrantLevel = Exclude<Level, 'none'>` (exported from `shared/src/permissions.ts`)
  - `PeopleConfig = { limit: 1 | null; row_access: GrantLevel | null }`, normalized with the default `null`. A stored schema without the key reads as `null`.
  - The D1 table `row_access(page_id, user_id, database_id, level)` and the column `databases.row_access_spec` (JSON `[[propId, level], …]` or NULL), both maintained only by triggers.

- [ ] **Step 1: Write the failing shared test.** `people config keeps row_access and defaults it to null`:
  - `{ limit: null }` normalizes to `{ limit: null, row_access: null }`.
  - `{ row_access: 'edit' }` keeps `'edit'`.
  - `{ row_access: 'none' }` and `{ row_access: 'owner' }` are refused with `invalid_property_config` (the existing code for a bad config; check `schema.ts`).
- [ ] **Step 2:** Run `npm test -w shared -- schema`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Add `GrantLevel`, extend `PeopleConfig`, and normalize `row_access` with `pick(c.row_access, null, (v) => v === null || isGrantLevel(v))`.
- [ ] **Step 4: Write the failing worker tests** in `row-access-store.test.ts`. Set up a database with people properties `Sorumlu` and `İzleyen`. Write the schema and props through the real routes (`ops`, `rows` from `db-helpers.ts`) and read `row_access` straight from D1.
  - `row_access` writes with the schema: set `Sorumlu.row_access = 'edit'` on a database with two rows (A lists u1, B lists u2). Expect rows `(A,u1,db,'edit')` and `(B,u2,db,'edit')`.
  - `the higher level wins across properties`: İzleyen `view` also lists u1 on A. A's u1 row stays `edit`. Turn Sorumlu off and it becomes `view`.
  - `removing a person removes only that grant`:
    - Remove u1 from A: A's u1 grant is gone, B's grant is unchanged.
    - Count with `countingDb`: an edit of A's `Durum` (not people) writes 0 `row_access` rows.
    - Adding u3 to A writes the new grant and leaves the existing ones untouched (rows written for row_access ≤ 2: the row plus its index entry).
  - `turning row_access off, deleting or retyping the property removes every grant`: one test per op (`update` config `row_access: null`, `delete`, `change_type` to `rich_text`).
  - `new rows, copies, forms and imports get grants`:
    - Use `createRows`, `POST …/forms/:viewId/responses`, `POST …/rows/import`, and a database duplicate made by an owner with `full`.
    - Each new row's grants equal what the test computes from its values: for each listed person, the highest `row_access` among the people properties that list them.
  - `a template row grants nothing`: insert a row with `template = 1` (Plan 6 column) that lists u1. Expect no grant. Turning it into a normal row creates the grant.
  - `deleting a row or an account deletes its grants`: purge the row (`purgeTrash` path), then delete a pending user's row (`users/signups.ts` reject). No grant for either remains.
  - `a restore rewrites grants from the restored values`: `versions.ts` restore to a version where A lists u2. Grants follow.
- [ ] **Step 5:** Run `npm test -w worker -- row-access-store`. Expected: FAIL (`no such table: row_access`).
- [ ] **Step 6: Write `0036_row_access.sql`:**
  ```sql
  CREATE TABLE row_access (
    page_id TEXT NOT NULL, user_id TEXT NOT NULL, database_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('view','comment','edit_content','edit','full')),
    PRIMARY KEY (page_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX row_access_user ON row_access (user_id, database_id, page_id, level);
  ALTER TABLE databases ADD COLUMN row_access_spec TEXT; -- NULL: no people property grants
  ```

  The derived grants of a set of rows (one SQL shape reused by every trigger, with the row filter substituted):
  ```sql
  SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
         <levelOfRank(MAX(rank(s.value ->> 1)))> AS level
  FROM pages r JOIN databases d ON d.page_id = r.parent_id
    JOIN json_each(d.row_access_spec) s
    JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
    JOIN users gu ON gu.id = u.value
  WHERE <row filter> AND r.kind = 'row' AND r.template = 0 AND u.type = 'text'
  GROUP BY r.id, u.value
  ```
  The spec of a schema is `NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access')) FROM json_each(<schema>, '$.properties') s WHERE s.value ->> '$.type' = 'people' AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]')`.

  Triggers. Each "sync" is: `DELETE … WHERE page_id IN <rows> AND (page_id, user_id) NOT IN (derived)`, then `INSERT … SELECT … FROM (derived) WHERE true ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id WHERE row_access.level IS NOT excluded.level`.
  - `row_access_ai AFTER INSERT ON pages WHEN new.kind = 'row'`: sync the row `new.id`.
  - `row_access_au AFTER UPDATE OF props, template, parent_id ON pages`. Its WHEN is `new.kind = 'row'` and one of:
    - the template or parent changed;
    - a spec property's value differs, i.e. `EXISTS (SELECT 1 FROM databases d, json_each(d.row_access_spec) s WHERE d.page_id = new.parent_id AND (old.props -> ('$."' || (s.value ->> 0) || '"')) IS NOT (new.props -> …))`.

    It syncs `new.id`.
  - `row_access_ad AFTER DELETE ON pages WHEN old.kind = 'row'`: `DELETE FROM row_access WHERE page_id = old.id`.
  - `row_access_spec_ai AFTER INSERT ON databases`: set `row_access_spec` from `new.schema`, then sync every row with `parent_id = new.page_id AND kind = 'row'`. This covers copies that insert rows before their `databases` row.
  - `row_access_spec_au AFTER UPDATE OF schema ON databases WHEN <spec(new.schema)> IS NOT old.row_access_spec`: set the column, then sync every row of the database.
  - `row_access_users_ad AFTER DELETE ON users`: `DELETE FROM row_access WHERE user_id = old.id`.
  - Header comment: recursive triggers are off, and these update other tables or columns than the ones they watch (as `databases_schema_version` does, 0018).
  - Backfill: `UPDATE databases SET row_access_spec = NULL`. No config has `row_access` before 0036, so `row_access` starts empty.
- [ ] **Step 7:** Run `npm test -w worker -- row-access-store` and `npm test -w shared`. Expected: PASS. Also run the whole worker suite: no existing quota test may move (the triggers do nothing while no spec is set).
- [ ] **Step 8: Commit** `feat(row-access): row_access table derived by triggers from people values (0036)`.

---

### Task 2: The permission engine learns row grants (`acl/acl.ts`)

**Files:**
- Modify:
  - `worker/src/acl/acl.ts`
  - the three tuple-rank sites `worker/src/databases/moves.ts:58-64`, `worker/src/pages/previews.ts:55-63`, `worker/src/pages/write.ts:879` (Step 4)
  - `docs/superpowers/specs/2026-11-29-ernation-design.md` §7 (new bullet after "Uygulama")
  - `AGENTS.md` "Privacy rules" (the row access source and the helper list)
- Test: `worker/test/row-access-acl.test.ts` (new), `worker/test/row-moves.test.ts`, `worker/test/previews.test.ts`

**Interfaces:**
- Consumes: `row_access` (Task 1).
- Produces (all in `worker/src/acl/acl.ts`):
  - `type RowGrantScope = 'all' | 'none' | { databases: string }`. `databases` is an SQL expression of a JSON array of database ids.
  - `myAclsSql(uid: string, rows: RowGrantScope = 'all'): string`. Same columns `(acl_id, r)`, plus `('r:' || page_id, rank)` for each applicable grant of `uid` (scoped by `database_id IN json_each(…)` when given).
  - `rowGrantAppliesSql(p: string): string`. True when `${p}.kind = 'row' AND ${p}.template = 0 AND substr(${p}.acl_id, 1, 2) <> 'p:'` and, for a teamspace page, its teamspace exists and is not archived.
  - `rowGrantRankSql(p: string, uid: string): string`. The rank of `uid`'s grant on page alias `p`, 0 when none or when it does not apply.
  - `rankOnAclSql(p: string, uid: string): string`. Today's `rankOnPageSql` body, unchanged: the ACL-only rank.
  - `rankOnPageSql(p: string, uid: string): string`. 0 for a disabled user, else `MAX(rankOnAclSql, rowGrantRankSql)`.
  - `pageSeenSql(p: string, set: string): string`. `(+${p}.acl_id IN (SELECT acl_id FROM ${set}) OR (${p}.kind = 'row' AND 'r:' || ${p}.id IN (SELECT acl_id FROM ${set})))`, where `set` is a CTE with `(acl_id, r)`.
  - `pageRankInSql(p: string, set: string): string`. The MAX of `set`'s `r` for `p.acl_id` and for `'r:' || p.id` (row pages only), 0 when neither.
  - `hasFullSql`, in its live branch, additionally passes on `EXISTS (SELECT 1 FROM row_access fr WHERE fr.page_id = fp.id AND fr.user_id = uid AND fr.level = 'full') AND ${rowGrantAppliesSql('fp')}`.
  - `PageAccess` gains `rowGrant: Level | null`, the applicable grant on that page. `pageAccess` adds one statement to its batch: `SELECT level FROM row_access WHERE page_id = ?1 AND user_id = ?2`. Its level becomes `max(level, rowGrant)` under the same applicability rule as `rowGrantAppliesSql`, applied in TypeScript.
  - `visibleAclIds(db, user)` keeps its signature and returns `r:` ids too (callers treat them as opaque).

- [ ] **Step 1: Write the failing tests** (`row-access-acl.test.ts`). The setup is a teamspace database D with Sorumlu `row_access`.
  - **The level is the higher of ACL and grant** (Sorumlu `row_access = 'edit'`):
    - Member M has `view` on D. Row A lists M; row B does not.
    - `pageAccess` for M: `edit` on A, `view` on B, `rowGrant` `'edit'` on A and `null` on B.
    - `rankOnPageSql` gives the same numbers (4 and 1).
    - A grant of `view` on A for an owner with `full` on D leaves `full`.
  - **`grant-only guest sees the row and nothing around it`.** Guest G has no ACL access; A lists G with Sorumlu `row_access = 'view'`.
    - `GET /api/pages/A` returns 200 at level `view`, with the parent masked as for a `c:`-shared row.
    - `GET /api/pages/D` returns 404.
    - `GET /api/databases/D` returns 404.
    - `GET /api/pages/B` returns 404.
    - `GET /api/tree` lists nothing new.
  - **Sub-pages are not granted:** a page created inside A's body is 404 for G.
  - **`rowGrantRankSql is 0 where a grant does not apply`**, one case each:
    - a template row;
    - D in an unshared private section (`p:`), both to G and to a member listed in the row;
    - D's teamspace archived;
    - G disabled.

    After the private database is shared with a `u:` grant for someone else (`c:`), G's grant counts.
  - `hasFullSql` with `full` given only by a row grant is true for that row and false for its database.
  - `myAclsSql` with `'none'` returns exactly what it returned before 0036 (compare with a snapshot of the pre-change SQL's result on the same fixture). With `{ databases }` it returns only that database's `r:` entries.
  - **`pageSeenSql` and `pageRankInSql` agree with `rankOnPageSql > 0`** for every page of the fixture: rows with and without grants, a `c:` row, a sub-page, the database. Check this in one parameterized test.
- [ ] **Step 2:** Run `npm test -w worker -- row-access-acl`. Expected: FAIL.
- [ ] **Step 3: Implement the helpers above.** Write the `r:` arm of `myAclsSql` as a `UNION ALL` over `row_access ra JOIN pages rp ON rp.id = ra.page_id WHERE ra.user_id = ${uid} [AND ra.database_id IN (SELECT value FROM json_each(${scope}))] AND ${rowGrantAppliesSql('rp')}`, so that it reads `row_access_user` by the user prefix. Extend the doc comments' read-cost notes (R23): "plus ≤ 3 rows per grant".
- [ ] **Step 4: Fix the tuple sites.** Run `npm test -w worker`. The only failures should be the three sites that call `rankOnPageSql` on a `SELECT DISTINCT acl_id, space_kind, space_id` tuple, which now fail with "no such column t.id / t.kind". This is how the new rule finds them; a tuple has no page to rank.
  - `moves.ts:58-64` (`mt`) and `pages/previews.ts:55-63` (`acc`): rank the tuple with `rankOnAclSql`, and take each page's rank as `MAX(tuple r, rowGrantRankSql('p', '?2'))` where the refusals or the `WHERE` term read it.
  - `pages/write.ts:879` (purge `blocked`): `rankOnAclSql` alone. Purge needs ACL-level `full`; a row's `full` grant never purges a subtree.
  - Add tests: `row moves use the row grant` (M moves A between Durum groups: allowed; M moves B: 403 `forbidden`) in `row-moves.test.ts`, and `previews show a granted row only` (`POST /api/pages/previews { ids: [A, B] }` for G returns A) in `previews.test.ts`.

  Then run `npm test -w worker`. Expected: PASS.
- [ ] **Step 5:** Update spec §7. Add a bullet after "Uygulama":
  - **Kişi alanıyla satır erişimi (Plan 5b):** `row_access` level, `row_access` table maintained by triggers, synthetic `r:<satır>`, "the higher of ACL and grant", only the row page, `p:` inert (D3), `full` for config (D4/D5), copies and restores (D6).

  In AGENTS.md "Privacy rules", list the new helpers and add: "a database row's level also comes from `row_access` (`r:<row>` in `myAclsSql`); test any page-set query with `pageSeenSql`, never `acl_id IN my_acl`".
- [ ] **Step 6: Commit** `feat(acl): row grants in myAclsSql, rankOnPageSql and pageAccess (r:<row>)`.

---

### Task 3: Every Worker SQL consumer uses the one rule, with a guard test

**Files** (lines are from `main` at `80eb7ad`; re-check at dispatch):

| File | Site | Change |
|---|---|---|
| `moves.ts:58-64`, `pages/previews.ts:55-63`, `pages/write.ts:879` | rank per distinct (ACL, space) tuple | done in Task 2 Step 4 (listed here for the inventory) |
| `worker/src/changes.ts` `changesBody` | `c.acl_id IN mine`, page_id blanking | `c.acl_id IN mine OR 'r:' \|\| c.page_id IN (SELECT acl_id FROM my_acl)`; blank with `pageSeenSql('p','my_acl')` (D7). The idle path stays two meta rows |
| `worker/src/pages/tree.ts:118` | `myAclsSql('?1')` | `myAclsSql('?1', 'none')`; `parentPageSeen` keeps `pp.kind <> 'row'` (allowlisted) |
| `worker/src/users/routes.ts:33-41` `listableUserSql` | guest's listable set | also `'u:' \|\| u.id` of `row_access` holders of rows the guest sees through an `r:` entry (D8) |
| `worker/src/users/routes.ts:67` `/manage` | guest's pages | add granted rows the caller sees (level from `row_access`) |
| `worker/src/users/invites.ts:30` | `p.acl_id IN mine` | `pageSeenSql('p','mine')` |
| `worker/src/mcp/tools.ts:231,253` | `my_acl` lists | `pageSeenSql` / `pageRankInSql` (Plan 6 replaced :231 with `searchPages`, so it is Task 6's) |
| `worker/src/pages/duplicate.ts:179,519,538,692` | `JOIN (myAclsSql) v ON v.acl_id = …` | `pageSeenSql` / `pageRankInSql` over a materialized `vis` |
| `worker/src/databases/duplicate.ts:364`, `versions.ts:254` | `LEFT JOIN (myAclsSql) v` | `pageRankInSql('p','v')` with `myAclsSql('?2', { databases: 'json_array(?1)' })` |
| `worker/src/databases/schema-ops.ts:330` | row ACL ranks for conversions | `myAclsSql('?1', { databases: 'json_array(?2)' })`, keeping the `r:` entries (fed to the DO in Task 4) |
| `worker/src/databases/rows.ts:842` refs | `rankOnPageSql AS r` | add `rankOnAclSql('p','?1') AS ar` (consumed in Task 4) |
| every other `rankOnPageSql` / `pageAccess` / `hasFullSql` caller (address, files, history, rooms, share, content, layout, placement, views, linked, routes, write) | per-page rule | no change: they inherit the grant. Each is covered by the route test below |

- Create: `shared/test/visibility-sites.test.ts`
- Test: `worker/test/row-access-routes.test.ts` (new), plus the existing `changes.test.ts`, `users.test.ts`, `row-moves.test.ts`, `previews.test.ts`, `purge.test.ts`

**Interfaces:**
- Consumes: Task 2 helpers.
- Produces: no new names.

- [ ] **Step 1: Write the guard test** `visibility-sites.test.ts`. It globs `../../worker/src/**/*.ts` (`import.meta.glob` with `?raw`, as `web/test/i18n.test.ts` does) and fails on any of these outside `worker/src/acl/acl.ts`:
  - `acl_id IN (SELECT acl_id FROM`;
  - `JOIN (${myAclsSql(`;
  - `ON v.acl_id = `.

  The allowlist is a literal `{ file, pattern, count }` array, each entry with a one-line reason. The only entry is `pages/tree.ts` `pp.acl_id IN (SELECT acl_id FROM my_acl)`, a non-row parent. Expected: FAIL on the sites in the table.
- [ ] **Step 2: Write the failing route tests** (`row-access-routes.test.ts`). The fixture is Task 2's (M with `view` on D and `edit` on A through Sorumlu; G grant-only on A at `edit`).
  - **G reaches A through every route that resolves a page:**
    - `GET /api/pages/A/properties`;
    - the room upgrade on A (`rooms/routes.ts`) with `write: true`;
    - `GOREV-<n>` of A through the address route;
    - a file uploaded to A (`/api/files/…`);
    - A's history list;
    - `PATCH /api/pages/A` title.

    For B, the same calls are 404 with `NOT_FOUND`, and the body names neither B nor D.
  - **`revocation is immediate on every route`:**
    - Remove G from A's Sorumlu with one `rows` call; every call above is 404 on the next request.
    - A room connection open on A is closed or downgraded by the next `checkRoomAccessMany`.
  - **`the change log`:**
    - G's `/api/changes?since=0&rows=1` (or the plain poll on a main without Plan 7) holds A's change rows with `page_id` A, and no row of B (missing, not blanked).
    - An idle poll still reads 5 rows (`countingDb`).
  - **`a guest lists the people on a row they hold`:** G's `GET /api/users` includes M when M is on A's Sorumlu, and does not include a person who appears only on B.
- [ ] **Step 3:** Rewrite each site in the table with the helper named there.
- [ ] **Step 4:** Run `npm test` (root). Expected: PASS, including `visibility-sites`.
- [ ] **Step 5: Commit** `feat(acl): every page-set query and tuple rank sees row grants; guard against raw ACL membership`.

---

### Task 4: The Workspace DO's `Visibility` keys by page

**Files:**
- Modify:
  - `worker/src/databases/query.ts`: `Visibility` (~line 100–222), every `vis.rank(…acl_id)` (lines 397, 414, 438, 479, 610, 1032, 1095, 1267, 1275, 1287, 1292), `aclsOf` callers, `vouch` callers (431, 456, 582, 1001)
  - `worker/src/databases/rows.ts`: `aclRanksStatement`, `ranksOf`, `knownRanks`, `rowRanks`, the `vouched` objects at 817 and 944, the types at 76–176
  - `worker/src/databases/duplicate.ts:121,311`
  - `worker/src/databases/workspace-do.ts:218-219`
  - Plan 7's `Visibility` constructor `(store, by: Caller)`, kept
- Test: `worker/test/row-access-do.test.ts` (new); `query.test.ts`, `rows.test.ts` and `query-people-cost.test.ts` stay green unchanged

**Interfaces:**
- Consumes: `myAclsSql(uid, { databases })` (Task 2), the refs' `ar` column (Task 3).
- Produces:
  - `type Scope = { acls: string[]; dbs: string[] }`
  - `scopeOf(store: DbCacheStore, schema: Schema, rows: Iterable<CachedRow>): Scope`, which replaces `aclsOf`. `dbs` lists the cached databases holding the rows the answer shows or reads.
  - `aclRanksStatement(d1: D1Database, by: Caller, acls: string[], dbs: string[] = []): D1PreparedStatement`. It returns the asked ACLs' ranks plus every `r:` entry of `by` in `dbs`.
  - `ranksOf(asked: Scope, result): { acls: Map<string, number>; grants: Map<string, number> }`. `grants` is keyed by row id. An asked database with no row gives an empty map, but the database counts as known.
  - `type Vouch = { kind: 'acl'; acl: string; rank: number } | { kind: 'page'; id: string; acl: string; rank: number }`. `'acl'` only for a rank computed without row grants (a database page's access, or `ar`). `'page'` for a subject row's `rankOnPageSql`.
  - `type Known = { acls: ReadonlyMap<string, number>; pages: ReadonlyMap<string, number> }`. It replaces `known: ReadonlyMap<string, number>` in `present`, `presentAgent` and `AgentPresenter`.
  - `knownRanks(ranks, refs): Known` puts `ar` under the ACL and `r` under the page id.
  - `class Visibility`:
    - `vouch(v: Vouch)`;
    - `know(k: Known)`;
    - `rankOf(page: { id: string; acl_id: string }): number`;
    - `missing(scope: Scope): Scope`;
    - `statement(d1, by, scope: Scope)`;
    - `take(asked: Scope, result)`;
    - `load(d1, by, scope: Scope, people?)`.

    `rank(acl)` becomes `private`, so the compiler lists every site.
  - `rowRanks(…)` returns `(row: { id: string; acl_id: string }) => number`.

- [ ] **Step 1: Write the failing tests** (`row-access-do.test.ts`):
  - **`a view-level member sees edit only on their own rows`:** M's `POST /api/databases/D/query` returns `level: 'edit'` on A and `'view'` on every other row.
  - **`a grant never raises the sibling rows in a write's answer`** (Review Focus 1):
    - M writes A's Durum. In the answer, A is `edit` and B, a relation target on A, is `view`.
    - G (grant-only) writes A's `Not`. The answer's relation to B is `{ hidden: 1 }`, and a rollup over it is `restricted`.
    - The same holds for an agent's row write through MCP (the tool `mcp/tools.ts` maps to `writeValues` with `agent`, answered by `presentAgentRows`).
  - **`knownRanks keeps ACL and page ranks apart`:** a write that references A and B (relation to both) as M. The answer's ranks for B equal M's ACL rank.
  - **`relations and rollups count only the granted row`:** database E (G has `view` on E) relates to D's rows A and B. G's query of E shows A as a visible relation, B as `{hidden: 1}`, and a count rollup that counts 1.
  - **`a grant-only guest reads the row through the DO`:** G's `GET /api/pages/A/properties` returns A's values, `database.title: null`, a schema with hidden targets masked, and `level: 'edit'`.
  - **`the DO reads only the reader's grants`:** with `countingDb`, a cold M query of D with 3,000 rows and 2 grants for M reads ≤ the pre-5b count + 3 rows.
- [ ] **Step 2:** Run `npm test -w worker -- row-access-do`. Expected: FAIL.
- [ ] **Step 3: Implement `Visibility`.**
  - `rankOf(p)` is `Math.max(this.ranks.get(p.acl_id) ?? 0, this.grants.get(p.id) ?? 0, this.pages.get(p.id) ?? 0)`.
  - `visible` and `hidden` use it.
  - A database whose grants are not loaded counts as "no grant", which is fail-closed: the tests catch under-showing.
  - Convert every site. Database-level checks pass `{ id: db.id, acl_id: db.page.acl_id }`.
  - `rows.ts:944` becomes `{ kind: 'page', id: row.id, acl: row.acl_id, rank: access.r }`.
  - `817` and `query.ts:1001` stay `kind: 'acl'`, since the subject is the database page and it carries no grants. Assert `access.kind !== 'row'` before vouching an ACL.
- [ ] **Step 4:** Run `npm test -w worker`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(workspace-do): visibility by page with the reader's row grants; vouches split by kind`.

---

### Task 5: Setting `row_access` (schema ops, create, copies, restore, MCP)

**Files:**
- Modify:
  - `worker/src/databases/schema-ops.ts`: `add`, `update`, `change_type` on people
  - `worker/src/databases/routes.ts` `createDatabase`
  - `worker/src/databases/duplicate.ts` and `worker/src/pages/duplicate.ts`: copy config (D6)
  - `worker/src/databases/versions.ts`: restore (D6)
  - `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`
  - spec §4 (people config)
- Test: `worker/test/row-access-config.test.ts` (new), `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: `PeopleConfig.row_access` (Task 1); `rankOf`, `rankOnPageSql` (Task 2).
- Produces:
  - `rowAccessChanged(before: Schema, after: Schema): boolean` (in `shared/src/database/schema.ts`): any people property whose `row_access` differs, or a people property with `row_access` set that is new in `after`.
  - `keepRowAccess(before: Schema, after: Schema): Schema`: `after` with every surviving people property's `row_access` taken from `before`, and `null` for a property that is new in `after`.

- [ ] **Step 1: Write the failing tests:**
  - **`setting row_access needs full`:**
    - An `edit` member's `update { config: { row_access: 'edit' } }` returns 403 `forbidden` and writes nothing (`schema_version` unchanged).
    - The `full` owner's succeeds.
    - `add` and `change_type` to people with `row_access` behave the same.
    - An `edit` member may change `limit` on a property with `row_access` set; the merge keeps `row_access` (line 846 rule).
  - **`deleting or retyping needs only edit`** (D5): an `edit` member deletes Sorumlu and every grant is gone.
  - **`create with row_access needs full on the new database`:** `POST /api/databases` with an initial people `row_access` under a parent where the creator has `edit` returns 403. Under `full`, 201.
  - **`copies keep row_access only with full`** (D6):
    - An owner's database duplicate keeps `row_access` and the copy's rows have grants.
    - A duplicate by an `edit` member into a page where they hold `edit` has `row_access: null` and no grants.
    - The page duplicate of a page holding an inline database follows the same rule.
  - **`restore keeps row_access without full`:**
    - An `edit` member restores a version whose Sorumlu had `row_access: null`: the current `'edit'` stays.
    - The owner's restore applies it.
  - **MCP:** `update-database` with `row_access` follows the same refusals (`mcp.test.ts`: permissions, hidden pages, rows read).
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - Schema ops: when `rowAccessChanged(old, next)` (ignoring properties that are deleted or retyped away from people), require rank 5 on the database in the op's existing access read, and guard the write in SQL with `rankOnPageSql('g','?2') >= 5`.
  - Create checks the parent's rank.
  - Duplicates and restore apply `keepRowAccess` before the schema is written, unless the caller has rank 5 on the target (for a copy, its parent's rank).
  - Document `row_access` in the three MCP/agent docs: the people config field, the levels, `full` needed.
- [ ] **Step 4:** Run `npm test`. Expected: PASS. Run `claude plugin validate integrations/claude-plugin`.
- [ ] **Step 5: Commit** `feat(databases): row_access config on people properties (full to set; copies and restores keep the sharing rule)`.

---

### Task 6: Plan 6 readers — search, Inbox, backlinks, export, comments

**Files:**
- Modify:
  - `worker/migrations/0036_row_access.sql` (append the `search_acl` re-creation)
  - `worker/src/search/search.ts`: `visibleSql` (~163) and the `in` walk's `own` CTE (~259)
  - `worker/src/inbox/inbox.ts`: `VISIBLE` (~33), `can_reply`
  - `worker/src/pages/backlinks.ts`: `VISIBLE_LINKS` (~17)
  - `worker/src/export/export.ts` (`planSql`, `rowsPlanSql`, `PAGES_SQL`, `VISIBLE_SQL`, `walkSql`), `export/csv-rows.ts` `rowFlagsSql`
- Test: `worker/test/row-access-collab.test.ts` (new)

**Interfaces:**
- Consumes: `pageSeenSql`, `pageRankInSql`, `myAclsSql` (Task 2).
- Produces: `search_acl` of a row page is `<acl token> r<hex id>` (NULL while trashed or template, as 0026).

- [ ] **Step 1: Write the failing tests.** These are the carried Plan 6 tests (P6-R7, notes "Carry from Plan 6 pre-flight") plus Review Focus 2/3:
  - **`a person-property grant lets that person read the row`:**
    - G's `GET /api/search?q=<A's title word>` finds A, and MCP `search` finds A.
    - A search scoped `in` D is 404.
    - A search for B's title returns nothing (not a masked hit), and the result count does not include B.
  - **`removed from the property, the row leaves search and Inbox`:**
    - M mentions G in a comment on A, and G's Inbox shows it.
    - Remove G from Sorumlu: G's Inbox list and unread count drop the item, and `markRead` on it is a no-op.
    - Search no longer finds A.
  - **`comments and notifications respect it`:**
    - G may comment on A only at `comment` or above. With `view` it gets 403.
    - Comment recipients (`recipientsSql`) include G while granted and exclude G after removal.
    - An `assigned` notice for G is written in the same write that grants (Plan 6 `rows.ts` ~1375).
    - No notification ever carries B's title to G.
  - **`backlinks and export`:**
    - A page P (visible to G) links to A and to B. G's backlinks of A list P.
    - A link from B to A is absent for G.
    - G's export of A (needs `full`: a `full` grant passes, `edit` is 403) contains A only; sub-pages under A are not included.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - Append to 0036, following 0026 exactly (drop the three FTS triggers, drop and re-add `search_acl`, recreate the triggers, `INSERT INTO pages_fts (pages_fts) VALUES ('rebuild')`), with the column expression `CASE WHEN trashed_at IS NULL AND template = 0 AND under_template = 0 THEN replace(replace(acl_id, ':', ''), '-', '') || CASE WHEN kind = 'row' THEN ' r' || replace(id, '-', '') ELSE '' END END`.
  - `ACL_CLAUSE` needs no change.
  - `visibleSql` uses `pageSeenSql('a','my_acl')`.
  - `own` also takes `my_acl` entries `LIKE 'r:%'`. The walk itself must not descend from a row by ACL (children of a granted row are not granted).
  - `VISIBLE`, `VISIBLE_LINKS` and the export sets use `pageSeenSql`. Export's guest `r >= 5` uses `pageRankInSql`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS. The Task 3 guard stays green.
- [ ] **Step 5: Commit** `feat(search,inbox,export): row grants through the r: ACL token and pageSeenSql`.

---

### Task 7: Plan 7 readers — `/v1`, Notion shapes, templates

**Files:**
- Modify:
  - `worker/src/export/export.ts` `VISIBLE_SQL` (already moved in Task 6) as reused by `worker/src/v1/databases.ts`
  - `worker/src/v1/pages.ts` `readAccess`
  - `shared/src/notion/*` (people property schema output)
  - `worker/src/acl/acl.ts` `visibleIdsStmt`: no change beyond `rankOnPageSql`; confirm by test
- Test: `worker/test/row-access-v1.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces: none.

- [ ] **Step 1: Write the failing tests:**
  - **`a token acts with its user's row grants`:**
    - G's token: `GET /v1/pages/A` is 200 with properties.
    - `GET /v1/pages/B`, `/v1/databases/D` and `POST /v1/data_sources/<D>/query` are 404 `object_not_found` (Plan 7's not-found shape).
    - A's `parent` is the inaccessible-database shape (P7-R12), with no id.
  - **`relations and people through /v1 mask as the DO does`:** E's row relating to A and B, read by G's token. A is listed and B is masked (`has_more`/hidden per Plan 7's mask), with no id.
  - **`/v1 does not expose row_access`:** an owner token's data source schema has a people property without a `row_access` key (Notion shape). A `PATCH` of that people property's name leaves `row_access` set (read back through `/api`).
  - **`a template row listing a guest stays 404 on /api, /v1 and MCP`:** a template of D with Sorumlu = G. G gets 404 on every route, and `row_access` has no grant for it.
- [ ] **Step 2:** Run it. Expected: FAIL (at least the schema-shape and template cases, if Plan 7 code leaks `row_access` through config passthrough).
- [ ] **Step 3: Implement it.** Strip `row_access` from Notion-shaped people schemas, and make Notion-shaped schema updates merge config (`keepRowAccess` for any `/v1` path that rewrites a whole schema). If Plan 7 has not fixed it already, `readAccess` (`v1/pages.ts`) returns 404 for `template` / `under_template` pages. The Plan 7 scan found this gap.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(v1): row grants reach tokens through the one rule; row_access stays off the Notion shapes`.

---

### Task 8: Web — "Satır erişimi" in the property menu, the share menu line, e2e and Sweep

**Files:**
- Modify:
  - `worker/src/acl/share.ts` `shareState`: add `row_access`
  - `web/src/api.ts` (`ShareState.row_access`)
  - `web/src/database/PropertyMenu.tsx` (people section)
  - `web/src/share/ShareMenu.tsx`
  - `web/src/i18n/tr.ts`, `en.ts`
  - `e2e/sweep/seed.setup.ts`, `e2e/sweep/screens.ts`
  - `web/test/contrast-lib.ts` (only if a new pair appears)
- Create: `e2e/database-row-access.spec.ts`
- Test: `worker/test/share.test.ts` (row page cases), `web/test/property-menu.test.tsx` (or the existing PropertyMenu test file)

**Interfaces:**
- Consumes: `PageAccess.rowGrant` (Task 2), `PeopleConfig.row_access` (Task 1), schema ops (Task 5).
- Produces:
  - `ShareState.row_access?: { property: string; level: GrantLevel }[]`. It is present on a row page whose database has people properties with `row_access`, in schema order.
  - It is shown to anyone who sees the page. A grant-only reader learns property names they already see on the row page.

- [ ] **Step 1: Write the failing tests:**
  - Worker `share.test.ts`, `share state lists the row access properties`:
    - Owner and G on A: `row_access: [{ property: 'Sorumlu', level: 'edit' }]`.
    - On a non-row page the key is absent.
  - Web `PropertyMenu`, `row access select is shown to full only`:
    - With `info.level === 'full'` the people section shows "Satır erişimi" with the levels and "Yok".
    - Choosing "Düzenleyebilir" sends `{ op: 'update', id, config: { row_access: 'edit' } }` through `apply`.
    - With `edit` the control is absent.
- [ ] **Step 2:** Run `npm test -w worker -- share` and `npm test -w web`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - `shareState` reads the row's database schema in the same `pageAccess` batch (one extra statement, row pages only).
  - Copy:
    - `database.rowAccess` "Satır erişimi" | "Row access" (N)
    - `database.rowAccessHint` "Bu alandaki kişilere satır sayfasında erişim ver" | "Give people in this property access to the page" (O)
    - `database.rowAccessNone` "Yok" | "None"
    - `share.rowAccessFrom` "“{property}” alanındaki kişiler" | "People in “{property}”" (O), followed by `m.levels[level]`
  - Levels use the existing `levels` labels. The share line is read-only and links nowhere.
- [ ] **Step 4: Write `e2e/database-row-access.spec.ts`:**
  - The owner sets Sorumlu row access to "Düzenleyebilir".
  - A member with `view` on the database edits the Durum of a row assigned to them, and cannot edit another row's (cell read-only).
  - After the owner removes them from Sorumlu, the member's cells are read-only again within 2 s.
  - A guest assigned to a row opens it by link and sees the row page. The breadcrumb shows no database title, and opening the database URL shows the not-found page.
- [ ] **Step 5: Add the Sweep screens.** `property-row-access` is the Sorumlu menu with the select open; `share-row-access` is the share menu on the seed task row. The seed sets Sorumlu `row_access: 'edit'`.
- [ ] **Step 6:** Run `npm run build -w web && npx playwright test --project database` and `SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(web): row access in the people property menu and the share menu`.

---

### Task 9: Measured costs, spec §12 and the parity row

**Files:**
- Modify: `worker/test/quota.test.ts`, `docs/superpowers/specs/2026-11-29-ernation-design.md` §12, `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §2.10 Kişi row (Plan column → 5b, done) and §5
- Test: `worker/test/quota.test.ts`

- [ ] **Step 1: Write the quota tests** on the existing quota fixture plus one database of 500 rows, where a member holds 300 grants and a guest 50:
  - The idle `/api/changes` poll reads `toBe(5)`.
  - `/api/tree` for the member reads exactly what it reads without grants (assert equality with the same fixture before `row_access_spec` is set).
  - `pageAccess` on a granted row reads ≤ (the same call on an ungranted row) + 1.
  - Search as the member reads ≤ (without grants) + 3 × 300.
  - A cell edit of a non-people value on a granted row writes the same rows as without `row_access_spec`.
  - A Sorumlu edit that adds one person writes ≤ (the same edit without spec) + 2. Record the number.
  - Turning `row_access` on for the 500-row database writes ≤ 2 × (grants created) + 2. Record the number.
- [ ] **Step 2:** Run `npm test -w worker -- quota`. Fix any site that exceeds its bound in the task that owns it: amend that task's code here, citing the task.
- [ ] **Step 3:** Record the measured numbers in spec §12 (a "Plan 5b satır erişimi" table, same format as the R23 table), and the D9 FTS rebuild's rows written on the quota fixture. Mark the parity row §2.10 Kişi as done in 5b, and keep §5's "plan şartı" line (unverified).
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `docs(spec): row access costs (§12) and parity`.

---

## Self-review notes

- **Notes coverage:**
  - Every writer in the notes is covered by the Task 1 triggers, with a test each: values, moves, forms, conversions, creation, restore, duplicates, schema ops.
  - Every carried worker test is in Task 1, 2, 3, 4, 5 or 9. F2's sites (room, address, files, history, MCP fetch) are in Task 3, and the Plan 6 carry is in Task 6.
  - The e2e is in Task 8. Purge is the `row_access_ad` trigger and signup reject the `users` trigger.
  - The notes' open questions are answered by D1/D7 (change log: yes, via `pageSeenSql`) and Task 4 (masking counts granted rows: they are visible).
- **Inventory:** the 21 files of the notes, the 5 Plan 5 additions (`linked.ts`, `forms.ts`, `import-rows.ts`, `previews.ts`, `layout.ts`) and the Plan 6/7 files each appear in exactly one task's file list or under "no change: inherit", and the guard test pins the set forms.

## Open questions

These need a controller ruling before Task 2. Each is a default in the table above.

- **Q1 (D3):** a grant under an unshared private database (`p:`) is inert. Notion would grant it. Do we keep spec §7's "only the owner sees a private page" invariant?
- **Q2 (D4):** editing a granted people value needs only `edit_content`, so a content editor can grant up to the configured level (also to guests they can list). Should that instead need `full`, or be capped at the editor's own level?
- **Q3 (D5):** deleting or retyping a property with `row_access` needs only `edit` (revocation). Should it need `full`?
- **Q4 (D6):** copies and restores by someone without `full` drop or keep `row_access` (no new sharing). Should a copy by an `edit` member keep the config, as Notion likely does?
- **Q5 (D9):** 0036 rebuilds `pages_fts` (as 0026 did). Is a rehearsal on a production copy required before deploy, given the daily 100k rows-written budget?
