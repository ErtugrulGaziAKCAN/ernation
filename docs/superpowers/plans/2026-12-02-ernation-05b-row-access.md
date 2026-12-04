# ErNation Plan 5b — Row access through a person property Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-02-ernation-05b-row-access.md`. Execution method: **subagent-driven** (chosen). Tasks run **serially**: Tasks 2–7 all change the permission engine or its consumers, and a mistake in one is a leak in every later one.

## Changes after pre-flight 2026-12-04

The pre-flight (`.superpowers/sdd/2026-12-02-ernation-05b-row-access/preflight.md`, F1–F26) scanned this plan against `origin/plan-08-server` `e1aa419` (Plans 6, 7 and 8). The controller accepted every proposed ruling as written: **P5b-R6 = F1 … P5b-R31 = F26**, and for F11 the recommended `pages.row_granted` flag (no search-index rebuild). This revision:

- **Base.** It is re-anchored on `e1aa419` (branch `plan-05b-v2`). Every file path, name, signature and line number below is `e1aa419`'s (R19/F14, R31/F26).
- **Rulings P5b-R1…R5.** The old open questions Q1–Q5 are now these rulings. D6 and Task 5 follow P5b-R4 (copies and restores keep `row_access`; `keepRowAccess` is dropped). P5b-R5 is Task 9 Step 0.
- **Import cap and `full`.** Grants sit under the Plan 8 import cap (R8/F3). `hasFullSql` stays ACL-only, and `shareState` hides the database from a grant-only reader (R10/F5).
- **Triggers and migrations.**
  - The triggers are gated by `kind` and the database's spec, and follow page↔row moves (R14/F9, R17/F12).
  - `PeopleConfig` keeps `notify` (R18/F13).
  - `under_template` rows grant nothing (R22/F17).
  - The no-op backfill and the template→row test clause are gone (R23/F18, R24/F19).
  - The search part moves to its own migration with no rebuild (R16/F11, R24/F19).
- **Readers.**
  - Export and search walks carry `via_acl` (R6/F1).
  - `comments/agent.ts`, `search.ts` and `mcp/tools.ts` levels are in Task 6, and `v1/blocks.ts` is in Task 7 (R12/F7, R13/F8).
  - The DO vouch sites and `Visibility.fingerprint` are in Task 4 (R11/F6).
- **Guard test.** It has seven patterns and a temporary allowlist that Tasks 6 and 7 empty (R9/F4, R27/F22).
- **Costs.** Granting is capped by `ROW_ACCESS_MAX_GRANTS` (R15/F10), the cost bounds are unified (R26/F21), and walks keep their `+` hints (R30/F25).
- **Checks and wording.**
  - Task 7's checks are regression-only (R28/F23), and a row-access census is added (R29/F24).
  - The wording on what a grant-only reader learns is fixed (R20/F15).
  - Signed URLs are documented (R21/F16).
  - Migration order is carried to Plan 9 (R25/F20).

**Goal:** A people property can grant the people listed in it a level on that row's page (Notion's "row access", parity §2.10 Kişi "satır erişimi verebilir"). The grant lives inside the ACL layer, so every reader sees it through the same rule. A hidden row still looks exactly like a missing one everywhere.

**Architecture:**
- **Stored grants, derived by D1 triggers.** A people property's config gains `row_access: 'view' | 'comment' | 'edit_content' | 'edit' | 'full' | null`.
  - A new table `row_access(page_id, user_id, database_id, level)` holds the grants derived from the rows' people values.
  - It is written **only by triggers**:
    - on `pages`: row insert; props, template, under_template, parent or kind change; delete;
    - on `databases`: insert and schema change;
    - on `users`: delete.
  - So every row writer stays in step without being touched: `writeValues`, cell edits, relation mirrors, `moveRows`, `submitForm`, `importRows`, `createRows`, version restore, duplicates, schema ops, page↔row moves (`movePage`), Plan 7 `/v1` writes and the Plan 8 import. No request re-reads people values.
- **One synthetic ACL id per granted row, `r:<row>`.**
  - A row never changes its `acl_id`, so pages inside a row's body keep inheriting the database's ACL and are **not** granted (notes: "applies to the row page itself").
  - `myAclsSql(uid)` also yields `('r:<row>', rank)` for the caller's own grants.
  - A page is seen when its `acl_id` **or** its `r:<id>` is in the caller's set: `pageSeenSql` / `pageRankInSql`.
  - `rankOnPageSql` and `pageAccess` take `max(ACL rank, row grant)`, **then** apply the import cap.
  - `aclRankSql` (already in `acl.ts`) stays the uncapped ACL-only rank. It is used where a rank is applied to every page that shares an ACL, and for the rights a grant never gives (sharing, moves, trash, purge: `hasFullSql` stays ACL-only).
  - Nothing outside `acl/acl.ts` writes a second rule.
- **The Workspace DO keys visibility by page, not by ACL.**
  - `Visibility.rank(acl)` becomes private. Every row check is `vis.rankOfPage(row)`, which takes `max(ACL rank, the reader's grant on row.id, the vouched page rank)`.
  - The reader's grants are read per read, limited to the databases that read touches (index `row_access_user`).
  - Their cost scales with the reader's own grants, never with rows × people.
- **Search.**
  - A row page with at least one grant carries `pages.row_granted = 1`, set by the `row_access` triggers.
  - Its `search_acl` then gets a second token `r<hex>`, so Plan 6's FTS ACL clause matches granted rows with no new rule.
  - At migration no row has a grant, so no stored `search_acl` value changes and the index is not rebuilt.

**Tech Stack:** Existing only: Hono, D1 (+ FTS5, triggers), Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, React 19, Playwright 1.65.1, `lucide-react`. No new dependencies.

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md`:
  - §7: levels, Devralma, and Uygulama ("Görünürlük sorgusu tek SQL'dir; görünmeyen sayfa her uçta 404 döner");
  - §12: quotas, measured rows read;
  - §15 and §17.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md`:
  - §2.10 Kişi row ("satır erişimi verebilir", Plan 4 → P4-R6 → Plan 5 → **5b**);
  - §5 ("Kişi alanına göre satır erişiminin plan şartı" is unverified).
- Design notes and the carried tests: `.superpowers/sdd/plan5b-notes.md` (Plan 5 F2, ruling P5-R9; the Plan 6 carry from P6-R7). The ledger with P5b-R1…R31 and the pre-flight are in `.superpowers/sdd/2026-12-02-ernation-05b-row-access/`.

## Before Task 1 (controller, at dispatch)

- **Base:** `origin/plan-08-server` `e1aa419` (Plans 6, 7 and 8, without Plan 8 Tasks 11–12). The plan branch is `plan-05b-v2`, made from it. If Plan 8 Tasks 11–12 or a later merge move a file named here, the controller re-anchors that task before dispatching it (R19).
- **Migration numbers.** Present:
  - Plan 6: 0022–0027;
  - Plan 7: 0028–0032, 0037 and 0038 (0038's header reserves 0036 for this plan);
  - Plan 8: 0033–0035.

  This plan uses:
  - **0036** (`worker/migrations/0036_row_access.sql`, Task 1);
  - **the next free number** for Task 6's search part (`0039_row_access_search.sql` at `e1aa419`), taken at Task 6's dispatch by P9-R5's rule (`git ls-tree origin/main worker/migrations/`).

  Applied files are never edited or renamed. Every mention of 0039 below moves with that number.
- **Re-run the call-site inventory** (46 files at `e1aa419`):
  ```sh
  grep -rnE "myAclsSql|visibleAclIds|rankOnPageSql|aclRankSql|pageAccess\(|levelOn\(|requireLevel\(|hasFullSql|new Visibility|acl_id IN \(SELECT acl_id|my_acl|FROM vis|levelFrom\(|importCapSql" worker/src
  ```
  Compare it with the site tables in Tasks 2, 3, 4, 6 and 7 and with Task 3's "inherit" row. Every hit belongs to exactly one task's file list or to "inherit". Append any new file to its task before dispatching it.

## Global Constraints

- **One rule.**
  - Visibility and level are decided only in `worker/src/acl/acl.ts`: `myAclsSql`, `pageSeenSql`, `pageRankInSql`, `rankOnPageSql`, `aclRankSql`, `rowGrantAppliesSql`, `rowGrantRankSql`, `hasFullSql`, `pageAccess`, `levelFrom`, `rowGrantApplies`.
  - Inside the DO, they are decided only by `Visibility.rankOfPage`.
  - AGENTS.md: "never write a second visibility rule"; every write is guarded in SQL by the same rule the read used.
- **Hidden = missing everywhere:** UI, search, backlinks, relations, rollups, formulas, `/v1`, MCP, exports, the change log, the Inbox, errors and logs. An invisible page is `404 page_not_found`, never 403.
- **What a grant-only reader learns** (R20/F15). It is exactly what a reader of a row shared on its own with a `c:` ACL learns today:
  - **Hidden:** the database's title, views, other rows, ACL and location (teamspace, parent page, breadcrumb).
  - **Shown:** the database id, its schema (relation and rollup targets masked) and its layout, as `GET /api/pages/:row/properties` answers (`query.ts:1658`).
  - Masking the id is a separate decision for Aşama 2.
  - The share menu shows such a reader nothing about the database (Task 8, R10/F5).
- **Templates:** template content never appears through the API (P7-R57, P7-R68). Grants are never derived for `template = 1` or `under_template = 1` pages, and `rowGrantAppliesSql` ignores them (R22/F17).
- **Scope of a grant:** only the row page itself. Its sub-pages, the database, its views and its other rows get nothing.
  - A grant counts only on a live teamspace page or on a private page that has its own `c:` ACL. It never counts under an implicit `p:` ACL (P5b-R1) or for a disabled account.
  - A grant never gives the rights that `hasFullSql` or the ACL-only rank guard (R10/F5):
    - sharing (`customizeSql`, grant changes), invites;
    - moving the page (`movePage`);
    - trashing or restoring it (`TRASH_RIGHT`, `rowRightSql`), purging;
    - the share menu's `full` branch.
  - Within those limits, a `full` grant gives what `edit` gives, plus lock/unlock and export.
- **Level:** the higher of the ACL level and the grant, never lower, then capped by the Plan 8 import lock (a page of the open import run is at most `view`, R8/F3).
  - Setting or changing `row_access` needs `full` on the database (403 `forbidden`). It goes through `createSchemaEdit` (`if_schema_version`, F17).
  - Granting more than `ROW_ACCESS_MAX_GRANTS = 5000` (row, person) pairs in one action is refused with the existing `too_many_steps { steps, max }` (R15/F10).
  - No new error codes.
- **Routes:** 5b adds **no** `/api` or `/v1` route; it extends existing answers. If an implementer finds a new route unavoidable, it gets its own row in `worker/src/v1/api-capability.ts` `ROWS`, and `worker/test/api-capability.test.ts` ("every mounted /api route has its own row") must pass. It also gets a row in Task 7's row-access census.
- **D1 budget (spec §12):**
  - The idle `/api/changes` poll stays at **5** rows read.
  - `/api/tree` does not change: it calls `myAclsSql(uid, 'none')`, because rows are not in the tree.
  - `pageAccess` costs at most 1 more row.
  - **One bound for grants (R26/F21):** at most **3 rows per grant of the reader in the databases the request touches**. This holds for `myAclsSql` (the index entry, the row page, its teamspace) and for a DO read.
  - Non-row pages pay nothing for grants: `rowGrantRankSql` probes only `kind = 'row'` pages (R14/F9).
  - The triggers read at most 1 row (the database's `row_access_spec`) on a row insert or a props/parent/template/kind update of a row. Task 1 re-baselines the quota tests by the measured amount.
  - A row write that does not change a granted people value writes **0** `row_access` rows. One that does writes only the grants that changed (upsert with `WHERE level IS NOT excluded.level`, delete only the users no longer listed), plus `pages.row_granted` when the row gains its first grant or loses its last.
  - Nothing re-reads every row's people values per request.
- **D1 limits:** 100 bound parameters per statement (pass JSON through `json_each`). Worker: 10 ms CPU, so the Worker never parses row lists.
- **Planner (R30/F25):**
  - Walks keep the `+` on both arms of `pageSeenSql`, and the `r:` arm is tested only for `kind = 'row'` pages (`CASE`), so a pinned seek never turns into a scan.
  - Plan 8 Task 11's planner audit (P8-R30, `worker/test/planner-audit.test.ts`, ≤ 3 × subtree) runs in Task 9 if it has merged, else at Task 11's dispatch.
- Each task ends with `npm run typecheck && npm test` green. Task 8 also runs `npm run build -w web && npx playwright test --project database` and `SWEEP_MATRIX=reduced npm run sweep`.
- **Copy:** every UI string exists in `tr` and `en`. **N** marks Notion's English wording (unverified, parity §5) and **O** marks ours. Every Turkish string is ours.
- **Docs:** each task edits the spec or AGENTS.md section it changes in its own commit:
  - Task 2: spec §7 and AGENTS.md privacy rules;
  - Task 3: spec §7 signed URLs;
  - Task 5: spec §4 people config;
  - Task 9: §12 numbers and the parity rows.
- **Commits:** frequent, one per green step group. The controller merges; workers never push.

## Design decisions (each is in the task that owns it)

| # | Decision | Why |
|---|---|---|
| D1 | `r:<row>` is a **synthetic ACL id produced only by `myAclsSql`** (from `row_access`). It is never stored in `pages.acl_id` or `acl_grants`. | A row that moved to its own ACL would drag its sub-pages along and drift from the database's sharing. Pages that inherit the database ACL keep working unchanged. |
| D2 | Grants are written **only by triggers**, never by request code. | The notes list nine row writers, and Plans 7 and 8 add more. A trigger cannot be forgotten. In the same batch, grants are in place before any later statement: Plan 6's `assigned` notices (`rows.ts:1585`, "after the grants") hold by construction. |
| D3 | A grant under an implicit `p:` ACL (an unshared private database) counts for **nobody**. It starts to count once the owner shares the database (`c:`). | **P5b-R1**: spec §7, only the owner sees a private page. Cost if wrong: the owner must share first. |
| D4 | Editing a granted people value needs only what any value edit needs (`edit_content` on the row, listable people, P4-R65/66). Changing the `row_access` config needs `full`. | **P5b-R2**: content-edit access, as in Notion. Cost if wrong: an editor can grant up to the property's level. |
| D5 | Deleting or retyping a people property that has `row_access` needs `edit` (the schema rule) and removes its grants in the same write. Only *setting or changing* `row_access` needs `full`. | **P5b-R3**: revoking is not sharing. |
| D6 | A copy (database or page duplicate) or a version restore by an edit-level member **keeps the row-access setting** as the source or version has it, with no `full` check. Only *setting or changing* it through a schema op or a create needs `full`. The Plan 8 import writes `null` (the normalized default). | **P5b-R4** (Notion parity: the named people already see the source rows). Cost if wrong: a copy shares rows with the same people as its source. Bounded by `ROW_ACCESS_MAX_GRANTS` (R15/F10). |
| D7 | Grant-only readers get the granted row's change rows from `/api/changes` (the `rows=1` reader included) through the `r:` entry and `pageSeenSql`. Other rows of the database stay invisible to them. | One rule; Atlas (`?rows=1`) then stays complete. |
| D8 | A guest may list the people who hold a grant on a row the guest can see (the people named on that row), on top of today's u:-grant set (R19). | Otherwise a guest's own task would show its co-assignees as hidden people. |
| D9 | `pages.row_granted` (0/1, maintained by the `row_access` triggers) puts a second token `r<hex of id>` in a row page's `search_acl`. It is not rebuilt: at migration every row has `row_granted = 0`, so no stored value changes, and only rows that gain or lose their first grant are re-indexed. | FTS's ACL clause already turns `r:<id>` into `r<hex>`. **P5b-R5** (rehearsed, Task 9 Step 0) and **R16/F11** (option A, no rebuild). |
| D10 | `hasFullSql` and the trash, restore and purge guards stay **ACL-only**. `shareState` treats a reader with ACL rank 0 as grant-only and gates its `full` branch on the ACL level. | **R10/F5**: a grant must not reveal where the database lives or who has access, nor widen itself to the row's sub-pages. |

## Review Focus

1. **A row's total rank written under its ACL key.** The DO's vouches and `knownRanks` store a per-page rank under an ACL id:
   - `rows.ts:1240` (`{ acl: row.acl_id, rank: access!.r }`);
   - `templates.ts:657` (`{ acl: row.acl_id, rank: access.r }` when a template is applied to an existing row);
   - `templates.ts:436`;
   - `knownRanks` (`rows.ts:351`, `out.set(p.acl_id, p.r)`).

   Once `r` includes a grant, every sibling row that shares that ACL would rise with it. Expected: siblings keep their ACL rank. Tests (all in Task 4):
   - `a grant never raises the sibling rows in a write's answer`;
   - `knownRanks keeps ACL and page ranks apart`;
   - `applying a template to a granted row does not raise its siblings`.
2. **Revocation in the same write.** Each of these must make a grant-only guest get 404 at once: removing the person, turning `row_access` off, deleting or retyping the property, moving the row out of its database, or deleting the person's account. The 404 must hold on the row page, the room recheck, the `GOREV-12` address, files (session or token; a signed URL issued before lives until `exp`, R21/F16), history, search, Inbox, MCP `fetch` and `/v1`. Tests:
   - Task 1 triggers;
   - Task 3 `revocation is immediate on every route`;
   - Task 6 `removed from the property, the row leaves search and Inbox`.
3. **A grant-only reader learns nothing about the database beyond a `c:`-shared row's reader** (R20/F15):
   - The breadcrumb parent is masked, and `database.title` is null.
   - The database id, schema and layout are shown as for a `c:`-shared row.
   - `/api/databases/:id` and its query return 404.
   - A linked view shows "Erişiminiz olmayan bir veritabanı".
   - Relations from another database show only the granted row, and rollups count only it.
   - Backlinks from the database's other rows are absent.
   - The share menu names no teamspace, page or grant (R10/F5).

   Tests:
   - Task 2 `grant-only guest sees the row and nothing around it`;
   - Task 4 `relations and rollups count only the granted row`;
   - Task 8 `share state of a grant-only reader names no teamspace, page or grant`.
4. **Inert grants.** None of these grant anything:
   - template rows and rows under a template page (`under_template`);
   - an unshared private database (`p:`);
   - an archived teamspace;
   - a disabled account;
   - a trashed row (seen only as the trash rules allow);
   - a row of the open import run (at most `view`).

   Tests:
   - Task 2 `rowGrantRankSql is 0 where a grant does not apply`;
   - Task 2 `a grant on a row stamped with import_run gives at most view`;
   - Task 7 `a template row listing a guest stays 404 on /api, /v1 and MCP`.
5. **A reader with many grants.** 300 grants must not touch the idle poll (5), the tree (unchanged), or any request outside the grant's own reads. Tests: Task 9 quota rows.
6. **Walks.** A child under its parent's ACL is visible only when that parent was reached through its ACL, never through `r:` (R6/F1). Tests:
   - Task 6 `G's export plan from A and from roots [A] lists nothing below A`;
   - Task 6 `A's CSV row has has_pages false`.

---

### Task 1: `row_access` storage and the trigger-derived grants (migration 0036, people config)

**Files:**
- Create: `worker/migrations/0036_row_access.sql`
- Modify:
  - `shared/src/permissions.ts` (`GrantLevel`, `isGrantLevel`)
  - `shared/src/database/types.ts:61` (`PeopleConfig`)
  - `shared/src/database/schema.ts:235-236` (`case 'people'` normalization, next to `notify`)
- Test:
  - `worker/test/row-access-store.test.ts` (new)
  - `shared/test/database-schema.test.ts` (the people config cases)
  - `worker/test/quota.test.ts` (re-baselined, Step 7)

**Interfaces:**
- Produces:
  - `type GrantLevel = Exclude<Level, 'none'>` and `isGrantLevel(v: unknown): v is GrantLevel`, exported from `shared/src/permissions.ts`.
  - `PeopleConfig = { limit: 1 | null; notify?: PeopleNotify; row_access: GrantLevel | null }` (R18/F13). Normalized at `schema.ts:236` with the default `null`, next to `notify`, which stays as it is. A stored schema without the key reads as `null`.
  - The D1 table `row_access(page_id, user_id, database_id, level)`, the column `databases.row_access_spec` (JSON `[[propId, level], …]` or NULL) and the column `pages.row_granted INTEGER NOT NULL DEFAULT 0` (R16/F11). All three are maintained only by triggers.

- [ ] **Step 1: Write the failing shared tests** in `shared/test/database-schema.test.ts`:
  - **`people config keeps row_access and defaults it to null`:**
    - `{ limit: null }` normalizes to `{ limit: null, notify: 'all', row_access: null }`.
    - `{ row_access: 'edit' }` keeps `'edit'`.
    - `{ row_access: 'none' }` and `{ row_access: 'owner' }` are refused with `invalid_schema` (`pick` → `invalid()`; there is no `invalid_property_config`).
  - **`normalizing keeps notify`:** `{ notify: 'none', row_access: 'view' }` keeps both.
- [ ] **Step 2:** Run `npm test -w shared -- database-schema`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - Add `GrantLevel` and `isGrantLevel`.
  - Extend `PeopleConfig`.
  - At `schema.ts:236`, return `{ limit, notify, row_access: pick(c.row_access, null, (v) => v === null || isGrantLevel(v)) }`.
- [ ] **Step 4: Write the failing worker tests** in `row-access-store.test.ts`.
  - **Setup:**
    - A teamspace database with people properties `Sorumlu` and `İzleyen`.
    - Write the schema and props through the real routes (`ops`, `rows` from `worker/test/db-helpers.ts`).
    - Read `row_access` and `pages.row_granted` straight from D1.
  - **`row_access writes with the schema`:**
    - Set `Sorumlu.row_access = 'edit'` on a database with two rows (A lists u1, B lists u2).
    - Expect rows `(A,u1,db,'edit')` and `(B,u2,db,'edit')`, and `row_granted = 1` on A and B.
  - **`the higher level wins across properties`:**
    - İzleyen `view` also lists u1 on A. A's u1 row stays `edit`.
    - Turn Sorumlu off and it becomes `view`.
  - **`removing a person removes only that grant`:**
    - Remove u1 from A: A's u1 grant is gone, B's grant is unchanged.
    - Removing A's last person sets `row_granted = 0`.
    - Count with `countingDb`: an edit of A's `Durum` (not people) writes 0 `row_access` rows and does not write `row_granted`.
    - Adding u3 to A writes the new grant and leaves the existing ones untouched. Rows written for `row_access` ≤ 2: the row plus its index entry.
  - **`turning row_access off, deleting or retyping the property removes every grant`:**
    - Write one test per op: `update` config `row_access: null`, `delete`, `change_type` to `rich_text`.
    - Each ends with `row_granted = 0` on every row.
  - **`new rows, copies, forms and imports get grants`:**
    - Create rows through `createRows`, `POST …/forms/:viewId/responses`, `POST …/rows/import`, and a database duplicate made by an `edit` member (P5b-R4).
    - Each new row's grants equal what the test computes from its values: for each listed person, the highest `row_access` among the people properties that list them.
  - **`a template row grants nothing`:** insert a row with `template = 1` (0025's column) that lists u1. Expect no grant.
    - The `template` flag is never updated by the code (0025), so no test turns a template into a row (R23/F18).
  - **`a row under a template page grants nothing`** (R22/F17): the rows of an inline database inside a template page (`under_template = 1`) that list u1 get no grant.
  - **`a row moved out of its database loses its grants at once; moved into another database it gets that database's`** (R17/F12):
    - `POST /api/pages/A/move` to a page (`movePage` sets `kind = 'page'`, `write.ts:871`): A's grants are gone and `row_granted = 0`.
    - Moved into database E whose `Sorumlu` has `row_access = 'view'`: A gets E's grants with `database_id = E`.
  - **`deleting a row or an account deletes its grants`:**
    - Purge the row (`purgePage` path).
    - Then delete a pending user's row (`users/signups.ts` reject).
    - No grant for either remains, and the other rows' `row_granted` follows.
  - **`a restore rewrites grants from the restored values`:** `versions.ts` restore to a version where A lists u2. Grants follow.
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
  ALTER TABLE pages ADD COLUMN row_granted INTEGER NOT NULL DEFAULT 0; -- 1 while the row has a grant (search, D9)
  ```

  **The derived grants of a set of rows.** Every trigger reuses one SQL shape, with the row filter substituted:
  ```sql
  SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
         <levelOfRank(MAX(rank(s.value ->> 1)))> AS level
  FROM pages r JOIN databases d ON d.page_id = r.parent_id
    JOIN json_each(d.row_access_spec) s
    JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
    JOIN users gu ON gu.id = u.value
  WHERE <row filter> AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
  GROUP BY r.id, u.value
  ```

  **The spec of a schema:**
  ```sql
  NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
          FROM json_each(<schema>, '$.properties') s
          WHERE s.value ->> '$.type' = 'people'
            AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]')
  ```

  **"Sync rows X".** Each trigger's sync runs these three statements:
  1. `DELETE FROM row_access WHERE page_id IN <X> AND (page_id, user_id) NOT IN (derived)`. A page of `<X>` that is no longer a granting row (`kind <> 'row'`, template, under a template) has no derived rows, so all its grants go (R17/F12).
  2. `INSERT … SELECT … FROM (derived) WHERE true ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id WHERE row_access.level IS NOT excluded.level`.
  3. `UPDATE pages SET row_granted = EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id) WHERE id IN <X> AND row_granted IS NOT EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id)`. It writes only on a flip. `row_granted` is not in `rows_version_au`'s column list (0019) or in any `row_access` trigger's, so nothing recurses.

  **Triggers:**
  - `row_access_ai AFTER INSERT ON pages WHEN new.kind = 'row' AND EXISTS (SELECT 1 FROM databases d WHERE d.page_id = new.parent_id AND d.row_access_spec IS NOT NULL)` (R14/F9: an insert into a database without a spec pays one PK read). It syncs `new.id`.
  - `row_access_au AFTER UPDATE OF props, template, under_template, parent_id, kind ON pages` (R17/F12, R22/F17). Its WHEN is `(old.kind = 'row' OR new.kind = 'row')` and one of:
    - kind, template, under_template or parent changed;
    - a spec property's value differs: `EXISTS (SELECT 1 FROM databases d, json_each(d.row_access_spec) s WHERE d.page_id = new.parent_id AND (old.props -> ('$."' || (s.value ->> 0) || '"')) IS NOT (new.props -> …))`.

    It syncs `new.id`.
  - `row_access_ad AFTER DELETE ON pages WHEN old.kind = 'row'`: `DELETE FROM row_access WHERE page_id = old.id`.
  - `row_access_spec_ai AFTER INSERT ON databases`:
    - Set `row_access_spec` from `new.schema`.
    - Then sync every row with `parent_id = new.page_id AND kind = 'row'`.
    - This covers copies that insert rows before their `databases` row.
  - `row_access_spec_au AFTER UPDATE OF schema ON databases WHEN <spec(new.schema)> IS NOT old.row_access_spec`:
    - Set the column.
    - Then sync every row of the database.
  - `row_access_users_ad AFTER DELETE ON users`:
    - First, `UPDATE pages SET row_granted = 0` on the pages whose only grant was `old.id`'s.
    - Then `DELETE FROM row_access WHERE user_id = old.id`.
  - **Header comment:**
    - Recursive triggers are off. These triggers update other tables or columns than the ones they watch, as `databases_schema_version` does (0018).
    - `row_granted` feeds search from Task 6's migration on.
    - No config has `row_access` before 0036, so `row_access` starts empty and every `row_granted` is 0. **There is no backfill statement** (R24/F19: an `UPDATE databases SET row_access_spec = NULL` would write every databases row for nothing).
- [ ] **Step 7: Run the tests.**
  - Run `npm test -w worker -- row-access-store` and `npm test -w shared`. Expected: PASS.
  - Then run the whole worker suite. The WHEN and insert gates read the row's `databases` row on every row insert and on every props/parent/template/kind update of a row (R14/F9).
  - Re-baseline each quota test whose rows read move by that measured +N. Record each test, its old and new number in the commit body; Task 9 carries them to spec §12.
  - No other test may change.
- [ ] **Step 8: Commit** `feat(row-access): row_access table derived by triggers from people values (0036)`.

---

### Task 2: The permission engine learns row grants (`acl/acl.ts`)

**Files:**
- Modify:
  - `worker/src/acl/acl.ts`:
    - `PageAccess` :85
    - `hasFullSql` :110 (doc only)
    - `pageAccess` :213-251
    - `levelFrom` :261
    - `myAclsSql` :310
    - `rankOnPageSql` :344
    - `aclRankSql` :354
    - `visibleAclIds` :391 (deleted, no callers: R13/F8)
  - the tuple-rank sites (Step 4):
    - `worker/src/databases/moves.ts:58-66` (`movedSql`'s `mt`; its guard at :182)
    - `worker/src/pages/previews.ts:51-63` (`PREVIEWS_SQL`'s `acc`)
  - the ACL-only guards (Step 4):
    - `worker/src/pages/write.ts:545` (`BELOW_NOT_FULL`), :551-552 (`TRASH_RIGHT`), :1218/:1222 (purge)
    - `worker/src/databases/duplicate.ts:306-307` (`rowRightSql`) and :325 (the row access read behind `rowRefusal`)
  - the routes that pair a TS check with `hasFullSql`: `worker/src/acl/share.ts` (grant changes), `worker/src/users/invites.ts:53`, `worker/src/pages/write.ts` trash (:574), move (:753) and purge (:1228) read `access.aclLevel` where they answer 403
  - `docs/superpowers/specs/2026-11-29-ernation-design.md` §7 (new bullet after "Uygulama")
  - `AGENTS.md` "Privacy rules" (the row access source and the helper list)
- Test:
  - `worker/test/row-access-acl.test.ts` (new)
  - `worker/test/row-moves.test.ts`
  - `worker/test/previews.test.ts`
  - `worker/test/purge.test.ts`

**Interfaces:**
- Consumes: `row_access` (Task 1).
- Produces (all in `worker/src/acl/acl.ts`):
  - `type RowGrantScope = 'all' | 'none' | { databases: string }`. `databases` is an SQL expression of a JSON array of database ids.
  - `myAclsSql(uid: string, rows: RowGrantScope = 'all'): string`. It returns the same columns `(acl_id, r)`, plus `('r:' || page_id, rank)` for each applicable grant of `uid`. The grants are scoped by `database_id IN (SELECT value FROM json_each(…))` when `databases` is given.
  - `rowGrantAppliesSql(p: string): string`. It is true when all of these hold:
    - `${p}.kind = 'row'`, `${p}.template = 0`, `${p}.under_template = 0`;
    - `substr(${p}.acl_id, 1, 2) <> 'p:'`;
    - the page is private, or its teamspace exists and is not archived.
  - `rowGrantApplies(page: { kind; template; under_template; acl_id; space_kind; ts_exists; ts_archived_at }): boolean`. The TypeScript twin of `rowGrantAppliesSql`, used by `levelFrom`.
  - `rowGrantRankSql(p: string, uid: string): string`. The rank of `uid`'s grant on page alias `p`:
    ```sql
    CASE WHEN +${p}.kind = 'row' AND <rowGrantAppliesSql> AND <uid enabled>
         THEN COALESCE((SELECT <rank(ga.level)> FROM row_access ga WHERE ga.page_id = ${p}.id AND ga.user_id = ${uid}), 0)
         ELSE 0 END
    ```
    Non-row pages never probe `row_access` (R14/F9).
  - `aclRankSql(p, uid)`: **unchanged**. It is the uncapped ACL-only rank, also over `(acl_id, space_kind, space_id)` tuples. The plan's former `rankOnAclSql` name is dropped (R8/F3, R19/F14).
  - `rankOnPageSql(p, uid)` becomes `importCapSql(p, CASE WHEN <uid disabled> THEN 0 ELSE MAX(aclRankSql(p, uid), rowGrantRankSql(p, uid)) END)` (R8/F3). The cap applies after the grant.
  - `pageSeenSql(p: string, set: string): string`. `set` is a CTE with `(acl_id, r)`.
    ```sql
    (+${p}.acl_id IN (SELECT acl_id FROM ${set})
      OR CASE WHEN +${p}.kind = 'row' THEN 'r:' || ${p}.id IN (SELECT acl_id FROM ${set}) ELSE 0 END)
    ```
    It keeps the `+` hints on both arms (R30/F25).
  - `pageRankInSql(p: string, set: string): string`. The MAX of `set`'s `r` for `${p}.acl_id` and, for row pages only (`CASE`), for `'r:' || ${p}.id`. It is 0 when neither.
  - `hasFullSql`: **no grant arm** (R10/F5). The doc comment says so: "ACL-only: a row grant never shares, moves, trashes or purges".
  - `levelFrom(page, user, stored, principals, rowGrant: Level | null = null)`:
    - `page` gains `kind`, `template` and `under_template`.
    - It returns the max of the ACL level and `rowGrant` when `rowGrantApplies(page)`.
    - It is one helper for `pageAccess` and `v1/blocks.ts` (R12/F7).
  - `PageAccess = { page, level, readLevel, aclLevel, rowGrant, grants, principals }`:
    - `rowGrant: Level | null` is the applicable grant on that page.
    - `aclLevel: Level` is the ACL-only level, uncapped.
    - `readLevel` is `levelFrom(…, rowGrant)` and `level` is `readLevel` under the import cap (R8/F3).
    - `pageAccess` adds one statement to its batch: `SELECT level FROM row_access WHERE page_id = ?1 AND user_id = ?2`.
    - A disabled account never reaches `pageAccess` (`requireUser` refuses it), and the SQL helpers check it themselves.

- [ ] **Step 1: Write the failing tests** (`row-access-acl.test.ts`). The setup is a teamspace database D with Sorumlu `row_access`.
  - **The level is the higher of ACL and grant** (Sorumlu `row_access = 'edit'`):
    - Member M has `view` on D. Row A lists M; row B does not.
    - `pageAccess` for M gives `edit` on A and `view` on B. `rowGrant` is `'edit'` on A and `null` on B, and `aclLevel` is `view` on both.
    - `rankOnPageSql` gives the same numbers (4 and 1).
    - A grant of `view` on A for an owner with `full` on D leaves `full`.
  - **`grant-only guest sees the row and nothing around it`.** Guest G has no ACL access; A lists G with Sorumlu `row_access = 'view'`.
    - `GET /api/pages/A` returns 200 at level `view`, with the parent masked as for a `c:`-shared row.
    - `GET /api/pages/D`, `GET /api/databases/D` and `GET /api/pages/B` return 404.
    - `GET /api/tree` lists nothing new.
  - **Sub-pages are not granted:** a page created inside A's body is 404 for G.
  - **`rowGrantRankSql is 0 where a grant does not apply`**, one case each:
    - a template row;
    - a row of an inline database under a template page (`under_template`, R22/F17);
    - D in an unshared private section (`p:`), both to G and to a member listed in the row;
    - D's teamspace archived;
    - G disabled.

    After the private database is shared with a `u:` grant for someone else (`c:`), G's grant counts.
  - **`a grant on a row stamped with import_run gives at most view (409 import_locked on write)`** (R8/F3):
    - Stamp A's `import_run` with raw SQL.
    - G's `edit` grant reads `level: 'view'`, `readLevel: 'edit'`.
    - `PATCH /api/pages/A` title is 409 `import_locked`.
    - `rankOnPageSql` gives 1.
  - **`hasFullSql is false on A for a full-grant-only guest`** (R10/F5). It is false for D too.
  - **`myAclsSql` scopes:**
    - With `'none'` it returns exactly what it returned before 0036 (compare with a snapshot of the pre-change SQL's result on the same fixture).
    - With `{ databases }` it returns only that database's `r:` entries.
  - **`pageSeenSql` and `pageRankInSql` agree with `rankOnPageSql > 0`** (ignoring the import cap) for every page of the fixture: rows with and without grants, a `c:` row, a sub-page, the database, a template row. Check this in one parameterized test.
- [ ] **Step 2:** Run `npm test -w worker -- row-access-acl`. Expected: FAIL.
- [ ] **Step 3: Implement the helpers above.**
  - Write the `r:` arm of `myAclsSql` as a `UNION ALL` over:
    ```sql
    row_access ra JOIN pages rp ON rp.id = ra.page_id
    WHERE ra.user_id = ${uid} [AND ra.database_id IN (SELECT value FROM json_each(${scope}))]
      AND ${rowGrantAppliesSql('rp')}
    ```
    It reads `row_access_user` by the user prefix.
  - Extend the doc comments' read-cost notes (R23): "plus ≤ 3 rows per grant in the scoped databases".
  - Delete `visibleAclIds`.
- [ ] **Step 4: Edit the tuple sites and the ACL-only guards** (R19/F14, R10/F5). The tuple sites already rank with `aclRankSql`, so nothing fails by itself; these are explicit edits.
  - **`moves.ts:63-66` (`mt`):**
    - The tuple keeps `aclRankSql`.
    - `mr` also selects `p.kind, p.under_template`.
    - The guard at :182 becomes `NOT EXISTS (SELECT 1 FROM mr JOIN mt ON (mt.acl_id, mt.space_kind) = (mr.acl_id, mr.space_kind) AND mt.space_id IS mr.space_id WHERE MAX(mt.r, ${rowGrantRankSql('mr', '?2')}) < ${EDIT_CONTENT})`. Each moved row is ranked with its own grant.
    - The refusal rows read at :131 take the same per-row MAX.
  - **`previews.ts:51-63` (`acc`):**
    - `pg` also selects `p.kind, p.template, p.under_template`.
    - The `WHERE` becomes `(MAX(acc.r, ${rowGrantRankSql('pg', '?2')}) > 0) + (pg.trashed_at IS NULL) = 2`.
  - **`write.ts:1218/1222` (purge):** no change. The root guard is `hasFullSql` (ACL-only) and `blocked` is `aclRankSql`. A row's `full` grant never purges a subtree. Add a comment that says so.
  - **`write.ts:545` (`BELOW_NOT_FULL`) and :551-552 (`TRASH_RIGHT`'s row arm):** rank with `importCapSql(d|tr, aclRankSql(…))` instead of `rankOnPageSql`. A grant never trashes, restores or un-trashes a row or a subtree (R10/F5, D10).
  - **`databases/duplicate.ts:306-307` (`rowRightSql`) and :325:** the same ACL-only capped rank, for bulk row trash and restore. This also keeps the `row_access` probe out of bulk paths (R14/F9).
  - **The routes that pair with `hasFullSql`:** share changes (`share.ts:106`), invites (`invites.ts:53`), trash (`write.ts:574`), move (`write.ts:753`, guard :881) and purge (`write.ts:1228`) take their 403 from `access.aclLevel`, so the TS answer and the SQL guard agree.
  - **Tests:**
    - `row moves use the row grant` in `row-moves.test.ts`: M moves A between Durum groups (allowed); M moves B (403 `forbidden`).
    - `previews show a granted row only` in `previews.test.ts`: `POST /api/pages/previews { ids: [A, B] }` for G returns A.
    - `a full grant never purges` in `purge.test.ts`: G with a `full` grant trashes or purges A and gets the route's refusal; A is unchanged.

  Then run `npm test -w worker`. Expected: PASS.
- [ ] **Step 5: Update spec §7 and AGENTS.md.**
  - In spec §7, add a bullet after "Uygulama": **Kişi alanıyla satır erişimi (Plan 5b).** It covers:
    - the `row_access` level and the `row_access` table maintained by triggers;
    - the synthetic `r:<satır>`;
    - "the higher of ACL and grant, then the import cap";
    - only the row page;
    - `p:`, template and `under_template` rows inert (P5b-R1, R22);
    - `full` to set the config (P5b-R2/R3);
    - copies and restores keep it (P5b-R4);
    - a grant never shares, moves, trashes or purges (R10).
  - In AGENTS.md "Privacy rules", list the new helpers and add: "a database row's level also comes from `row_access` (`r:<row>` in `myAclsSql`); test any page-set query with `pageSeenSql` / `pageRankInSql`, never `acl_id IN my_acl`; `hasFullSql` and the trash/purge guards stay ACL-only".
- [ ] **Step 6: Commit** `feat(acl): row grants in myAclsSql, rankOnPageSql and pageAccess under the import cap (r:<row>)`.

---

### Task 3: Every Worker SQL consumer uses the one rule, with a guard test

**Files** (lines are `e1aa419`'s; the controller re-checks them at dispatch):

| File | Site | Change |
|---|---|---|
| `moves.ts:63-66`, `pages/previews.ts:51-63`, `pages/write.ts:545/551/1218/1222`, `databases/duplicate.ts:306/325` | tuple ranks and ACL-only guards | done in Task 2 Step 4 (listed here for the inventory) |
| `worker/src/changes.ts:149-200` `changesBody` | `shown` (:156), the filter `c.acl_id IN (SELECT k FROM mine)` (:193) | `shown` becomes `pageSeenSql('p', 'my_acl')`. The filter becomes `(c.acl_id IN (SELECT k FROM mine) OR 'r:' \|\| c.page_id IN (SELECT acl_id FROM my_acl))` (D7). `dsNow`'s `dp` (:164) and `lp` (:171) are databases: unchanged and allowlisted. The idle path stays two meta rows |
| `worker/src/pages/tree.ts:133` | `myAclsSql('?1')` | `myAclsSql('?1', 'none')`. `parentPageSeen` (:127-128, `pp.kind <> 'row'`) and favorites (:171, `fp.kind <> 'row'`) are non-row checks: allowlisted |
| `worker/src/users/routes.ts:41-48` `listableUserSql` | guest's listable set | also `'u:' \|\| u.id` of `row_access` holders of rows the guest sees through an `r:` entry (D8). The ACL-grant join at :46 stays and is allowlisted (it is a set of grants, not of pages) |
| `worker/src/users/routes.ts:82-89` `/manage` | guest's pages | add the granted rows the caller sees, with the level from `row_access` |
| `worker/src/users/invites.ts:30-38` | `p.acl_id IN (SELECT acl_id FROM mine)` (:37) | `pageSeenSql('p', 'mine')` |
| `worker/src/pages/duplicate.ts:192` `visibleFilesStatement` | `JOIN (myAclsSql) v ON v.acl_id = fp.acl_id` | `pageSeenSql('fp', 'v')` over a materialized `v` |
| `worker/src/pages/duplicate.ts:623-627` (duplicate walk), `:661-666` `subPagesStatement` | `+c.acl_id IN (SELECT acl_id FROM vis)` | `pageSeenSql('c', 'vis')` (`+` kept, `r:` arm under `CASE kind = 'row'`, R30/F25). No parent shortcut here |
| `worker/src/pages/duplicate.ts:966` | `JOIN (myAclsSql) v ON v.acl_id = p.acl_id` (rows referenced by the copy) | `pageSeenSql('p', 'v')` |
| `worker/src/databases/duplicate.ts:398`, `worker/src/databases/versions.ts:278` `rowRanksStatement` | `LEFT JOIN (myAclsSql) v ON v.acl_id = p.acl_id` | `pageRankInSql('p', 'v')` with `myAclsSql('?2', { databases: 'json_array(?1)' })` (`versions.ts`) or the row's database (`duplicate.ts`) |
| `worker/src/databases/schema-ops.ts:347` | row ACL ranks for conversions | `myAclsSql('?1', { databases: 'json_array(?2)' })`, keeping the `r:` entries (consumed by the DO in Task 4) |
| `worker/src/databases/rows.ts:1006` refs `cols` | `rankOnPageSql AS r` | add `importCapSql('p', aclRankSql('p', '?1')) AS ar` (consumed in Task 4) |
| inherit: every other `rankOnPageSql` / `pageAccess` / `hasFullSql` / `visibleIdsStmt` / `VISIBLE_SQL` caller (see the list below) | per-page rule | no change: they inherit the grant. The route test below and Task 7's census cover them |

Callers that inherit (R13/F8):
- `databases/address.ts`, `description.ts`, `views.ts`, `placement.ts`, `layout.ts`, `linked.ts`, `routes.ts`, `templates.ts` (Worker side);
- `files/routes.ts`, `history/routes.ts`, `rooms/access.ts`, `rooms/routes.ts`, `rooms/page-room.ts` (`visibleIdsStmt`, `visibleTitlesStmt`, `VISIBLE_SQL` :2256);
- `content/content.ts`, `comments/routes.ts`, `comments/notify.ts` (`recipientsSql`);
- `mcp/views-files-tools.ts`;
- `v1/pages.ts`, `v1/databases.ts`, `v1/data-sources.ts`, `v1/file-uploads.ts`;
- `import/apply.ts:1784`, `import/lock.ts`;
- `export/routes.ts`;
- `pages/write.ts` (other sites), `pages/backlinks.ts` (the `pageAccess` part).

**Sites left to Tasks 6 and 7** (the guard's temporary allowlist):
- `search/search.ts`, `inbox/inbox.ts`, `pages/backlinks.ts:17-20`, `export/export.ts`, `export/csv-rows.ts`, `comments/agent.ts`, `mcp/tools.ts:392-397` (Task 6);
- `v1/blocks.ts` (Task 7; not a pattern hit: `levelFrom` without a grant).

- Create:
  - `shared/test/visibility-sites.test.ts`
  - `worker/test/row-access-routes.test.ts`
- Test (existing, kept green): `changes.test.ts`, `users.test.ts`, `row-moves.test.ts`, `previews.test.ts`, `purge.test.ts`, `pages-duplicate` / `database-duplicate` tests

**Interfaces:**
- Consumes: Task 2 helpers.
- Produces: no new names.

- [ ] **Step 1: Write the guard test** `visibility-sites.test.ts` (R27/F22, R6/F1).
  - **How it reads sources:** it globs `../../worker/src/**/*.ts` with `import.meta.glob` and `?raw`, as `web/test/i18n.test.ts` does.
  - **Patterns.** It fails on any of these outside `worker/src/acl/acl.ts`:
    - `acl_id IN \(SELECT acl_id FROM`
    - `\.acl_id = [a-z]+\.acl_id\)` (rank lookups by ACL: search.ts:252, mcp/tools.ts:394)
    - `p_acl IN \(SELECT` (inbox.ts:109-110)
    - `acl_id = sub\.acl` (same-ACL shortcuts in walks, F1)
    - `\+c\.acl_id = p\.acl_id OR` (csv-rows.ts:50, F1)
    - `JOIN \(\$\{myAclsSql\(`
    - `ON v\.acl_id = `
  - **Allowlist.** It is a literal `{ file, pattern, count, why }` array.
    - **Permanent entries:**
      - `pages/tree.ts` :128 and :171 (non-row pages);
      - `changes.ts` :164 (`dp`) and :171 (`lp`) (database pages);
      - `users/routes.ts:46` (an ACL-grant set, not a page set; D8 adds the `r:` arm beside it).
    - **Temporary block** "fixed by Task 6" (R9/F4): one entry per remaining site in `search/search.ts`, `inbox/inbox.ts`, `pages/backlinks.ts`, `export/export.ts`, `export/csv-rows.ts`, `comments/agent.ts` and `mcp/tools.ts`, with its count.
  - Expected: FAIL on the sites in this task's table.
- [ ] **Step 2: Write the failing route tests** (`row-access-routes.test.ts`). The fixture is Task 2's: M with `view` on D and `edit` on A through Sorumlu; G grant-only on A at `edit`.
  - **G reaches A through every Worker route that resolves a page:**
    - the room upgrade on A (`rooms/routes.ts`) with `write: true`;
    - `GOREV-<n>` of A through the address route;
    - a file uploaded to A (`/api/files/…`, with G's session and with G's token);
    - A's history list;
    - `PATCH /api/pages/A` title (Worker-served: `pages/write.ts` `patchPage`).

    For B, the same calls are 404 with `NOT_FOUND`, and the body names neither B nor D. `GET`/`PATCH /api/pages/A/properties` are DO-served and are tested in Task 4 (R9/F4).
  - **`revocation is immediate on every route`:**
    - Remove G from A's Sorumlu with one `rows` call. Every call above is 404 on the next request.
    - A room connection open on A is closed or downgraded by the next `checkRoomAccessMany`.
    - Signed file addresses issued before the removal are out of scope: they work until `exp` (≤ `SIGNED_FILE_MS`, 1 h, `files/signed.ts:17`), as for any ACL change (R21/F16).
  - **`moved out of the database, the row is 404 for G`** (R17/F12): `POST /api/pages/A/move` to a page by the owner, then G's `GET /api/pages/A` is 404.
  - **`the change log`:**
    - G's `/api/changes?since=0&rows=1` holds A's change rows with `page_id` A and no `ds` (the database stays hidden), and no row of B (missing, not blanked).
    - G's plain poll does the same.
    - An idle poll still reads 5 rows (`countingDb`).
  - **`a guest lists the people on a row they hold`:** G's `GET /api/users` includes M when M is on A's Sorumlu, and does not include a person who appears only on B.
  - **`a full grant cannot invite`:** G (full grant on A) lists invites or creates one for A and gets the route's refusal (`hasFullSql` stays ACL-only).
- [ ] **Step 3:** Rewrite each site in the table with the helper named there.
- [ ] **Step 4:** Run `npm test` (root). Expected: PASS, including `visibility-sites` with its temporary block.
- [ ] **Step 5: Document signed URLs in spec §7** (R21/F16): "Bir izin geri alındığında, daha önce verilmiş imzalı dosya adresi `exp`'e kadar (≤ 1 saat) çalışır; her ACL değişikliğinde olduğu gibi."
- [ ] **Step 6: Commit** `feat(acl): every Worker page-set query sees row grants; guard against raw ACL membership`.

---

### Task 4: The Workspace DO's `Visibility` keys by page

**Files:**
- Modify:
  - `worker/src/databases/query.ts`:
    - `Visibility` :123-307: `vouch` :167, `rank` :171, `missing` :176, `statement` :181, `take` :185, `know` :190, `load` :220, `visible` :281, `fingerprint` :291, `hidden` :304.
    - Every `vis.rank(…acl_id)`: :536, 553, 582, 627, 762, 1211, 1213, 1308, 1587, 1595, 1653, 1658, 1824, 1888, 2148.
    - The vouches :570, 600, 734, 1172 and the `known` parameters :565, 593.
    - The `aclsOf` callers :576, 605, 729, 758, 1136, 1206, 1529, 1584.
  - `worker/src/databases/cache.ts:544` (`aclsOf` → `scopeOf`)
  - `worker/src/databases/rows.ts`:
    - `Presenter` :103-114, `aclRanksStatement` :119, `ranksOf` :124, `AgentPresenter` :200-212, `present` :216-226;
    - `answerAcls` :327, :330;
    - `knownRanks` :351, `rowAclsOf` :358, `rowRanks` :369;
    - the vouches at :906 (`rowRanks` own), :981 (database), :1240 (row), and `knownRanks` callers :982, :1243.
  - `worker/src/databases/templates.ts:436-437` (template row vouch), `:657` (apply a template to an existing row: vouch and `knownRanks`) (R11/F6)
  - `worker/src/databases/moves.ts:186` (`rowRanks`), `:235-238` (`knownRanks`, `seen` merge, `present`)
  - `worker/src/databases/duplicate.ts:131`, `:345-348` (`aclRanksStatement` / `ranksOf`)
  - `worker/src/databases/workspace-do.ts:317-318` (the presenter wiring that carries `known`)
- Test:
  - `worker/test/row-access-do.test.ts` (new)
  - `query.test.ts`, `rows.test.ts`, `query-people-cost.test.ts` and the MCP SQL mode tests stay green unchanged

**Interfaces:**
- Consumes: `myAclsSql(uid, { databases })` (Task 2), the refs' `ar` column and `schema-ops.ts:347`'s `r:` entries (Task 3).
- Produces:
  - `type Scope = { acls: string[]; dbs: string[] }`.
  - `scopeOf(store, schema, rows, overrides?): Scope` in `cache.ts`. It replaces `aclsOf` (same parameters). `dbs` lists the cached databases holding the rows the answer shows or reads.
  - `aclRanksStatement(d1, by, acls: string[], dbs: string[] = []): D1PreparedStatement`. It returns the asked ACLs' ranks plus every `r:` entry of `by` in `dbs`.
  - `ranksOf(asked: Scope, result): { acls: Map<string, number>; grants: Map<string, number> }`. `grants` is keyed by row id. An asked database with no row gives an empty map, but the database counts as known.
  - `type Vouch = { kind: 'acl'; acl: string; rank: number } | { kind: 'page'; id: string; acl: string; rank: number }`.
    - `'acl'` is only for a rank computed without row grants: a database page's access, or `ar`.
    - `'page'` is for a subject row's `rankOnPageSql`.
  - `type Known = { acls: ReadonlyMap<string, number>; pages: ReadonlyMap<string, number> }`. It replaces `known: ReadonlyMap<string, number>` in `Presenter`, `AgentPresenter`, `present`, `presentAgent`, `presentRows`, `presentAgentRows` and the `workspace-do.ts:317-318` wiring.
  - `knownRanks(ranks, refs): Known` puts `ar` under the ACL and `r` under the page id.
  - `class Visibility`:
    - `vouch(v: Vouch)`;
    - `know(k: Known)`;
    - `rankOfPage(page: { id: string; acl_id: string }): number` (named so it does not clash with acl.ts's `rankOf`, R31/F26);
    - `missing(scope: Scope): Scope`;
    - `statement(d1, by, scope: Scope)`;
    - `take(asked: Scope, result)`;
    - `load(d1, by, scope: Scope, people?)`.

    `rank(acl)` becomes `private`, so the compiler lists every site.
  - `Visibility.fingerprint()` adds the `grants` and `pages` maps (sorted `id=rank`). The MCP SQL runner's table key (P7-R96) then changes when the reader's grants change, even when database versions do not (R11/F6).
  - `rowRanks(…)` returns `(row: { id: string; acl_id: string }) => number`.

- [ ] **Step 1: Write the failing tests** (`row-access-do.test.ts`):
  - **`a view-level member sees edit only on their own rows`:** M's `POST /api/databases/D/query` returns `level: 'edit'` on A and `'view'` on every other row.
  - **`a grant never raises the sibling rows in a write's answer`** (Review Focus 1):
    - M writes A's Durum. In the answer, A is `edit` and B, a relation target on A, is `view`.
    - G (grant-only) writes A's `Not`. The answer's relation to B is `{ hidden: 1 }`, and a rollup over it is `restricted`.
    - The same holds for an agent's row write through MCP (`update-page` with properties maps to `writeValues` with `agent`, answered by `presentAgentRows`).
  - **`applying a template to a granted row does not raise its siblings`** (R11/F6): G applies a template to A (`POST /api/pages/A/apply-template`). The answer shows B as `{ hidden: 1 }`.
  - **`knownRanks keeps ACL and page ranks apart`:** a write that references A and B (relation to both) as M. The answer's rank for B equals M's ACL rank.
  - **`relations and rollups count only the granted row`:** database E (G has `view` on E) relates to D's rows A and B. G's query of E shows:
    - A as a visible relation;
    - B as `{hidden: 1}`;
    - a count rollup of 1.
  - **`a grant-only guest reads the row through the DO`** (moved from Task 3, R9/F4):
    - G's `GET /api/pages/A/properties` returns A's values, `database: { id, title: null, schema (targets masked), layout }` and `level: 'edit'`.
    - `PATCH /api/pages/A/properties` writes A's `Not`.
    - B's `/properties` is 404.
  - **`the SQL mode table key changes when the reader's grant changes`** (R11/F6): the same MCP SQL query before and after G's grant on A changes level has different `Visibility.fingerprint()` values, and the second answer reflects the new level.
  - **`the DO reads only the reader's grants`** (R26/F21): with `countingDb`, a cold M query of D with 3,000 rows and 2 grants for M reads ≤ the pre-5b count + 3 × 2 rows.
- [ ] **Step 2:** Run `npm test -w worker -- row-access-do`. Expected: FAIL.
- [ ] **Step 3: Implement `Visibility`.**
  - `rankOfPage(p)` is `Math.max(this.ranks.get(p.acl_id) ?? 0, this.grants.get(p.id) ?? 0, this.pages.get(p.id) ?? 0)`.
  - `visible` and `hidden` use it.
  - A database whose grants are not loaded counts as "no grant". That is fail-closed: the tests catch under-showing.
  - **Convert every site.**
    - Database-level checks (:553, 1658, 1824, 1888, 2148) pass `{ id: db.id, acl_id: db.page.acl_id }`.
    - Row checks pass the row.
  - **Vouches:**
    - Row subjects become `{ kind: 'page', id: row.id, acl: row.acl_id, rank: access.r }`: `rows.ts:1240`, `templates.ts:436` (a template row carries no grant; `'page'` keeps one form), `templates.ts:657`.
    - Database subjects stay `kind: 'acl'`: `rows.ts:906`, `rows.ts:981`, `moves.ts:186/238`, `query.ts:734`, `query.ts:1172`. Assert `access.kind !== 'row'` before vouching an ACL.
  - `moves.ts:235-236` merges `seen` into `known.acls` for the ACL entries only.
- [ ] **Step 4:** Run `npm test -w worker`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(workspace-do): visibility by page with the reader's row grants; vouches split by kind`.

---

### Task 5: Setting `row_access` (schema ops, create, copies, restore, MCP)

**Files:**
- Modify:
  - `worker/src/databases/schema-ops.ts`: `add`, `update` (config merge at :855), `change_type` (config merge at :884) on people. Also the op's read batch (:340-369) and its write guard (:541).
  - `worker/src/databases/routes.ts:55` `createDatabase`
  - `worker/src/databases/duplicate.ts`, `worker/src/pages/duplicate.ts` (`DUPLICATE_ROWS_PER_HOUR` :85, budget check) and `worker/src/databases/versions.ts` (restore, :522) for the grant budget only (R15/F10). Their `row_access` copying needs no code (P5b-R4).
  - `shared/src/database/schema.ts`: `rowAccessChanged`, `rowAccessSpec`
  - `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md`
  - spec §4 (people config)
- Test:
  - `worker/test/row-access-config.test.ts` (new)
  - `worker/test/mcp.test.ts`
  - `shared/test/database-schema.test.ts`

**Interfaces:**
- Consumes: `PeopleConfig.row_access` (Task 1); `rankOnPageSql` (Task 2); the `rankOf` level index from `acl.ts`. This is not the DO's `Visibility.rankOfPage` (R31/F26).
- Produces:
  - `rowAccessChanged(before: Schema, after: Schema): boolean` (in `shared/src/database/schema.ts`). It is true for any surviving people property whose `row_access` differs, or for a people property with `row_access` set that is new in `after`. Properties that are deleted or retyped away from people are ignored (P5b-R3).
  - `rowAccessSpec(schema: Schema): [string, GrantLevel][] | null`. It is the TypeScript twin of 0036's spec expression, and a test pins that they agree.
  - `ROW_ACCESS_MAX_GRANTS = 5000` (O; ≤ 10,000 writes) and `rowAccessPairsStatement(d1, dbId: string, spec: string)` (in `schema-ops.ts`). The statement is one `SELECT COUNT(*)` over the database's rows × `json_each(spec)` × the listed people: an upper bound of the pairs the spec grants.
  - **`keepRowAccess` is not built** (P5b-R4, R7/F2, R28/F23).

- [ ] **Step 1: Write the failing tests:**
  - **`setting row_access needs full`:**
    - An `edit` member's `update { config: { row_access: 'edit' } }` returns 403 `forbidden` and writes nothing (`schema_version` unchanged).
    - The `full` owner's update succeeds.
    - `add` and `change_type` to people with `row_access` behave the same.
    - An `edit` member may change `limit` or `notify` on a property with `row_access` set. The merge at :855 keeps `row_access`, and `rowAccessChanged` is false.
  - **`deleting or retyping needs only edit`** (P5b-R3): an `edit` member deletes Sorumlu and every grant is gone.
  - **`create with row_access needs full on the new database`:** `POST /api/databases` with an initial people `row_access` under a parent where the creator has `edit` returns 403. Under `full`, 201.
  - **`an edit member's database duplicate keeps row_access and its rows have grants`** (P5b-R4, R7/F2):
    - The copy's Sorumlu has the source's `row_access`.
    - Its rows' grants equal the source rows' for the same people.
    - The page duplicate of a page holding an inline database does the same.
  - **`an edit member's restore applies the version's row_access`:**
    - Restore a version whose Sorumlu had `row_access: null`: the grants go.
    - Restore one with `'view'`: the grants come back at `view`.
  - **`granting more than ROW_ACCESS_MAX_GRANTS is refused`** (R15/F10):
    - Use a database whose rows list 5,001 (row, person) pairs (raw-SQL seeded).
    - The owner's `update { config: { row_access: 'view' } }` returns 413 `too_many_steps` with `{ steps: 5001, max: 5000 }` and writes nothing.
    - A duplicate of that database with a spec counts the pairs against `DUPLICATE_ROWS_PER_HOUR`.
    - A restore that would apply such a spec is refused like the schema op.
  - **`rowAccessSpec agrees with the stored row_access_spec`** for three schemas (none, one, two people properties).
  - **MCP:** `update-database` and `create-database` with `row_access` follow the same refusals (`mcp.test.ts`: permissions, hidden pages, rows read).
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - **Schema ops.** When `rowAccessChanged(old, next)`:
    - Require rank 5 on the database in the op's existing access read (`schema-ops.ts:369`).
    - Guard the write in SQL with `rankOnPageSql('g', '?2') >= 5`, next to the :541 guard.
    - Add `rowAccessPairsStatement` with `rowAccessSpec(next)` to the op's read batch. Above `ROW_ACCESS_MAX_GRANTS`, refuse with `too_many_steps { steps, max }` and status 413, as R15/F10 rules. (Its other use, `mcp/tools.ts:1216`, answers 400; the controller confirms the status at dispatch, and the test follows that ruling.)
  - **Create** checks the parent's rank. A new database has no rows, so its pair count is 0.
  - **Duplicates** (database and page): when the source schema has a spec, add 2 × the source's pair count to the rows the copy is checked against `DUPLICATE_ROWS_PER_HOUR` before it runs. `countWrites` already charges the trigger writes after it.
  - **Restore:** when the version's schema has a spec, count its pairs over the restored rows and apply the `ROW_ACCESS_MAX_GRANTS` refusal (a restore has no hourly row budget).
  - **Docs.** Document `row_access` in the three MCP/agent docs: the people config field, the levels, that `full` is needed to set it, that copies keep it, and the cap.
  - **Spec §4.** People config: `row_access`, D4–D6, the cap.
- [ ] **Step 4:** Run `npm test`. Expected: PASS. Run `claude plugin validate integrations/claude-plugin`.
- [ ] **Step 5: Commit** `feat(databases): row_access config on people properties (full to set; copies and restores keep it; grant cap)`.

---

### Task 6: Plan 6 readers — search, Inbox, backlinks, export, comments, MCP levels

**Files:**
- Create: `worker/migrations/0039_row_access_search.sql` (the next free number at this task's dispatch, R24/F19)
- Modify:
  - `worker/src/search/search.ts`:
    - `liveVisibleSql` :80-81
    - `searchAclSql` :125-128 (`search.test.ts:227` pins the stored column to it)
    - the MCP `level` :252
    - the `in` walk's `own` :321-323 and `sub` :324-330
    - `listRecent` :479
    - `ACL_CLAUSE` :144 is unchanged
  - `worker/src/inbox/inbox.ts`: `VISIBLE` :33-36, `can_reply` :109-110 (and the `p_acl` column at :160), the parent `pv` :167-168
  - `worker/src/pages/backlinks.ts`: `VISIBLE_LINKS` :17-20
  - `worker/src/export/export.ts`: `walkSql` :49-54, `planSql` :63-71, `rowsPlanSql` :79-88, `PAGES_SQL` :126-137, `VISIBLE_SQL` :143-145 (and so `VISIBLE_NO_TEMPLATES_SQL` :151)
  - `worker/src/export/csv-rows.ts:44-52` `rowFlagsSql`
  - `worker/src/comments/agent.ts`: `COMMENTS_VISIBLE` :73-74 (used by `COMMENT_ROWS` :84-97), `visiblePagesStmt` :157-162 (search snippets `search/snippets.ts:31`, comment references :171, :363)
  - `worker/src/mcp/tools.ts:384-397` `visibleChildrenSql` (level :394, set :397)
  - `shared/test/visibility-sites.test.ts` (delete the "fixed by Task 6" entries)
- Test:
  - `worker/test/row-access-collab.test.ts` (new)
  - `worker/test/search.test.ts` (the `searchAclSql` pin stays green)

**Interfaces:**
- Consumes: `pageSeenSql`, `pageRankInSql`, `myAclsSql` (Task 2); `pages.row_granted` (Task 1).
- Produces:
  - `searchAclSql(templates)` gives `CASE WHEN trashed_at IS NULL AND template = 0 AND under_template = 0 THEN replace(replace(acl_id, ':', ''), '-', '') || CASE WHEN kind = 'row' AND row_granted = 1 THEN ' r' || replace(id, '-', '') ELSE '' END END`. It is NULL while trashed or template content, as 0026.
  - The export and search walks carry a `via_acl` column (R6/F1).

- [ ] **Step 1: Write the failing tests.** These are the carried Plan 6 tests (P6-R7, notes "Carry from Plan 6 pre-flight") plus Review Focus 2, 3 and 6:
  - **`a person-property grant lets that person read the row`:**
    - G's `GET /api/search?q=<A's title word>` finds A, and MCP `search` finds A.
    - A search scoped `in` D is 404.
    - A search for B's title returns nothing (not a masked hit), and the result count does not include B.
  - **`MCP search and children show the grant level`** (R13/F8):
    - M (ACL `view`, `edit` grant on A): MCP `search` and the children listing (`visibleChildrenSql`) give `edit` on A and `view` on B.
    - G gets its grant level on A.
  - **`removed from the property, the row leaves search and Inbox`:**
    - M mentions G in a comment on A, and G's Inbox shows it.
    - Remove G from Sorumlu. G's Inbox list and unread count drop the item, and `markRead` on it is a no-op.
    - Search no longer finds A: `row_granted` flips to 0 and the FTS row is re-indexed.
  - **`comments and notifications respect it`:**
    - G may comment on A only at `comment` or above. With `view` it gets 403.
    - Comment recipients (`recipientsSql`) include G while granted and exclude G after removal.
    - An `assigned` notice for G is written in the same write that grants (`rows.ts:1585`).
    - No notification ever carries B's title to G.
    - `can_reply` is true for G on A's thread at `comment` and false at `view`.
  - **`/v1 and MCP comments of A for G; none of B`** (R13/F8): `GET /v1/comments?block_id=A` with G's token and MCP `get-comments` on A list A's comments. On B they answer as for an unknown id.
  - **`a search snippet naming A shows A's title to G`** (R13/F8): a page P that G sees mentions A and B. G's search snippet of P names A and masks B.
  - **`backlinks and export`:**
    - A page P (visible to G) links to A and to B. G's backlinks of A list P.
    - A link from B to A is absent for G.
    - G's export of A needs `full`: a `full` grant passes and `edit` is 403. The export contains A only.
  - **`G's export plan from A and from roots [A] lists nothing below A; A's CSV row has has_pages false when every sub-page is under D's ACL`** (R6/F1):
    - A has sub-pages that inherit D's ACL.
    - `POST /api/export/plan` with `root: A` and with `roots: [A]` lists no id or title below A.
    - The CSV row flags give `has_pages: false`.
    - A member who sees D by ACL still gets them.
  - **`the in walk does not descend from a granted row`:** G's search `in: [A]` finds A's own text and nothing from its sub-pages.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Write `0039_row_access_search.sql`.** Follow 0026's shape **without `'rebuild'`** (R16/F11):
  1. Re-index only the rows the new expression changes. Before the drop, for every `kind = 'row' AND row_granted = 1` page, issue the FTS `'delete'` with the old value (`… , search_acl) SELECT 'delete', rid, …, search_acl FROM pages WHERE …`).
  2. `DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;`
  3. `ALTER TABLE pages DROP COLUMN search_acl;` then re-add it as `VIRTUAL` with the expression above.
  4. Recreate `pages_fts_ai` and `pages_fts_ad` as 0026 has them. `pages_fts_au`'s `UPDATE OF` list gains `kind, row_granted` (R17/F12).
  5. Insert the new values for the same rows.

  Header comment:
  - In production no row has a grant when this runs (5b ships both migrations together), so steps 1 and 5 touch nothing and no stored `search_acl` value changes.
  - Dev and e2e D1s that granted rows after 0036 are re-indexed by steps 1 and 5.
  - Task 9 Step 0 measures this on a production copy (P5b-R5).
- [ ] **Step 4: Implement the readers.**
  - **`searchAclSql`** is the expression above, and `ACL_CLAUSE` needs no change.
  - **`liveVisibleSql`** uses `pageSeenSql(a, 'my_acl')`, with the `+` from `walk` on both arms.
  - **search.ts:252 level** is `levelOfRankSql(pageRankInSql('p', 'my_acl'))`, keeping `'view'` as the floor of a visible page.
  - **`listRecent` (:479)** uses `myAclsSql(…, 'none')`, since it never lists rows.
  - **The `in` walk (R6/F1).** `sub` gains `via_acl`:
    - A root is `via_acl = 1` when `+r.acl_id IN (SELECT acl_id FROM my_acl)`, and 0 when seen only through `r:`.
    - The same-ACL step (`c.acl_id = sub.acl AND c.parent_id = sub.id`) is taken only `WHERE sub.via_acl = 1`, and its children get `via_acl = 1`.
    - `own` (children with their own `c:` ACL, `via_acl = 1`) also takes the `r:` entries of `my_acl` whose row's parent is in `sub` (`via_acl = 0`). So a granted row inside a walked subtree is found, and nothing under it is.
  - **Inbox:** `VISIBLE` uses `pageSeenSql('p', 'my_acl')`. The inner select adds `${pageRankInSql('p', 'my_acl')} AS p_rank`, and `can_reply` tests `k.p_rank >= 2` and `k.p_rank >= 4`. `pv` uses `pageSeenSql('pv', 'my_acl')`.
  - **Backlinks:** `VISIBLE_LINKS` uses `pageSeenSql('f', 'my_acl')`.
  - **Export, the walks (R6/F1).**
    - `sub` in `planSql`/`rowsPlanSql` carries `via_acl`.
    - The root's value is `+p.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${minRank})`.
    - `rowsPlanSql`'s root filter becomes `${pageRankInSql('r', 'vis')} >= ${rank}`.
    - `walkSql`'s child test becomes `((sub.via_acl = 1 AND +c.acl_id = sub.acl_id) OR +c.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${minRank}))`, with `via_acl = 1` for every child. The walk never enters a database, so no child is reached through `r:`.
  - **`rowFlagsSql`'s `has_pages`** becomes `((+c.acl_id = p.acl_id AND +p.acl_id IN (SELECT acl_id FROM vis WHERE r >= rank)) OR +c.acl_id IN (SELECT acl_id FROM vis WHERE r >= rank))`.
  - **Export sets:** `PAGES_SQL` and `VISIBLE_SQL` use `pageSeenSql('p', 'vis')`. The guest's `r >= 5` uses `pageRankInSql`.
  - **`comments/agent.ts`:** `COMMENTS_VISIBLE` and `visiblePagesStmt` use `pageSeenSql('p', 'my_acl')`.
  - **`mcp/tools.ts` `visibleChildrenSql`:** the level (:394) uses `pageRankInSql('c', 'my_acl')` and the set (:397) uses `pageSeenSql('c', 'my_acl')`.
  - **Guard allowlist.** Delete the "fixed by Task 6" entries from `visibility-sites.test.ts`. The walk shortcuts that remain (`acl_id = sub.acl` in `export.ts` and `search.ts`, `+c.acl_id = p.acl_id` in `csv-rows.ts`) move to permanent entries whose `why` is "gated by via_acl (F1)".
- [ ] **Step 5:** Run `npm test`. Expected: PASS. The Task 3 guard stays green with no temporary entry left.
- [ ] **Step 6: Commit** `feat(search,inbox,export,comments): row grants through the r: token, pageSeenSql and via_acl walks (0039)`.

---

### Task 7: Plan 7 readers — `/v1` blocks, regression checks, the row-access census

**Files:**
- Modify:
  - `worker/src/v1/blocks.ts`: `locateStmt` :55-71, `located` :82-92 (R12/F7)
  - `shared/test/visibility-sites.test.ts`: final allowlist review
- Create: `worker/test/row-access-census.test.ts` (R29/F24), modeled on `worker/test/template-census.test.ts`
- Test:
  - `worker/test/row-access-v1.test.ts` (new)
  - `worker/test/v1-blocks.test.ts` (kept green)

**Interfaces:**
- Consumes: Tasks 2–6; `levelFrom(…, rowGrant)` (Task 2).
- Produces: none.

- [ ] **Step 1: Write the failing tests:**
  - **`a grant-only token reads and, with edit, appends A's blocks; B's blocks are block_not_found`** (R12/F7):
    - G's token reads `GET /v1/blocks/A/children` and, with an `edit` grant, does `PATCH /v1/blocks/A/children`.
    - With a `view` grant the append is 403 (`/v1`'s answer for `forbidden`).
    - B's blocks are 404 `block_not_found`.
  - **`a token acts with its user's row grants`:**
    - G's token gets 200 with properties on `GET /v1/pages/A`.
    - `GET /v1/pages/B`, `/v1/databases/D` and `POST /v1/data_sources/<D>/query` are 404 `object_not_found` (Plan 7's not-found shape).
    - A's `parent` is the inaccessible-database shape (P7-R12), with no title.
  - **`relations and people through /v1 mask as the DO does`:** E's row relating to A and B, read by G's token. A is listed, and B is masked per Plan 7's mask, with no id.
  - **Regression only** (R28/F23). These pass already and stay as guards:
    - **`/v1 does not expose row_access`:** an owner token's data source schema has a people property shaped `{}` (`shared/src/notion/properties.ts`). A `PATCH` of that people property's name through `/v1/data_sources` leaves `row_access` set (read back through `/api`): `update`/`change_type` merge config (`schema-ops.ts:855, 884`).
    - **`a template row listing a guest stays 404 on /api, /v1 and MCP`:** a template of D with Sorumlu = G. G gets 404 on every route (`pageAccess` hides templates from tokens, P7-R68), and `row_access` has no grant for it.
  - **`row-access-census`** (R29/F24). For every `/v1` route, every MCP tool, and every `/api` GET that takes a page id, the census calls it as grant-only G:
    - On B and on D, the call answers exactly as for an unknown id (same status, same code, no id or title in the body).
    - On A, the call does not answer 404 where G's level allows it.

    The route and tool lists come from the same sources `template-census.test.ts` uses, so a new route fails the census until it is listed.
- [ ] **Step 2:** Run it. Expected: FAIL on the blocks and census cases. The regression cases pass.
- [ ] **Step 3: Implement it.**
  - `locateStmt` adds `(SELECT level FROM row_access WHERE page_id = p.id AND user_id = ?2) AS row_grant`.
  - `located` passes it to `levelFrom(row, me, grants, principals, row.row_grant)`. `row` already carries `kind`, `template` and `under_template`.
  - The import cap stays where it is: writes call `requireNotImported`.
  - There is no "strip / merge / `readAccess`" step and no `keepRowAccess` (R28/F23).
- [ ] **Step 4: Review the final allowlist** of `visibility-sites.test.ts`. It must hold only the permanent entries:
  - `tree.ts` ×2;
  - `changes.ts` ×2;
  - `users/routes.ts:46`;
  - the `via_acl`-gated walk shortcuts from Task 6.

  Each entry has its count and why.
- [ ] **Step 5:** Run `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(v1): row grants reach /v1 blocks through levelFrom; row-access census`.

---

### Task 8: Web — "Satır erişimi" in the property menu, the share menu line, e2e and Sweep

**Files:**
- Modify:
  - `worker/src/acl/share.ts`: `inheritedFrom` :13-18, `shareState` :35-58
  - `web/src/api.ts:128` (`ShareState.row_access`)
  - `web/src/database/PropertyMenu.tsx` (people section)
  - `web/src/share/ShareMenu.tsx`
  - `web/src/i18n/tr.ts`, `en.ts`
  - `e2e/sweep/seed.setup.ts`, `e2e/sweep/screens.ts`
  - `web/test/contrast-lib.ts` (only if a new pair appears)
- Create: `e2e/database-row-access.spec.ts`
- Test:
  - `worker/test/share.test.ts` (row page cases)
  - `web/test/property-menu.test.ts`

**Interfaces:**
- Consumes: `PageAccess.rowGrant`, `PageAccess.aclLevel` (Task 2), `PeopleConfig.row_access` (Task 1), schema ops (Task 5).
- Produces:
  - `ShareState.row_access?: { property: string; level: GrantLevel }[]`. It is present on a row page whose database has people properties with `row_access`, in schema order. It is shown to anyone who sees the page; a grant-only reader learns property names they already see on the row page.
  - **`shareState` for a reader whose ACL level is `none`** (grant-only, R10/F5):
    - `inherited_from: null`;
    - `grants` holds only the caller's own entries (none from the database's ACL);
    - `custom` and `row_access` as usual;
    - never the `full` branch (`teamspace`, `owner`, `pending`).
  - **For every reader**, the `full` branch is gated on `access.aclLevel === 'full'`, not on a grant (D10).

- [ ] **Step 1: Write the failing tests:**
  - **Worker `share.test.ts`, `share state lists the row access properties`:**
    - The owner and G on A get `row_access: [{ property: 'Sorumlu', level: 'edit' }]`.
    - On a non-row page the key is absent.
  - **Worker `share.test.ts`, `share state of a grant-only reader names no teamspace, page or grant`** (R10/F5):
    - G with a `full` grant on A gets `inherited_from: null`, `grants: []` and no `teamspace`, `owner` or `pending` key.
    - The same holds when D has its own permissions (`c:`), where today `inherited_from` would name D.
  - **Worker `share.test.ts`, `a full grant cannot share, move or trash the row`** (R10/F5):
    - G's grant change on A (share), `POST /api/pages/A/move` and `DELETE /api/pages/A` are refused as the routes answer for a reader below `full` (403, or 404 where the route hides), and A is unchanged.
    - G cannot add `u:<self>` to A's sub-pages through sharing.
  - **Web `property-menu.test.ts`, `row access select is shown to full only`:**
    - With `info.level === 'full'` the people section shows "Satır erişimi" with the levels and "Yok".
    - Choosing "Düzenleyebilir" sends `{ op: 'update', id, config: { row_access: 'edit' } }` through `apply`.
    - With `edit` the control is absent.
- [ ] **Step 2:** Run `npm test -w worker -- share` and `npm test -w web`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - `shareState` reads the row's database schema in the same `pageAccess` batch (one extra statement, row pages only).
  - It applies the grant-only rule above, and gates its `full` branch on `aclLevel`.
  - Copy:
    - `database.rowAccess` "Satır erişimi" | "Row access" (N)
    - `database.rowAccessHint` "Bu alandaki kişilere satır sayfasında erişim ver" | "Give people in this property access to the page" (O)
    - `database.rowAccessNone` "Yok" | "None"
    - `share.rowAccessFrom` "“{property}” alanındaki kişiler" | "People in “{property}”" (O), followed by `m.levels[level]`
  - Levels use the existing `levels` labels. The share line is read-only and links nowhere.
- [ ] **Step 4: Write `e2e/database-row-access.spec.ts`:**
  - The owner sets Sorumlu row access to "Düzenleyebilir".
  - A member with `view` on the database edits the Durum of a row assigned to them, and cannot edit another row's (the cell is read-only).
  - After the owner removes them from Sorumlu, the member's cells are read-only again within 2 s.
  - A guest assigned to a row opens it by link and sees the row page:
    - the breadcrumb shows no database title;
    - the share menu shows no teamspace or "inherited from" line;
    - opening the database URL shows the not-found page.
- [ ] **Step 5: Add the Sweep screens.** `property-row-access` is the Sorumlu menu with the select open; `share-row-access` is the share menu on the seed task row. The seed sets Sorumlu `row_access: 'edit'`.
- [ ] **Step 6:** Run `npm run build -w web && npx playwright test --project database` and `SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(web): row access in the people property menu and the share menu; grant-only share state`.

---

### Task 9: Rehearsal, measured costs, spec §12 and the parity rows

**Files:**
- Modify:
  - `worker/test/quota.test.ts`
  - `docs/superpowers/specs/2026-11-29-ernation-design.md` §12
  - `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md`: §2.10 Kişi row (Plan column → 5b, done) and §5
  - `.superpowers/sdd/HANDOFF-local.md` (the controller's local file, Plan 9 carry; not committed)
- Test: `worker/test/quota.test.ts`; `worker/test/planner-audit.test.ts` if Plan 8 Task 11 has merged

- [ ] **Step 0: Rehearse 0036 and 0039 on a production copy** (P5b-R5, R16/F11). Use the P6-R54 recipe in `HANDOFF-local.md` (on Plan 8's full rehearsal D1 when it exists):
  - Export production table by table (`--table X --no-schema`); FTS5 blocks a full export.
  - Apply the migrations live in production to a local D1 (`--persist-to`) and load the data.
  - Apply 0036, then 0039.
  - Record the rows written by each statement. This includes the `search_acl` DROP/ADD COLUMN: whether D1 counts a table rewrite is what this measures.
  - Run `INSERT INTO pages_fts (pages_fts) VALUES ('integrity-check')` and `PRAGMA foreign_key_check`.
  - Record the size before and after.
  - Delete the export afterwards.
  - Expected: the FTS re-index touches 0 rows, because no row has a grant. If the total rows written exceed 10,000 (10 % of the daily 100,000, P8-R6), stop and report to the controller before deploy.
- [ ] **Step 1: Write the quota tests** on the existing quota fixture plus one database of 500 rows, where a member holds 300 grants and a guest 50 (R26/F21, R14/F9, R15/F10):
  - The idle `/api/changes` poll reads `toBe(5)`.
  - `/api/tree` for the member reads exactly what it reads without grants (assert equality with the same fixture before `row_access_spec` is set).
  - `pageAccess` on a granted row reads ≤ (the same call on an ungranted row) + 1.
  - Search as the member reads ≤ (without grants) + 3 × 300.
  - The Inbox count and list for the member read ≤ (without grants) + 3 × 300.
  - The guest's `GET /api/users` and a people lookup read ≤ (without grants) + 3 × 50.
  - The export plan of a page holding the database reads ≤ (without grants) + 3 × 300.
  - An MCP SQL query of the database reads ≤ (without grants) + 3 × 300.
  - A cell edit of a non-people value on a granted row writes the same rows as without `row_access_spec`.
  - A Sorumlu edit that adds one person writes ≤ (the same edit without spec) + 3 (grant, index entry, `row_granted`). Record the number.
  - Turning `row_access` on for the 500-row database writes ≤ 2 × (grants created) + (rows flipped) + 2. Record the number and the cap (`ROW_ACCESS_MAX_GRANTS`).
  - A 1,000-row bulk trash, a 3,000-row value write and a 1,000-row import each read ≤ their pre-5b count + the Task 1 trigger reads. Record the numbers.
- [ ] **Step 2: Run them and fix any site that exceeds its bound.**
  - Run `npm test -w worker -- quota`.
  - Fix any site that exceeds its bound in the task that owns it: amend that task's code here, citing the task.
  - If Plan 8 Task 11's `planner-audit.test.ts` has merged, run it on the rehearsal D1 with `pageSeenSql` in the walks (R30/F25). Otherwise add a line to Plan 8 Task 11's dispatch notes: "audit 5b's `pageSeenSql` arms in export, search `in`, duplicates and `subPagesStatement`".
- [ ] **Step 3: Record the numbers and update the parity rows.**
  - Record the measured numbers in spec §12, in a "Plan 5b satır erişimi" table in the same format as the R23 table:
    - Step 0's rehearsal rows;
    - Task 1's re-baselined trigger reads;
    - Step 1's numbers.
  - Mark the parity row §2.10 Kişi as done in 5b.
  - Keep §5's "plan şartı" line (unverified), and add: "Notion'da satır erişimiyle verilen 'Tam erişim'in paylaşma/taşıma hakkı doğrulanmadı; ErNation'da bu haklar yalnız ACL'den gelir" (R10/F5).
- [ ] **Step 4: Carry to Plan 9 (controller, R25/F20).** Add to `HANDOFF-local.md`'s Plan 9 carry:
  - If 0037/0038 are applied before 5b ships, 0036 is applied after them (harmless: independent columns).
  - Plan 9's P9-R17 manifest and restore use applied migration names, not ranges.
  - `row_access`, `databases.row_access_spec` and `pages.row_granted` are DERIVED (P9-R22): they are not copied but rebuilt by the triggers when pages and databases are restored. Copying them would collide with trigger-inserted rows.
  - Plan 9's migration numbers move by P9-R5 (+2 for 0036 and 0039).
- [ ] **Step 5:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `docs(spec): row access costs (§12), rehearsal and parity`.

---

## Self-review notes

- **Notes coverage:**
  - Every writer in the notes is covered by the Task 1 triggers, with a test each: values, moves (including page↔row), forms, conversions, creation, restore, duplicates, schema ops.
  - Every carried worker test is in Task 1, 2, 3, 4, 5, 6 or 9. F2's sites are split by who serves them: room, address, files, history and the Worker `PATCH` are in Task 3; `/properties` is in Task 4. The MCP `fetch` is in the Task 7 census, and the Plan 6 carry is in Task 6.
  - The e2e is in Task 8. Purge is the `row_access_ad` trigger and signup reject is the `users` trigger.
  - The notes' open questions are answered by D1/D7 (change log: yes, via `pageSeenSql`) and Task 4 (masking counts granted rows: they are visible).
- **Inventory:** the 46 files of the `e1aa419` grep each appear in exactly one task's file list or under Task 3's "inherit". The guard test pins the set forms, and the row-access census pins the routes.
- **Pre-flight coverage:** P5b-R6…R31 (F1–F26) each land in the task named in "Changes after pre-flight" above.

## Rulings

These were open questions Q1–Q5. They are ruled in the ledger (`.superpowers/sdd/2026-12-02-ernation-05b-row-access/progress.md`):

- **P5b-R1 (D3):** a row-access grant in an unshared private database grants nobody until the owner shares it (spec §7). Cost if wrong: the owner must share first.
- **P5b-R2 (D4):** editing a granted people value needs content-edit access, as in Notion. Cost if wrong: an editor can grant up to the property's level.
- **P5b-R3 (D5):** deleting or retyping the property needs edit access (it only removes access); setting or changing the level needs full access.
- **P5b-R4 (D6):** a copy or restore by an edit-level member keeps the row-access setting (Notion parity; the named people already see the source rows). Cost if wrong: a copy shares rows with the same people as its source.
- **P5b-R5 (D9):** migration 0036's search part is rehearsed on a production copy before deploy and measured against the 100k writes/day limit, as 0019 was. Task 9 Step 0. With R16/F11 there is no rebuild, so the rehearsal confirms a near-zero cost.
- **P5b-R6…R31:** the pre-flight's proposed rulings F1–F26, accepted as written (F11: option A, `pages.row_granted`).
