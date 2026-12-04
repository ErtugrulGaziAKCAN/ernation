# ErNation Plan 6 — Yorumlar, arama, şablonlar, içe-dışa aktarma Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-01-ernation-06-collab-search-io.md`. Execution method: **subagent-driven** (Tasks 1, 3 and 6 fix server interfaces that the UI tasks consume; a shipped mistake in search visibility or notification recipients leaks private content).

**Starts after Plan 5 merges (F30).** Plan 6 branches from `main` only after every Plan 5 task (including Tasks 6, 8, 9, 10, 12, 13 and 14: board/gallery/calendar "+", forms, the peek and `layoutSections`, the `database` block, `importRows`) and PR #8 (`fix-sidebar-tabs-trash`: `0021_purged_rows.sql`, `purgeStatements`, `TabPicker`) are merged into `main`. At each task's dispatch the controller re-checks section 3 of `.superpowers/sdd/plan6-preflight.md` against `main` and follows the code where a name moved. Rulings: P6-R1…R8 and the pre-flight rulings P6-R9…R57 (F1–F49) in `.superpowers/sdd/plan6-rulings.md`; P6-R7 is withdrawn (F4).

**Goal:** People find anything they can see with ⌘P/⌘K (titles, bodies, row values, filters, sorts); comment on text, blocks, pages, rows and properties with threads, replies, reactions, mentions and files; receive mentions, replies, assignments and page shares in a grouped Inbox with a live badge and desktop notifications; see backlinks; create database rows from templates; insert template blocks with a button; and move pages and databases in and out as Markdown and CSV — inside the free plan.

**Scope decision (stated up front).** Spec §16 lists Plan 6 as "Yorumlar, bahsetme, Gelen Kutusu, arama, geri bağlantılar, şablonlar, içe-dışa aktarma", and the Aşama 1 list says "Markdown/CSV içe-dışa aktarma". So:
- **Import/export:** this plan does Markdown page export (with sub-pages and files, as a ZIP), CSV database export, Markdown/text import and CSV import (as a new database, or appended to an existing one). Parity §2.19's rows still say Plan 8 (these rows) and Plan 9 (the whole workspace). This plan follows spec §16 for the rows above. The whole-workspace export stays with Plan 9's backup archive (spec §13). HTML/PDF export, printing and ZIP/Word/HTML import stay Aşama 2. Notion data comes in through Plan 8's `/api/import`, so this plan never uses that name.
- **Templates:** this plan has two kinds, with rulings in `.superpowers/sdd/plan6-rulings.md`.
  - Database templates (parity §2.15, moved here by P5-R2): values, body and sub-pages; a default for the database or for one view; relation presets; edit, duplicate and delete.
  - **P6-R2:** page templates come as Notion's "Düğme" / "Button" block with its "Blok ekle" / "Insert blocks" action (Task 11). This overrides parity §2.15's Aşama 2 placement of "Buton bloğu" for this one action.
  - The other button actions (add a page, edit pages, confirm, open a URL, notify, variables), the template gallery ("Şablon seçici") and "Yeni sayfada şablon seçimi" stay Aşama 2. So the sidebar "Şablonlar" item stays hidden.
- **Desktop notifications** (parity §2.16, Plan 2; P6-R3): Plan 2 only granted the permission, so this plan builds them.
- Other rulings folded in: **P6-R1** (import/export scope above; parity rows at Go-live), **P6-R4** (0023 rebuilds the comment and notification tables; spec §4 in Task 3; amended by F5), **P6-R5** (the CJK 2-character rule; spec §12 in Task 1), **P6-R6** ("aramadan gizleme" is a parity note only) and **P6-R8** (⌘K is link when the editor has a text selection, otherwise search). **P6-R7 is withdrawn (F4):** Plan 5 Task 11's row grant moved to Plan 5b (P5-R9) and does not exist; Plan 6 uses `myAclsSql`/`rankOnPageSql` unchanged and has no row-access test.
- **API and MCP:** the MCP and REST comment and search APIs are Plan 7 (parity §2.20). This plan adds no MCP tool. MCP `search` moves onto the shared search module, and its title-only results and output shape do not change (F16). Thread writes, `/api/inbox*`, import, export and template writes need the web session (F26); Plan 7 opens them to access tokens with connection attribution.

**Architecture:**
- **Search:** one module, `worker/src/search/search.ts`, serves REST `POST /api/search` and MCP `search`. FTS5 gets a third column, `search_props`: folded text values of database rows, written by the `Workspace` DO. Visibility, scan order and "stop at the limit" are those of today's MCP search (`myAclsSql`, unchanged; F4). D1 builds the JSON in either shape, REST or MCP (F16). Page bodies are indexed through `blocksToSearchText`, which leaves out page-reference labels, so a hidden page's title is never matched or shown (F1).
- **Backfill (F17, F18):** one resumable `Workspace.backfill()` job rewrites every page's `content_text`/`search_body` (F1), fills rows' `search_props`, and (from Task 6) writes the baseline `page_links`. It reads in ≤ 4 MB batches, keeps its next time under `BACKFILL_AT_KEY` as one more input to the DO's single alarm (`schedule()`), starts at the first Workspace DO wake after the migration, and ends with `meta.backfill = 'done'`. Reads never write.
- **Comments:** threads live where BlockNote keeps them: a `threads` Y.Map in the page room's Yjs document (spec §3, "yorum dizileri"). The web app runs BlockNote's `CommentsExtension` with our `YjsThreadStoreBase` subclass. Every write is a REST call to `/api/pages/:id/threads…`, which makes one `PageRoom.threadOp` RPC. The room writes the D1 copy (`comment_threads`, `comments`) and the notifications in one batch, then applies the Yjs change, and open editors get it live. D1 is the source of truth: a retried op applies the missing Yjs half (F23). Sockets at `view` and `comment` level stay read-only (Plan 3), and the room refuses any socket update that touches the `threads` root, so `threadOp` is its only writer (F2).
- **Notifications:** rows in D1 `notifications`, written in the batch of the event that causes them: a comment (room RPC), a body mention or link (the room's D1 flush, which also keeps `page_links` for backlinks), a people-property assignment (Workspace DO), a share (`putShare`, kind `share`, F45). Each insert bumps `users.inbox_seq`. The existing `/api/changes` poll returns it from the session row, so the idle poll stays at 5 rows read.
- **Templates:** a template is a row page with `pages.template = 1`. It stays in the DO cache as a row with `template: true`, and every row consumer filters it out (F10): queries, counts, calculations, groups, search, relation partner lists, rollups, unique IDs, MCP lists, export and import. Schema ops convert its values like any row's. The DO creates rows from a template through the `createRows` path, and counts a use as a duplicate only when it copies sub-pages or files (F12).
- **Import/export:** the browser does it. It builds ZIP and CSV with our own code in `shared/src/io`, reads page bodies in ≤ 1.5 MB chunks and database rows in 1,000-row CSV pages (built by the DO from `runQuery`'s masked rows, F9), and writes in ≤ 200,000-character content writes and Plan 5's import calls (≤ 200 rows, ≤ 60 KB, `IMPORT_ROWS_PER_HOUR`; F6). A running job holds the leave guard (F29).

**Tech Stack:** Existing only. Hono 4.13.18, D1 (FTS5), Durable Objects, `@cloudflare/vitest-pool-workers` 0.23.0, vitest 4.1.12, zod 4.6.7, React 19.1.10, Vite, BlockNote 0.57.0 (`@blocknote/core/comments`, `@blocknote/core/yjs`, `@blocknote/react` `Thread`, `FloatingComposerController`, `FloatingThreadController`, `useThreads`), yjs 13.6.33, y-prosemirror 1.3.7, Playwright 1.65.1, `lucide-react` 1.73.0. **No new dependencies**: ZIP (store-only), CSV and the search UI are our own code. Comment reactions use BlockNote's own `Thread` reaction UI (no direct import); the toolbar "Tepki ekle" reuses `IconPicker`'s emoji panel (`EmojiPanel`, exported in Task 4). `frimousse` is only a transitive dependency of `@blocknote/react`; any direct import of it first adds it to `web/package.json` at an exact version at least 14 days old (AGENTS.md; F41).

**Spec:**
- `docs/superpowers/specs/2026-11-29-ernation-design.md`: §3 (PageRoom "yorum dizileri", D1 "yorumlar, bildirimler, FTS5 arama"), §4 (`comments`, `notifications`, `pages_fts`, search copies), §6 (Kenar çubuğu Ara/Gelen Kutusu, Üst çubuk yorumlar and "⋯ dışa aktar", "metin parçasına yorum", Gelen Kutusu), §7 (levels, "Yorum yapabilir"), §8, §9, §11 (`/api/import` belongs to Plan 8), §12 (search rule and costs), §13, §16.
- `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md`: every row with Plan = 6 (§2.1, §2.5, §2.7, §2.16, §2.18); §2.15 database template rows (P5-R2); §2.19 Markdown/CSV rows (spec §16); §2.16 Masaüstü anlık bildirimi.
- Plans 4 and 5 as merged on `main` (Plan 5 plan text: `docs/superpowers/plans/2026-12-01-ernation-05-views.md`; rulings P4-R1…R85, P5-R1…R66, PR8-R1/R2): every name consumed below. Facts: `.superpowers/sdd/plan6-facts.md`. Pre-flight: `.superpowers/sdd/plan6-preflight.md` (F1–F49).

## Global Constraints

**Carried over from Plans 3–5**
- Public repo: no secrets, personal data, Notion data or Chairman schema. Fixtures use invented text (Turkish is fine).
- Every new error has a stable `code` in `shared/src/errors.ts` (Turkish) and English in `web/src/i18n/en.ts`. The task that introduces a code lists it.
- Every UI string exists in `tr` and `en`, under the new sections `search`, `comments`, `inbox`, `templates`, `io`. BlockNote's own comment strings come from its `tr`/`en` dictionaries, and overrides go through `web/src/editor/dictionary.ts`. New screens get Sweep entries in `e2e/sweep/screens.ts`. New (text, background) and (icon, background) pairs go into `web/test/contrast-lib.ts` (WCAG 2.1 AA: text ≥ 4.5:1, icons and focus rings ≥ 3:1, light and dark). Icons are Lucide; colours and sizes are `web/src/theme.css` tokens.
- Copy labelled **N** is Notion's English wording, not checked against a live workspace (parity §5). **O** is ours. Notion has no Turkish interface, so every Turkish string is ours.
- Each task ends with `npm run typecheck && npm test` green. Web tasks also run `npm run build -w web && npx playwright test --project collab` (Task 8: `--project database`). UI tasks run `SWEEP_MATRIX=reduced npm run sweep`; Task 12 runs the full matrix.
- New e2e project `collab` in `playwright.config.ts` (`testMatch: /collab.*\.spec\.ts/`, depends on `database`, viewport 1280×800). Task 2 adds it.
- Migrations (F5): `0022_search.sql` (Task 1), `0023_comments.sql` (Task 3), `0024_links.sql` (Task 6), `0025_templates.sql` (Task 8); added during review: `0026_search_templates.sql` (P6-R69) and `0027_inbox_unread.sql` (P6-R74). Taken: `0019_views.sql` (Plan 5), `0020_desktop_cancels.sql` (main), `0021_purged_rows.sql` (PR #8). Plan 5b takes the first free number at its own dispatch (≥ 0026; it is not scheduled before Plan 6). Each task re-checks `git ls-tree origin/main worker/migrations/` at dispatch (P5-R6); an applied file is never renamed or edited. No new DO class and no DO migration tag.
- **Sequencing (F30).** Tasks that share `web/src/i18n/*`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts`, `web/src/api.ts`, `web/src/shell/Topbar.tsx`, `web/src/shell/Sidebar.tsx` or `web/src/database/RowProperties.tsx` never run in parallel unless they commit hunk-by-hunk (P4-R63, P5-R65). Task 8's "+" hooks are the ones Plan 5 shipped.
- **Before Task 1 (controller, F4):** append to `.superpowers/sdd/plan5b-notes.md` the Plan 6 consumers that will inherit a row grant through `myAclsSql`/`rankOnPageSql` with no change: `worker/src/search/search.ts`, `recipientsSql` (Task 3), the Inbox (Task 7), backlinks (Task 6) and the export plan (Task 9). Add the rule: in a write batch, the grant statements come before the notification statements, so a person assigned and granted in one write is notified.
- **Access tokens (F26).** Thread writes, `/api/inbox*`, import, export and template writes check `me.via === 'session'` after `requireUser`; otherwise 403 `account_session_required` (existing code). `POST /api/search` and `GET /api/pages/:id/threads/:t` stay open to tokens (reads; MCP search exists). Plan 7 opens the rest with connection attribution.

**Free plan (spec §2, §4, §12, §17)**
- Worker: 10 ms CPU per invocation and 50 subrequests. Each D1 call costs ≈ 1 ms CPU, so batch them. D1 builds response JSON. The Worker never parses or re-encodes lists, page bodies or CSV: it passes JSON or CSV text through, and hands import bodies to the DO as text.
- D1: **500 MB per database** (5 GB is the account total), 5,000,000 rows read and 100,000 rows written a day, 2,000,000 bytes per value, 100 bound parameters (bulk work passes one JSON parameter through `json_each`), 100 KB of SQL.
- Idle paths add no D1 reads. The idle `/api/changes` poll stays at **5 rows read**. Its new `inbox` number comes from the session row that the poll already reads.
- Big jobs run in the browser or in chunks: export ZIP and CSV are built client-side. Page bodies are read in ≤ 1,500,000-character answers, CSV in 1,000-row pages, imports in Plan 5's ≤ 200-row / ≤ 60 KB calls under its `IMPORT_ROWS_PER_HOUR = 15_000` budget (F6), and content in ≤ 200,000-character writes (spec §8 `content_too_large`). One CSV file holds at most `CSV_IMPORT_MAX_ROWS` rows (F8) and one Markdown file at most `MARKDOWN_IMPORT_MAX_BYTES` (F31), both measured in Task 10 and refused before any request. Nothing approaches the 100 MB request body cap.
- Search never scans the whole workspace. The default order stops after `limit` visible hits. A date sort reads at most `SEARCH_SCAN_CAP = 1000` matches and says `truncated`.
- Recursive SQL (F47): the search `in` CTE and the export plan's descendant walk use the unary `+` hints of P4-R83 I2. Pins: `in` over a 400-page subtree ≤ 600 rows read (Task 1); export plan over 5,000 pages ≤ 3 × pages rows read (Task 9).
- The Workspace DO has one alarm (F18). Every timed job (live expiry, pending recompute, snapshots, PR8-R2's relation cleanup, the backfill) is an input to `schedule()`; nothing calls `setAlarm` directly.
- **New `pages` columns (F11):** `search_props`, `comments_top`, `comments_inline`, `backlinks` and `template` are handled in every statement that inserts or copies `pages` rows (the table in Task 1). Each task that adds a column adds it to those statements with a test.

**Comments (spec §3, §7; parity §2.16)**
- Threads have BlockNote's shape (`ThreadData`, `CommentData`) in `doc.getMap('threads')`. Every write goes through REST → `PageRoom.threadOp`. The room writes D1 first and applies Yjs only after D1 succeeded. D1 is the source of truth: when a retried op finds its thread or comment in D1 but not in the map, the room applies the Yjs half and writes nothing to D1, so retries converge (F23).
- The room is the only writer of `threads` (F2). Before passing a socket update on, it decodes it (`Y.decodeUpdate`) and refuses any update whose new items or deletions sit under the `threads` root (nested items resolve to their root through the doc store). Items the room already holds pass (sync step 2 after a reconnect). A refused update closes the socket with 4400 and logs `ROOM_THREADS_WRITE_REFUSED`.
- Volume (F22): `threadOp` refuses a write that would take the encoded `threads` map over 1 MB (`comments_full` 413). A comment body is ≤ 10,000 characters and ≤ 16 KB of JSON; attachments are URLs. Reaction-only threads count toward `MAX_THREADS_PER_PAGE`.
- People rule (F24, P4-R65/R66): comment authors carry `{ id, name }` (no email) in the comment's `metadata`, written by the room at write time. A mention id outside the actor's listable set (`listableUserSql`) answers `invalid_comment`, the same as an unknown id.
- Rights follow BlockNote's `DefaultThreadStoreAuth`, with "editor" = `edit_content` and above:
  - `view` reads;
  - `comment` creates threads, replies, reacts, resolves and re-opens;
  - only a comment's author edits it;
  - the author or an editor deletes a comment;
  - only an editor deletes a thread;
  - a person removes only their own reaction.
  Locked pages accept comments (Notion). A trashed page accepts none.
- Inline comments stay "tek blok içinde" (inside one block). Property comments exclude "başlık, formül, roll-up, buton, kimlik" (title, formula, rollup, button, ID); there is no button type before Aşama 2.

**Notifications (parity §2.7, §2.16)**
- "Erişimi olmayan bildirim almaz" (no access, no notification): every insert and every Inbox read checks the recipient's rank on the page **now** (≥ `view`, `rankOnPageSql` unchanged; F4). An item whose page became invisible or went to the trash is neither listed nor counted.
- The actor never notifies themself, and disabled or pending accounts are never notified. Every insert goes through `recipientsSql` (Task 3, F21).
- Kinds: `mention | comment | reply | assigned | share` (F45; "davet" stays the word for workspace invites).
- Assignment writers (F20): `createRows`, `writeValues` (cells, paste, fill-down, MCP), `moveRows`, `submitForm` and `createFromTemplate` notify. `importRows` (both forms), duplicates, version restore, `change_type` and `writeTemplateValues` never do.
- Snippets (search, notification, Inbox) come from `blocksToSearchText` text, never from reference labels (F1).
- Following is implicit: a page's creator and a thread's earlier authors. "Bana bildir" (parity "Sayfa takibi") is Aşama 2.

**Search (spec §12; parity §2.18)**
- "Tek kelimede en az 3 harf, birden çok kelimede kelime başına en az 2 (`search_too_short`)" (one word needs 3 letters; with several words, each needs 2). Text folds with `normalizeForSearch`.
- Never indexed: comments, page-reference labels (page mentions, `pageLink`, `subpage` and Plan 5 `database` blocks; F1), select/status/multi_select/people values (parity: "seçim değerlerini dizinlemez"). User mention names stay (P4-R65). Row text values are indexed ("alan değerlerine bakar").
- Results never include trashed pages or templates. A hidden page is never returned, counted or named, and its snippet never appears.
- One visibility rule for every field (F3): `SearchHit.parent` and `InboxItem.page.parent_title` are filled only when the reader's rank on the parent is ≥ `view` (the same materialized `my_acl`), else `null`. An `in` id the caller cannot see counts as no match, the same answer as an unknown id (no refusal).

**Export (F1, F9)**
- Exports are masked per reader like every other read: CSV comes from `runQuery`'s masked rows (a `restricted` value exports empty, including formula `email()`; relations list only visible related titles; people export as names, never emails; a view filter's `{"$hidden": n}` matches nothing). A reference the reader cannot see exports as "Erişilemeyen sayfa" / "Inaccessible page" with no link, as the editor shows it.

## Review Focus

1. **A member searches a word that appears only in a page, row or template they cannot see, or only in the title of a hidden child of a visible page.** Expected: no result, no count, no snippet; a visible result under a hidden parent shows no parent. A visible page behind 300 hidden matches is still found. → Task 1 tests `a page the member cannot see is never returned, counted or named (300 hidden matches before a visible one)`, `a body word of a private page yields nothing for the member, not even a snippet`, `a word only in a hidden child's title, present in the visible parent's subpage block, finds nothing and no snippet shows it` (F1) and `a page shared directly with a guest under a private parent has parent null` (F3).
2. **Someone mentions, replies to or assigns a person who cannot see the page, or who loses access later.** Expected: no notification is written for them. An existing Inbox item disappears from their list and count once the access is gone, and comes back if it returns. → Task 3 test `a mention in a comment notifies the mentioned member once; a mentioned guest without access gets nothing`; Task 7 test `an item on a page the member lost access to is neither listed nor counted`.
3. **The commented text disappears**: an AI replaces the body, someone restores a version, or the person deletes the sentence. Expected: the thread stays in the panel with its quote under "Bağlamı silinmiş", nothing throws, and no highlight is left behind. → Task 3 test `a body replace and a history restore leave the threads map untouched`; Task 5 e2e `after an AI replaces the body, the thread stays in the panel with its quote and no highlight`.
4. **A template holds a relation, a person or a date, and is the default when it gets trashed; its database's schema changes or is restored.** Expected: rows created from it get the relation (both sides mirrored), "Ben" (Me) as the person who uses it and today's date in their time zone. The template itself appears in no partner list, view, count, search, two-way fill or version snapshot, and its values follow option deletes and type changes. A trashed default makes "Yeni" create an empty row. → Task 8 tests `a template's relation to Projeler does not appear in the Projeler row's partner list; rows made from it do`, `trashing the default template makes "Yeni" create an empty row`, `change_type converts a template's value like a row's` and `a version restore never touches a template` (F10).
5. **Odd files on import and export**: a CSV with `;` delimiters, a BOM, quoted newlines and a cell starting with `=`; `CSV_IMPORT_MAX_ROWS + 1` rows; a Markdown file whose single table is larger than one write; titles with `/`, `:` or `CON`; a restricted email formula in an exported view. Expected: delimiters and quotes are read correctly; exported cells cannot run as spreadsheet formulas and never hold masked values; limits answer with a clear message before anything is written; file names are valid everywhere and unique. → Task 9 tests `cells starting with = are prefixed with ' on export`, `illegal characters, empty titles, duplicates and CON` and `a restricted email formula exports empty` (F9); Task 10 tests `sniffs ; and tab delimiters, strips a BOM, keeps quoted newlines` and `CSV_IMPORT_MAX_ROWS + 1 rows are refused before any request` (F8).
6. **A modified client writes the `threads` map over its socket** (forges an author, deletes another's comment, resolves without D1). Expected: the room refuses the update, closes the socket with 4400, and D1 and the map are unchanged. → Task 3 test `an editor socket that adds a thread or deletes a comment is refused; D1 and the map are unchanged` (F2).
7. **A body mention is typed and then someone else types before the flush.** Expected: the mentioned person is still notified, by the person who wrote the mention. → Task 6 test `A mentions B, B types before the flush: B is notified by A` (F19).

## Parity coverage

| Parity section | Rows → task |
|---|---|
| §2.1 | Gelen Kutusu düğmesi → T7 · Arama düğmesi → T2 |
| §2.5 | Yorum gösterim seçenekleri → T5 · Geri bağlantılar → T6 |
| §2.7 | Kişi bahsetme (Gelen Kutusu'na düşer; erişimi olmayan bildirim almaz) → T6 (body), T3 (comments) |
| §2.15 (P5-R2, P6-R2) | Veritabanı şablonu, Varsayılan şablon, Şablonda ilişki ön ayarı, Şablon düzenleme → T8 · Buton bloğu with the "Buton eylemi: blok ekleme" action → T11 · Other button actions (sayfa ekle/düzenle, bildirim, onay, sayfa/URL açma, değişken), Tekrarlayan şablonlar → Aşama 2 |
| §2.16 | Sayfa yorumları → T5 · Satır içi yorum (⌘/Ctrl+Shift+M, blok menüsü, tek blok) → T3, T4 · Yorum paneli → T5 · Çöz, yeniden aç, düzenle, sil → T3, T4 · Tepkiler (yorum ve metin) → T3, T4 · Yorumda bahsetme ve ek → T3, T4 · Satır ve alan yorumları → T5 · Gelen Kutusu içerikleri, filtreleri, işlemleri → T7 (sources T3, T6) · Kişi alanı bildirim ayarı → T6 · Masaüstü anlık bildirimi → T7 · Sayfa takibi, Önerilen düzenlemeler → Aşama 2 |
| §2.18 | Hızlı bul, Tam ifade, Sonuç sıralaması, Arama filtreleri, Dizin kapsamı, Türkçe ve CJK → T1 (server), T2 (UI) |
| §2.19 (spec §16) | Markdown ve CSV dışa aktarma, Alt sayfaları dahil etme → T9 · Markdown ve metin içe aktarma, CSV içe aktarma, dosya sınırları → T10 · Tüm çalışma alanını dışa aktarma → Plan 9 (unchanged) |
| §2.21 Sekmeler | "Yeni sekme aramayla açılır" (the Plan 1 row, which had no search to open) → T2 |

---

### Task 1: Search engine — FTS over property values, `/api/search`, query parsing, the backfill job (migration 0022)

**Files:**
- Create: `worker/migrations/0022_search.sql`, `shared/src/search-query.ts`, `shared/src/database/search-props.ts`, `worker/src/search/search.ts`, `worker/src/search/routes.ts`, `worker/src/databases/backfill.ts`
- Create tests: `shared/test/search-query.test.ts`, `shared/test/search-props.test.ts`, `shared/test/search-text.test.ts`, `worker/test/search.test.ts`, `worker/test/backfill.test.ts`
- Modify:
  - shared: `shared/src/index.ts`, `shared/src/database/index.ts`, `shared/src/blocks/text.ts` (`blocksToSearchText`), `shared/src/blocks/index.ts` (exports it);
  - room: `worker/src/rooms/flush.ts` (`flushStatements` writes `content_text = blocksToSearchText(blocks)` and `search_body` from it; F1);
  - MCP: `worker/src/mcp/tools.ts` (the `search` tool calls `searchPages(…, 'mcp')`; `ftsQuery` and the inline SQL removed);
  - every statement that writes `pages.props` also writes `search_props` (F11; the table below): `worker/src/databases/rows.ts`, `worker/src/databases/schema-ops.ts`, `worker/src/databases/versions.ts`, `worker/src/databases/duplicate.ts`, `worker/src/databases/moves.ts`, `worker/src/pages/duplicate.ts` (`copyPagesSql`), `worker/src/pages/write.ts`, and Plan 5's `importRows` and `submitForm` statements (in the files Plan 5 shipped them in; re-check at dispatch);
  - DO: `worker/src/databases/workspace-do.ts` (`backfill()`, `BACKFILL_AT_KEY` as an input to `schedule()`, `alarm()` runs every due job; the constructor starts the backfill while `meta.backfill` is not `'done'`), `worker/src/databases/cache.ts` (a cold `ensure` never writes; F17);
  - `worker/src/index.ts` (mount `/api/search`), `web/src/i18n/en.ts`, `worker/test/quota.test.ts`, `worker/bench/mcp-cpu.mjs`, spec §4 and §12.
  - `worker/src/cron-budget.ts` and `cron.test.ts` stay unchanged: the cron does not start the backfill (F36).

**Migration 0022** (the FTS table is rebuilt with a third column; the update trigger now skips writes that change no search text; the backfill starts from rid 0):

```sql
ALTER TABLE pages ADD COLUMN search_props TEXT;
DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;
DROP TABLE pages_fts;
CREATE VIRTUAL TABLE pages_fts USING fts5 (search_title, search_body, search_props,
  content = 'pages', content_rowid = 'rid', tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props) VALUES (new.rid, new.search_title, new.search_body, new.search_props);
END;
CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props);
END;
CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body, search_props ON pages
WHEN old.search_title IS NOT new.search_title OR old.search_body IS NOT new.search_body OR old.search_props IS NOT new.search_props BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props);
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props) VALUES (new.rid, new.search_title, new.search_body, new.search_props);
END;
INSERT INTO pages_fts (pages_fts) VALUES ('rebuild');
INSERT INTO meta (key, value) VALUES ('backfill', '0'); -- the last rid done, or 'done'
```

**Who writes the new `pages` columns (F11).** Every statement below gets a test in the task that adds the column.

| Statement | `search_props` (T1) | `comments_top`, `comments_inline` (T3), `backlinks` (T6) | `template` (T8) |
|---|---|---|---|
| `pages/write.ts` page create (`:302`) | NULL (not a row) | defaults | 0 |
| `pages/duplicate.ts` `copyPagesSql` (`:577`) | recomputed from the rewritten `props` | copied like `font` | copied by a database duplicate; 0 for a copied row |
| `databases/rows.ts` `createRows` (`:1079`) | from the written `props` | defaults | 0 |
| `databases/rows.ts` `duplicateRow` (`:1133`) | from the copied `props` | copied like `font` | 0 |
| `databases/rows.ts` `writeValues` and `databases/schema-ops.ts` props rewrites | fresh value whenever `props` changes | — | unchanged |
| `databases/versions.ts` restore (`:466`, `:488`) | from the restored `props` | unchanged | never touches a template row (T8) |
| `databases/moves.ts` | fresh value from the rewritten `props` | unchanged | unchanged |
| Plan 5 `importRows`, `submitForm`, `moveRows` | from the written `props` | defaults | 0 |
| T8 `createFromTemplate` | from the resolved values | defaults | 0 |
| Plan 8 `worker/src/import/apply.ts` (`Workspace.importBatch`) | from the imported `props` (insert and update) | defaults (`backlinks` mode `popover`); baseline `page_links` of every new body, no notification (Task 3b, P8-R79); a changed body goes through `PageRoom.importContent`, whose D1 copy writes them | 0 |

**Interfaces:**
- Consumes: `normalizeForSearch`; `myAclsSql` and `rankOnPageSql` unchanged (the MCP search SQL moves here from `mcp/tools.ts`; no row grant exists, F4); Plan 4 `Schema`, `PropertyDef`, `InlineContent`; `blocksToText`; the DO write paths of Plan 4 Tasks 6 and 9 and Plan 5 Tasks 2 (`moveRows`), 8 (`submitForm`) and 10 (`importRows`); the DO's `schedule()`/`alarm()`.
- Produces (`@ernation/shared`):
  - `blocksToSearchText(blocks: Block[]): string` (`shared/src/blocks/text.ts`): `blocksToText` without page-reference labels: page mentions, `pageLink` and `subpage` labels and Plan 5 `database` blocks contribute nothing; user mention names stay (P4-R65). `content_text`, `search_body`, every snippet (search, notification, Inbox) and the comment `body_text` (Task 3) use it (F1).
  - `parseSearchQuery(q: string): { ok: true; terms: string[]; phrases: string[] } | { ok: false; code: 'search_too_short' }`. Text inside `"…"` is a phrase: an exact match with no prefix. Other words are prefix terms. Everything is folded. Words under 2 letters are dropped. A lone word needs 3 letters, but a word with a CJK character (U+3040–U+30FF, U+3400–U+9FFF, U+AC00–U+D7AF) needs 2 (O). At most 8 terms and phrases are kept.
  - `SEARCH_SORTS = ['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc'] as const`, `type SearchSort`.
  - `type SearchInput = { q: string /* ≤ 200 characters */; title_only?: boolean; created_by?: string[] /* ≤ 10 */; teamspaces?: string[] /* ≤ 10 */; in?: string[] /* ≤ 5 page ids */; date?: { field: 'edited' | 'created'; from?: number; to?: number }; sort?: SearchSort; limit?: number /* 1..50, default 20 */; cursor?: string }`.
  - `type SearchHit = { id: string; title: string; icon: string | null; kind: 'page' | 'database' | 'row'; parent: { id: string; title: string; kind: string } | null /* null unless the reader's rank on the parent ≥ view (F3) */; space_kind: 'teamspace' | 'private'; space_id: string; hit: 'title' | 'body' | 'props'; snippet: string | null; created_at: number; created_by: string; edited_at: number }`; `type SearchResult = { results: SearchHit[]; next_cursor: string | null; truncated: boolean }`.
  - `searchPropsText(schema: Schema, props: Record<string, unknown>): string` covers rich_text (plain text), url, email, phone, and place (name + address), in schema order, joined by newlines, folded, cut to 20,000 characters. It leaves out select, multi_select, status, people, numbers, dates and computed values.
- Produces (worker):
  - `searchPages(db: D1Database, me: AuthUser, input: SearchInput, shape: 'rest' | 'mcp', origin: string): Promise<string /* JSON built by D1 */>` (F16). `'rest'` builds `SearchResult`; `'mcp'` builds today's MCP output (`id, title, icon, kind, level, url`) with today's `CASE … level` and `origin` as a bound parameter. Rules:
    - Visibility is the MCP search's materialized `my_acl` (`myAclsSql`, unchanged). Leave out `trashed_at IS NOT NULL` (and, from Task 8, `template = 1`). Keep the `CROSS JOIN` so the FTS scan stays the outer loop.
    - `parent` is filled only when the reader's rank on the parent is ≥ `view`, read from the same `my_acl`; otherwise `null` (F3).
    - `best` has two phases. Phase 1 matches `{search_title} : …`, newest `rid` first. Phase 2 matches the terms over every column (title, body and props together) and leaves out the rows phase 1 already returned, so a query split between title and body still matches (F15; the implementer chooses the technique, and the quota pins below must hold). Both stop at `limit` visible results. The cursor is base64url `{ p: 1 | 2, r: lastRid }`.
    - Other sorts read at most `SEARCH_SCAN_CAP = 1000` matches, newest first, apply visibility and filters, then sort. The cursor is `{ o: offset }`, and `truncated` is true when the cap was hit.
    - Filters run in the same statement. `in` is the listed pages plus their descendants (a recursive CTE over `parent_id`, read once, with P4-R83 I2's unary `+` hints; F47). An `in` id the caller cannot see counts as no match, the same answer as an unknown id (F3). `teamspaces` means `space_kind = 'teamspace' AND space_id IN …`.
    - Snippet: a body hit takes `substr(content_text, max(1, instr(search_body, <first term or phrase>) − 60), 180)`; `content_text` holds `blocksToSearchText` text (F1), and the position is approximate where folding changes the length. Title and props hits get `null`.
    - `hit`: 'title' (phase 1 or a title match), else 'body' when the body column matches, else 'props'.
  - `POST /api/search` (`requireUser`, tokens allowed (F26); zod; body ≤ 4 KB) → `searchPages(…, 'rest', …)` text. `q` over 200 characters → `invalid_search` (Plan 5's existing code and text); malformed filters, more than 10 people or teamspaces, more than 5 `in` ids, a bad date or limit → `invalid_request`; a malformed cursor → `invalid_cursor` (F32).
  - MCP `search` calls `searchPages(db, me, { q: query, title_only: true, limit }, 'mcp', origin)` and returns the text. It returns the same results and shape as before, newest first.
  - `Workspace.backfill(): Promise<{ done: boolean }>` (`worker/src/databases/backfill.ts`, F17): one resumable job.
    - It reads pages with `rid > meta.backfill` in `rid` order until the running `SUM(length(content_json))` passes 4 MB (a window function; a single larger page comes alone).
    - Per page it writes `content_text` and `search_body` from `blocksToSearchText` (F1), and for rows `search_props` from `props` + the schema. Task 6 adds the baseline `page_links` (no notifications). It stores the last `rid` in `meta.backfill`, or `'done'` when no page is left.
    - Scheduling (F18): the next step's time is stored under `BACKFILL_AT_KEY` in DO storage and is one more input to `schedule()`; `alarm()` runs every due job (live expiry, pending recompute, snapshots, the relation-cleanup retry, the backfill). The constructor (under `blockConcurrencyWhile`) reads `meta.backfill` and, unless it is `'done'`, sets `BACKFILL_AT_KEY` to now and calls `schedule()`. The cron does nothing (F36).
    - A cold `ensure` never writes (F17).
- Error codes: none new (`search_too_short`, `invalid_search`, `invalid_cursor` and `invalid_request` exist; F32).

- [ ] **Step 1: Write the failing tests.**
  - `search-query.test.ts`:
    - `parseSearchQuery('İş Ağacı')` → terms `['is', 'agaci']`;
    - `'"proje planı" toplantı'` → phrases `['proje plani']`, terms `['toplanti']`;
    - `'ab'` → `search_too_short`; `'ab cd'` → ok;
    - `'東京'` → ok;
    - a 10-word query keeps 8.
  - `search-text.test.ts`:
    - `blocksToSearchText leaves out page mention, pageLink, subpage and database labels`;
    - `blocksToSearchText keeps user mention names and the rest of blocksToText`.
  - `search-props.test.ts`:
    - `bold rich_text becomes plain folded text`;
    - `url, email, phone and place name are included`;
    - `a select option name and a number are not`;
    - `the result is cut at 20,000 characters`.
  - `worker/test/search.test.ts` (seeded through `insertPage` + room flushes / DO writes):
    - `a word in the body finds the page with hit "body" and a snippet around it`;
    - `"is agaci" finds "İş Ağacı" in a title and in a body`;
    - `"proje bütçe" finds a page titled "Proje" whose body says "bütçe"` (F15);
    - `a rich_text value of a row is found with hit "props"; a select option name is not`;
    - `best: title hits come before body hits`;
    - `"exact phrase" matches only those words in that order`;
    - `title_only, created_by, teamspaces, in (a page and its sub-pages, not its sibling) and date edited from/to each narrow the results`;
    - `an in id the member cannot see answers like an unknown id: no results, no error` (F3);
    - `sort edited_desc orders by edited_at; over 1,000 matches answers truncated: true`;
    - `the cursor walks 45 results in 3 pages of 20 with no repeats`;
    - `a page the member cannot see is never returned, counted or named (300 hidden matches before a visible one)`;
    - `a body word of a private page yields nothing for the member, not even a snippet`;
    - `a word only in a hidden child's title, present in the visible parent's subpage block, finds nothing and no snippet shows it` (F1);
    - `a page shared directly with a guest under a private parent has parent null` (F3);
    - `a row visible to a reader who cannot see its database has parent null` (F3);
    - `a trashed page is not returned; restored, it is`;
    - `a guest finds only pages shared with them`;
    - `a value write that changes only a select writes no FTS rows` (rows written equal those of a write before this migration);
    - `the D1 copy of a body still writes 3 rows` (Plan 3's number);
    - `each statement in the F11 table writes search_props: page create, copyPagesSql, createRows, duplicateRow, writeValues, a schema rewrite, a version restore, moves, importRows, submitForm, moveRows`;
    - `MCP search output equals today's for the same seed (golden: ids, titles, icons, kinds, levels, urls, order)` (F16);
    - `a 201-character q → invalid_search; 11 people → invalid_request; a malformed cursor → invalid_cursor` (F32);
    - `a 2-letter query → search_too_short`.
  - `worker/test/backfill.test.ts`:
    - `the backfill fills search_props of rows in a database nobody opened and ends with meta.backfill = 'done'`;
    - `it rewrites content_text and search_body without hidden reference labels` (F1);
    - `a batch stops once the bodies pass 4 MB; a single 1.7 MB page comes alone`;
    - `a pending recompute and a backfill step both run` (F18);
    - `a cold ensure writes nothing` (F17);
    - `a restarted DO resumes from meta.backfill`.
  - `quota.test.ts`: `quick search "bel" over 3,000 matches reads ≤ 150 rows`; `edited_desc over 1,000+ matches reads ≤ 2,200 rows`; `an in filter over a 400-page subtree reads ≤ 600 rows` (F47); `one backfill batch of 4 MB` rows read and written (record all four).
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- search && npm test -w worker -- search backfill quota`. Expected: FAIL (module and route missing).
- [ ] **Step 3: Implement** the migration, the shared functions, `searchPages` in both shapes, the route, the `search_props` writes in every statement of the F11 table, the flush change, the backfill with its `schedule()` input, and the MCP refactor.
- [ ] **Step 4: Run the tests and the bench.** `npm run typecheck && npm test`. Expected: PASS. Add `node worker/bench/mcp-cpu.mjs` cases `POST /api/search` (best "bel" over 3,000 matches; `edited_desc`; `in` over 400 pages) and MCP `search` (`'mcp'` shape). Expected: every Workers estimate ≤ 10 ms.
- [ ] **Step 5: Update the spec (P6-R5, F1, F49).**
  - Spec §12: record rows and CPU under "Arama", and the backfill's rows per batch.
  - Spec §12, the search-limit paragraph: add "CJK karakteri içeren bir kelime 2 karakterle aranabilir (P6-R5); `unicode61` boşluksuz bir CJK dizisini tek kelime saydığı için CJK yalnız dizinin başından eşleşir."
  - Spec §4: `pages_fts` becomes `(search_title, search_body, search_props)`, Turkish-folded, external content `pages` (F49); `search_props` holds row text values (select, status and people are not indexed); `content_text` and `search_body` leave out page-reference labels (F1); `meta.backfill`.
- [ ] **Step 6: Commit.** `git commit -m "feat(search): full-text search over titles, bodies and row values with filters, sorts and a backfill"`

### Task 2: Search UI — quick find on ⌘P/⌘K, recents, filters, sorts, the new-tab picker

**Files:**
- Create: `web/src/search/SearchDialog.tsx`, `web/src/search/SearchFilters.tsx`, `web/src/search/search-store.ts`, `web/src/search/search.css`
- Create tests: `web/test/search-store.test.ts`, `web/test/search-dialog.test.tsx` (takes over the cases of `web/test/tab-picker.test.tsx`), `e2e/collab-search.spec.ts`
- Delete: `web/src/shell/TabPicker.tsx`, `web/test/tab-picker.test.tsx` (F25)
- Modify: `web/src/api.ts` (`search(input: SearchInput): Promise<SearchResult>`), `web/src/shell/Sidebar.tsx` (the "Ara" row opens the dialog; `searchSoon` removed), `web/src/shell/shortcuts.ts` (`ShellAction` gains `search` for ⌘/Ctrl+P and ⌘/Ctrl+K; F38), `web/test/shell-shortcuts.test.ts`, `web/src/shell/Shell.tsx` (runs `search`; ⌘T opens a new tab with the dialog in new-tab mode), `web/src/shell/Tabs.tsx` (the tab "+" opens the dialog in new-tab mode instead of `TabPicker`), `web/src/editor/shortcuts.ts` (the editor's ⌘K `link` handler runs first and stops propagation only when it has a non-empty text selection), `e2e/shell.spec.ts` (its tab-picker cases move to `e2e/collab-search.spec.ts`), `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/test/contrast-lib.ts`, `playwright.config.ts` (project `collab`), `e2e/sweep/screens.ts`, `e2e/sweep/seed.ts` + `seed.setup.ts` (page "Toplantı notları" whose body holds "bütçe kararı"; a private owner page "Gizli plan" with the same word)

**Interfaces:**
- Consumes: Task 1 `SearchInput`, `SearchResult`, `SearchHit`, `parseSearchQuery`, `SEARCH_SORTS`; `recentsStore(user.id)`, `visibleRecents`; tree model `ancestors`, `rootOf`; `api.users()`; `Modal`, `Popover`, `menuMove`; tabs store `newTab`, `openPage`; `shellShortcut`, `ShellAction`.
- Produces:
  - `createSearchStore(deps: { search(input: SearchInput): Promise<SearchResult>; now(): number }): SearchStore`. State: `{ q; filters: Omit<SearchInput, 'q' | 'sort' | 'cursor' | 'limit'>; sort: SearchSort; results: SearchHit[]; loading; error: ErrorCode | null; next: string | null; truncated: boolean }`. Methods: `setQuery(q)`, which sends one request 150 ms after the last keystroke and nothing while `parseSearchQuery` fails (then `error = 'search_too_short'`); `setFilters(f)` and `setSort(s)`, which re-run at once; `loadMore()`. Every request carries a sequence number, and an answer older than the newest sent one is dropped.
  - `SearchDialog({ mode }: { mode: 'open' | 'new_tab' })`: a modal 755 px wide and 12 vh from the top (O; parity §3 lists no value).
    - With an empty query it shows "Son açılanlar" (up to 10, from `recentsStore`, visible in the tree) and makes no server call.
    - Results show the icon, the title with the matched words bold, the path (ancestors from the tree model; a row shows "database › row"; otherwise `parent.title`; when `parent` is `null` and the tree does not hold the page's ancestors, no path; F3), the snippet line, a "Alan değeri" tag for `props` hits, and the edited date on the right.
    - Keys: ↑/↓ move, Enter opens in the current tab, ⌘/Ctrl+Enter opens in a new tab, Esc closes. Mouse hover moves the selection. "Daha fazla" appears when `next` is set. "Daha fazla sonuç var; aramayı daraltın." appears when `truncated`.
    - `new_tab` mode (F25): Enter opens the pick in the new tab. Esc leaves the empty tab when ⌘T opened it, and opens nothing when the tab "+" opened it.
  - `SearchFilters` (a row under the input):
    - "Yalnız başlıklar" (toggle);
    - "Oluşturan" (people multi-select);
    - "Teamspace" (joined teamspaces);
    - "İçinde" (a page picker over the tree model, folded match);
    - "Tarih" (Son düzenleme | Oluşturulma × Bugün, Son 7 gün, Son 30 gün, Özel aralık, in the viewer's time zone);
    - "Sırala" (the five sorts);
    - "Filtreleri temizle".
  - Shortcuts (F38, P6-R8):
    - `shellShortcut` maps ⌘/Ctrl+P and ⌘/Ctrl+K to `search`, which toggles the dialog anywhere.
    - The editor's ⌘K `link` handler runs first and stops propagation when it has a non-empty text selection, so the link box keeps ⌘K there and search never also opens. `shell-shortcuts.test.ts` counts ⌘K as a shell key only when the editor's `link` does not take it.
    - ⌘⇧M stays an editor key (Task 4).
    - The sidebar "Ara" row opens the dialog.
    - The tab "+" and ⌘T open a new tab with the dialog in `new_tab` mode (parity §2.21 "yeni sekme aramayla açılır"). ⌘T works in the desktop shell only (browsers reserve it); "+" works everywhere.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | dialog | "Ara", "Ara…", "Son açılanlar", "Sonuç yok", "En az 3 harf yazın", "Daha fazla", "Daha fazla sonuç var; aramayı daraltın.", "Alan değeri", "↵ aç · ⌘↵ yeni sekmede aç" | "Search" (N), "Search…" (O), "Recent" (N), "No results" (N), "Type at least 3 letters", "Load more", "More results exist; narrow your search.", "Property value", "↵ to open · ⌘↵ to open in new tab" (O) |
  | filters | "Yalnız başlıklar", "Oluşturan", "Teamspace", "İçinde", "Tarih", "Son düzenleme", "Oluşturulma", "Bugün", "Son 7 gün", "Son 30 gün", "Özel aralık", "Filtreleri temizle" | "Only search titles", "Created by", "Teamspace", "In", "Date", "Last edited", "Created", "Today", "Last 7 days", "Last 30 days" (N), "Custom range", "Clear filters" (O) |
  | sorts | "En iyi eşleşme", "Son düzenleme: en yeni", "Son düzenleme: en eski", "Oluşturulma: en yeni", "Oluşturulma: en eski" | "Best matches", "Last edited: Newest first", "Last edited: Oldest first", "Created: Newest first", "Created: Oldest first" (N) |

- [ ] **Step 1: Write the failing tests.**
  - `search-store.test.ts`:
    - `typing waits 150 ms and sends one request`;
    - `an older answer arriving after a newer one is dropped`;
    - `a 2-letter query sends nothing and sets search_too_short`;
    - `a filter change re-runs at once with the same query`;
    - `loadMore sends the cursor and appends`.
  - `shell-shortcuts.test.ts`: `⌘P and ⌘K map to search`; `⌘K is not a shell key when the editor's link takes it`.
  - `search-dialog.test.tsx`: the former `tab-picker.test.tsx` cases against the dialog in `new_tab` mode; `Esc after ⌘T leaves the empty tab; Esc after "+" opens nothing`; `a hit with parent null shows no path when the tree lacks its ancestors`.
  - `e2e/collab-search.spec.ts`:
    - `⌘K opens the dialog with recent pages; typing "butce karari" finds "Toplantı notları" by its body; Enter opens it`;
    - `⌘P works while typing in the editor; ⌘K with selected text opens the link box and not the dialog`;
    - `Yalnız başlıklar hides the body hit`;
    - `İçinde limits results to a page and its sub-pages`;
    - `sorting by Oluşturulma: en eski reverses the order`;
    - `⌘Enter opens the result in a new tab`;
    - `the member does not find the owner's "Gizli plan" and sees no snippet of it`;
    - `the sidebar "Ara" row opens the dialog`;
    - `the tab "+" opens the dialog; Enter opens the pick in the new tab` (the former `e2e/shell.spec.ts` picker cases);
    - `with window.ernationDesktop stubbed (addInitScript), ⌘T opens a new tab with the dialog open`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- search-store search-dialog shell-shortcuts && npx playwright test --project collab e2e/collab-search.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, removing `TabPicker` and moving its tests.
- [ ] **Step 4: Add Sweep screens and run.** Screens: `search-empty` (recents), `search-results`, `search-filter-people` (open popover), `search-no-results`, `search-too-short`, `search-new-tab`. Run `npm run typecheck && npm test && npm run build -w web && npx playwright test --project shell --project collab && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): quick find with ⌘P/⌘K, recents, filters and sorts; search opens new tabs"`

### Task 3: Comment threads on the server — room thread store, REST, D1 copy, comment notifications (migration 0023)

**Files:**
- Create: `worker/migrations/0023_comments.sql`, `shared/src/comments/types.ts`, `shared/src/comments/ythreads.ts`, `shared/src/comments/body.ts`, `shared/src/comments/index.ts`, `worker/src/comments/routes.ts`, `worker/src/comments/thread-ops.ts`, `worker/src/comments/notify.ts`, `worker/src/rooms/threads-guard.ts`, `worker/bench/room-cpu.mjs` (no room bench exists yet)
- Create tests: `shared/test/comments.test.ts`, `worker/test/comments.test.ts`, `worker/test/threads-guard.test.ts`, `web/test/ythreads-golden.test.ts`
- Modify: `shared/src/index.ts`, `worker/src/rooms/page-room.ts` (`threadOp`; `handleMessage` passes each socket update through `threadsWriteRefused` first; `PageMeta` gains `comments_top`, `comments_inline`; F2, F39), `worker/src/index.ts` (mount the routes on `/api/pages`), `worker/src/files/routes.ts` (`for=comment` uploads at `comment` level), `worker/src/pages/write.ts` (`purgeStatements` also deletes `comment_threads` of the purged set (it already deletes `comments` and `notifications`; F37); `patchPage` accepts `comments_top`, `comments_inline` like `font` and adds them to its meta key list (F39)), `worker/src/pages/duplicate.ts` (`copyPagesSql` copies `comments_top`, `comments_inline` like `font`; F11, F39), `worker/src/auth/session.ts` (`inbox_seq` on `AuthUser`), `shared/src/errors.ts`, `web/src/i18n/en.ts`, `worker/test/quota.test.ts`, `worker/test/files.test.ts`, `worker/test/purge.test.ts` (re-measure the rows-written pin, ≈ 5,050 for 1,000 pages today), spec §3, §4, §12

**Migration 0023** (0001's `comments` and `notifications` were never written, so they are rebuilt; P6-R4 as amended by F5):

```sql
DROP INDEX idx_comments_page; DROP TABLE comments;
DROP INDEX idx_notifications_user_read; DROP TABLE notifications;
CREATE TABLE comment_threads (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL,
  anchor TEXT NOT NULL CHECK (anchor IN ('page', 'text', 'block', 'property')),
  block_id TEXT, property_id TEXT, quote TEXT, reaction_only INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  resolved_at INTEGER, resolved_by TEXT, deleted_at INTEGER
);
CREATE INDEX comment_threads_page ON comment_threads (page_id, updated_at);
CREATE TABLE comments (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL, thread_id TEXT NOT NULL, block_id TEXT,
  author_id TEXT NOT NULL, body TEXT NOT NULL /* BlockNote JSON */, body_text TEXT NOT NULL DEFAULT '',
  reactions TEXT NOT NULL DEFAULT '[]' /* [{emoji, users}] */,
  created_at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER
);
CREATE INDEX comments_thread ON comments (thread_id, created_at);
CREATE INDEX comments_page ON comments (page_id);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share')),
  page_id TEXT NOT NULL, thread_id TEXT, comment_id TEXT, block_id TEXT, property_id TEXT,
  actor_id TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, read_at INTEGER, archived_at INTEGER
);
CREATE INDEX notifications_user ON notifications (user_id, archived_at, created_at);
CREATE INDEX notifications_page ON notifications (page_id);
ALTER TABLE users ADD COLUMN inbox_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN comments_top TEXT NOT NULL DEFAULT 'show' CHECK (comments_top IN ('show', 'off'));
ALTER TABLE pages ADD COLUMN comments_inline TEXT NOT NULL DEFAULT 'margin' CHECK (comments_inline IN ('margin', 'minimal'));
```

**Interfaces:**
- Consumes: `pageAccess`, `rankOnPageSql(p, uid)` (a row alias, unchanged; F4, F21), `listableUserSql`, `requireLive`, `fail`; Plan 3 `PageRoom` (Yjs `document`, write queue, `runDue`, `handleMessage`), `readBlocks`, `parseBlocks`, `structureProblem`; Task 1 `blocksToSearchText`; PR #8 `purgeStatements`; BlockNote's `ThreadData`/`CommentData` shapes (types re-declared in shared; no BlockNote import in the worker).
- Produces (`@ernation/shared`):
  - `THREADS_MAP = 'threads'`. `type ThreadMeta = ({ anchor: 'page' } | { anchor: 'text'; quote: string } | { anchor: 'block'; block: string } | { anchor: 'property'; property: string }) & { reaction_only?: true }` (stored as `ThreadData.metadata`). `type CommentMeta = { author: { id: string; name: string } }` (stored as `CommentData.metadata`, written by the room; no email; F24).
  - `threadToY(t: ThreadData): Y.Map<unknown>`, `commentToY(c: CommentData): Y.Map<unknown>`, `yToThread(m: Y.Map<unknown>): ThreadData`. These use the same keys and value types as BlockNote's `threadToYMap`/`commentToYMap`/`yMapToThread` (the golden test pins it):
    - times are ms numbers;
    - a comment's `reactionsByUser` is a Y.Map keyed `` `${userId}-${emoji}` ``, whose values are Y.Maps `{ emoji, createdAt, userId }`;
    - `resolve` sets `resolved`, `resolvedUpdatedAt` and `resolvedBy`, and `unresolve` sets `resolved: false` and `resolvedUpdatedAt`;
    - a soft delete sets `deletedAt` and `body: undefined`, and a thread whose comments are all deleted gets `deletedAt`.
    The room applies each op the way BlockNote's `YjsThreadStore` does.
  - `commentMarkKey(threadId: string): string` = `comment--` + y-prosemirror's `hashOfJSON({ type: 'comment', attrs: { orphan: false, threadId } })`; `COMMENT_MARK_ATTRS(threadId) = { orphan: false, threadId }`.
  - `validateCommentBody(input: unknown, opts: { allowEmpty: boolean }): { ok: true; blocks: Block[]; text: string; mentions: string[] /* user ids */ } | { ok: false; code: 'invalid_comment' | 'comment_too_large'; params?: { max: number } }`. The comment schema allows paragraph, bulletListItem, numberedListItem, image and file blocks, plus styled text, link and `mention` inline content. A body is at most 16 KB of JSON and 10,000 characters of text (F22); attachments are URLs. `text` is `blocksToSearchText(blocks)` (F1). Whether a mention id is listable is checked by the room (below).
  - Limits: `MAX_THREADS_PER_PAGE = 1000` (reaction-only threads count; F22), `MAX_COMMENTS_PER_THREAD = 200`, `MAX_THREADS_MAP_BYTES = 1_048_576` (the encoded `threads` map; F22). A reaction emoji is one grapheme and ≤ 16 UTF-16 units.
- Produces (worker):
  - `type ThreadOp = { op: 'create'; thread_id: string; comment_id: string; meta: ThreadMeta; body: unknown; reaction?: string } | { op: 'add_to_document'; thread_id: string; selection: { anchor: unknown; head: unknown } /* Y.RelativePosition JSON */ } | { op: 'add'; thread_id: string; comment_id: string; body: unknown } | { op: 'edit'; thread_id: string; comment_id: string; body: unknown } | { op: 'delete_comment'; thread_id: string; comment_id: string; soft: boolean } | { op: 'delete_thread'; thread_id: string } | { op: 'resolve' | 'unresolve'; thread_id: string } | { op: 'react' | 'unreact'; thread_id: string; comment_id: string; emoji: string }`.
  - `PageRoom.threadOp(op: ThreadOp, by: { id: string; name: string; level: Level }): Promise<{ ok: true; thread: ThreadData } | { ok: false; status: number; code: ErrorCode; params?: ErrorParams }>`. It runs in the room's write queue in this order:
    1. Check the op against the Y doc and the rights in Global Constraints. Refuse with `comments_full` when the encoded `threads` map would pass `MAX_THREADS_MAP_BYTES` (F22).
    2. Run one D1 batch: the thread/comment rows, a check that every mention id is in the actor's listable set (`listableUserSql`; otherwise `invalid_comment`, the same as an unknown id; F24), `notifyCommentSql`, and the `inbox_seq` bump.
    3. Only after D1 succeeds, apply one Yjs transaction on `threads` (plus the mark for `add_to_document`), with the comment's `metadata = { author: { id, name } }` (F24). The normal update path broadcasts it.
    A D1 failure answers `503 comment_save_retry` and changes nothing. D1 is the source of truth (F23): a `create`/`add` (or any op) whose effect D1 already holds writes nothing to D1; when the map lacks that thread or comment, the room applies the Yjs half from the D1 rows and answers the stored thread, so retries converge.
  - `threadsWriteRefused(doc: Y.Doc, update: Uint8Array): boolean` (`worker/src/rooms/threads-guard.ts`, F2): decodes the update with `Y.decodeUpdate` and is true when any new item or deletion sits under the `threads` root (nested items resolve to their root through the doc store); items the doc already holds pass. `handleMessage` calls it on every update from a writable socket; a refused update closes the socket with 4400, logs `ROOM_THREADS_WRITE_REFUSED`, and is not applied.
  - `add_to_document`: both relative positions must resolve inside the inline content of one block, and the range must not be empty (otherwise `comment_range_invalid`). Every `Y.XmlText` segment between them gets `format(index, length, { [commentMarkKey(t)]: COMMENT_MARK_ATTRS(t) })`. The quote (≤ 300 characters) is saved to `comment_threads.quote` and to the thread metadata.
  - A `property` anchor needs a row page, an existing property whose type is not title, formula, rollup or unique_id, and a non-empty value (else `comment_anchor_invalid`). A `block` anchor needs the block to exist. A database page refuses every op with `database_has_no_content`.
  - `notifyCommentSql(db, input: { pageId; threadId; commentId; actor; mentions: string[]; earlierAuthors: string[]; newThread: boolean; snippet: string }): D1PreparedStatement[]`. It writes one row per recipient, with priority mention > reply > comment:
    - mentioned users → `mention`;
    - the thread's earlier authors → `reply`;
    - the page's `created_by`, for a new thread → `comment`.
    The snippet is the comment's `blocksToSearchText` text (F1). It bumps `users.inbox_seq` for the same set. Every insert selects its recipients through `recipientsSql`.
  - `recipientsSql(page: string, users: string, actor: string): string` (F21): an SQL fragment over the bound parameters it names (`page` = the page id parameter, `users` = a JSON array parameter, `actor` = the actor id parameter):
    ```sql
    SELECT u.value AS user_id FROM json_each(<users>) u
    JOIN users ru ON ru.id = u.value AND ru.status = 'active' AND ru.disabled_at IS NULL
    JOIN pages rp ON rp.id = <page> AND rp.trashed_at IS NULL
    WHERE u.value <> <actor> AND ${rankOnPageSql('rp', 'u.value')} >= 1
    ```
    Tasks 6 and 8 insert through it.
  - REST under `/api/pages/:id/threads` follows BlockNote's `RESTYjsThreadStore` paths. JSON bodies are ≤ 32 KB, and ids are optional and client-generated (UUID v4). Every write needs the web session (`me.via === 'session'`, else 403 `account_session_required`; F26):
    - `POST /` `{ id?, initialComment: { id?, body }, metadata: ThreadMeta, reaction? }` → `ThreadData`;
    - `POST /:t/addToDocument { selection: { prosemirror, yjs: { anchor, head } } }`;
    - `POST /:t/comments { id?, comment: { body } }`;
    - `PUT /:t/comments/:c { comment: { body } }`;
    - `DELETE /:t/comments/:c?soft=true|false`;
    - `DELETE /:t`;
    - `POST /:t/resolve`; `POST /:t/unresolve`;
    - `POST /:t/comments/:c/reactions { emoji }`; `DELETE /:t/comments/:c/reactions/:emoji`;
    - `GET /:t` (`view`; tokens allowed; built from the D1 copy for the Inbox: `{ thread: ThreadData & { quote } }`, author names from the comment rows' `users.name`).
    Each write costs `requireUser` + `pageAccess` (one D1 call) + one `threadOp` RPC.
  - `AuthUser.inbox_seq: number` (the session and token SELECTs add `u.inbox_seq`).
  - `POST /api/files?page=<id>&for=comment` accepts `comment` level. Other uploads keep Plan 3's rule.
  - `PATCH /api/pages/:id { comments_top?: 'show' | 'off'; comments_inline?: 'margin' | 'minimal' }` (`edit`, no `changes` row, like `font`); `PageMeta` (worker) and `patchPage`'s meta key list gain both, so `sendPageMeta` reaches open editors (F39). Task 5 adds them to the web `PageMeta`.
- New error codes (Turkish):
  - `thread_not_found` 404 "Yorum dizisi bulunamadı.";
  - `comment_not_found` 404 "Yorum bulunamadı.";
  - `invalid_comment` 400 "Yorum geçersiz.";
  - `comment_too_large` 413 "Yorum çok uzun (en çok {max} karakter).";
  - `comments_full` 413 "Bu sayfadaki yorumlar sınıra ulaştı; eski dizileri silin ya da çözün." (F22);
  - `comment_range_invalid` 400 "Satır içi yorum tek bir bloğun içindeki metne eklenebilir.";
  - `comment_anchor_invalid` 400 "Buraya yorum eklenemez.";
  - `thread_limit` 409 "Bu sayfada en çok {max} yorum dizisi olabilir.";
  - `thread_full` 409 "Bir yorum dizisinde en çok {max} yorum olabilir.";
  - `comment_save_retry` 503 "Yorum kaydedilemedi; biraz sonra yeniden deneyin.";
  - `invalid_reaction` 400 "Tepki geçersiz."

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/comments.test.ts`:
    - `validateCommentBody keeps a user mention and returns its id`;
    - `a heading block → invalid_comment; 10,001 characters → comment_too_large {max: 10000}; 16 KB + 1 of JSON → comment_too_large`;
    - `an empty body passes only with allowEmpty`;
    - `the returned text leaves out a page mention's label` (F1);
    - `threadToY then yToThread round-trips a thread with 2 comments and 2 reactions`.
  - `web/test/ythreads-golden.test.ts` (jsdom; imports `@blocknote/core/yjs`):
    - `threadToY writes the same keys and values as BlockNote's threadToYMap`;
    - `yToThread reads a thread that BlockNote's YjsThreadStore created, replied to and reacted to`;
    - `commentMarkKey equals y-prosemirror's key for the comment mark`.
  - `worker/test/threads-guard.test.ts`:
    - `an update that adds a thread, edits a comment or deletes one is refused`;
    - `a body update passes; a sync update carrying threads the doc already holds passes`.
  - `worker/test/comments.test.ts`:
    - `a commenter creates a page thread; the room's threads map and D1 (comment_threads, comments) both hold it, with the author's name in the comment metadata`;
    - `an open editor socket receives the new thread live` (`connectRoom`);
    - `an editor socket that adds a thread or deletes a comment is refused; D1 and the map are unchanged` (F2);
    - `addToDocument marks the selected text of one block; a range across two blocks → comment_range_invalid`;
    - `a viewer cannot comment (403); a commenter replies, reacts and resolves but cannot delete the thread; an edit_content user can`;
    - `only the author edits a comment; the author or an editor deletes it; a soft delete keeps the thread`;
    - `a mention in a comment notifies the mentioned member once; a mentioned guest without access gets nothing`;
    - `a mention of a person outside a guest's listable set → invalid_comment, the same answer as an unknown id` (F24);
    - `a reply notifies earlier authors and the page creator, never the actor`;
    - `a pending account and a disabled account are never notified` (F21);
    - `inbox_seq moves once for each notified user`;
    - `a retried create with the same ids answers the stored thread and writes nothing`;
    - `a failure injected after the D1 batch leaves D1 with the thread and the map without it; the retry adds it to the map and writes nothing to D1` (F23);
    - `a D1 failure applies nothing to the room (comment_save_retry)`;
    - `a body replace and a history restore leave the threads map untouched`;
    - `a locked page accepts comments; a trashed page refuses them`;
    - `a property thread on a formula property → comment_anchor_invalid; on an empty Durum → comment_anchor_invalid`;
    - `the 1,001st thread → thread_limit {max: 1000}; reaction-only threads count`;
    - `a write that takes the threads map over 1 MB → comments_full` (F22);
    - `a page at the comment budget still takes body edits and writes snapshots` (F22);
    - `a token caller's thread write → account_session_required; its GET /:t answers` (F26);
    - `purging the page deletes its threads, comments and notifications` (through `purgeStatements`, both the cron and "Kalıcı olarak sil"; F37);
    - `a database page refuses threads with database_has_no_content`;
    - `GET /:t returns the thread from D1 to a viewer; an invisible page → 404`;
    - `PATCH comments_top reaches an open editor as meta; copyPagesSql copies comments_top and comments_inline` (F39, F11).
  - `files.test.ts`: `a commenter uploads with for=comment; without it → 403`.
  - `purge.test.ts`: the rows-written pin re-measured with `comment_threads` in `purgeStatements` (F37).
  - `quota.test.ts`: `a comment write is 1 D1 call and 1 RPC in the Worker; the room's batch reads ≤ 30 and writes ≤ 12 rows` (record).
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- comments && npm test -w web -- ythreads-golden && npm test -w worker -- comments threads-guard files purge quota`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `npm run typecheck && npm test`. Expected: PASS. Add a `node worker/bench/mcp-cpu.mjs` case for a thread write with the RPC stubbed (Workers estimate ≤ 10 ms), and `worker/bench/room-cpu.mjs` with the decode cost of `threadsWriteRefused` per message for a 4 KB typing update and a 200 KB sync update (record in spec §12; F2).
- [ ] **Step 5: Update the spec (P6-R4).**
  - §4: replace the `comments` and `notifications` lines with the 0023 shapes. Add a `comment_threads` line (anchor, block or property, quote, resolve fields), and note "çözülme dizide tutulur" on `comments`. List the `notifications` kinds `mention|comment|reply|assigned|share` with `archived_at`. Add `users.inbox_seq` and `pages.comments_top/comments_inline`. Add the sentence "0001'deki iki tablo hiç yazılmamıştı; 0023 onları yeniden kurar (P6-R4)."
  - §3: PageRoom gains "yorum dizileri `threads` haritasında; yazmalar REST → `threadOp`, önce D1 sonra Yjs; D1 asıl kaynaktır, yeniden deneme eksik Yjs yarısını uygular; soketten `threads` yazımı reddedilir (4400)".
  - §12: the comment write costs and the room decode cost from Steps 1 and 4; the 1 MB `threads` budget.
- [ ] **Step 6: Commit.** `git commit -m "feat(comments): comment threads in the page room with REST, D1 copy and comment notifications"`

### Task 4: Comments in the editor — inline and block comments, composer, reactions, mentions and files

**Files:**
- Create: `web/src/comments/thread-store.ts`, `web/src/comments/comment-schema.ts`, `web/src/comments/anchors.ts`, `web/src/comments/BlockComments.tsx`, `web/src/comments/ReactionChips.tsx`, `web/src/comments/comments.css`
- Create tests: `web/test/thread-store.test.ts`, `web/test/comment-anchors.test.ts`, `e2e/collab-comments.spec.ts`
- Modify: `web/src/page/IconPicker.tsx` (exports its internal `EmojiPanel`; F41), `web/src/editor/PageEditor.tsx` (`CommentsExtension`, `FloatingComposerController`, `FloatingThreadController`), `web/src/editor/room.ts` (exposes the Y doc and the caller's level), `web/src/editor/Toolbar.tsx` ("Yorum", "Tepki ekle"), `web/src/editor/BlockMenu.tsx` ("Yorum"), `web/src/editor/MediaPanel.tsx` ("Yorum" on media), `web/src/editor/shortcuts.ts` (⌘/Ctrl+Shift+M), `web/src/editor/mention-menus.tsx` (also mounted in the comment editor), `web/src/editor/dictionary.ts` (comment string overrides), `web/src/api.ts` (`threads.*`), `web/src/theme.css` (`--comment-bg`, `--comment-bg-active`, `--comment-underline`), `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/test/contrast-lib.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (page "Yorumlu sayfa": an inline thread with a reply and a 👍, an image with a block thread)

**Interfaces:**
- Consumes: Task 3 REST, `THREADS_MAP`, `ThreadMeta`, `CommentMeta`; BlockNote `CommentsExtension({ threadStore, resolveUsers, schema })`, `YjsThreadStoreBase`, `DefaultThreadStoreAuth`, `Thread` (with its own reaction UI); y-prosemirror `ySyncPluginKey`, `absolutePositionToRelativePosition`; `api.users()`, `uploads.ts` (with `for=comment`), `toast`, `errorText`; the editor schema's block specs (`BLOCK_SPECS` and Plan 5/Task 11 custom blocks); `EmojiPanel` (`web/src/page/IconPicker.tsx`).
- Produces:
  - `api.threads` (in `web/src/api.ts`, one method per Task 3 route: `create`, `addToDocument`, `add`, `edit`, `deleteComment`, `deleteThread`, `resolve`, `unresolve`, `react`, `unreact`, `get`); `type ThreadsApi = typeof api.threads`.
  - `class ErnThreadStore extends YjsThreadStoreBase`, constructor `(pageId: string, threads: Y.Map<any>, auth: ThreadStoreAuth, request: ThreadsApi)`.
    - Every write calls Task 3's REST with ids from `crypto.randomUUID()`.
    - `addThreadToDocument` sends the selection as Yjs relative positions, computed the way `RESTYjsThreadStore` does (`absolutePositionToRelativePosition(pos, binding.type, binding.mapping)` → `Y.relativePositionToJSON`).
    - A refused request shows `toast(errorText(e))` and rejects, so the composer keeps its text.
    - Reads come from the synced Y map (the base class).
  - `auth = new DefaultThreadStoreAuth(me.id, rank(level) >= rank('edit_content') ? 'editor' : 'comment')`. Below `comment`, the extension still renders threads, but there is no toolbar button, block menu item, shortcut or composer.
  - `resolveUsers(ids)` takes names from the threads' comment `metadata.author` first (F24), then from `api.users()`; a guest therefore sees every author's name without an extra request.
  - `commentAnchorFor(type: string, specs: Record<string, { content: string }>): 'text' | 'block'` (`web/src/comments/anchors.ts`, F42): derived from the editor schema, not a list: a block whose spec has `content !== 'inline'` anchors as `block`, except tables, which anchor as `text`. This covers image, file, video, pdf, bookmark, divider, equation, mermaid, Plan 5's `database`, `subpage`, `pageLink`, `toc`, `breadcrumb` and Task 11's `button`.
  - `commentSchema`: paragraph, bulletListItem, numberedListItem, image, file, plus our `mention` inline content. The "@" menu lists people and pages (`mention-menus` entries). Images and files upload with `for=comment` under the commented page.
  - Entry points:
    - selection toolbar "Yorum", hidden when the selection spans blocks (parity "tek blok içinde");
    - ⌘/Ctrl+Shift+M, which does nothing across blocks;
    - block menu "Yorum": `commentAnchorFor` decides: a `text` block gets its whole inline content selected, and a `block` one makes a `block`-anchored thread;
    - the media panel's "Yorum".
  - `BlockComments`: for `block` threads, a speech-bubble badge with the open-thread count at the block's right edge (`[data-id="<block>"]`). A click opens a `Popover` with those threads (`Thread`) and a reply box.
  - Reactions (F41): BlockNote's own `Thread` reaction UI on comments (no direct `frimousse` import). Text reactions: the toolbar "Tepki ekle" opens `EmojiPanel` in a `Popover` and creates a thread `{ anchor: 'text', quote, reaction_only: true }` with `reaction` and an empty body. `ReactionChips` draws such threads as an emoji chip with a count at the line's end; a click adds or removes the viewer's reaction. There is no composer.
  - Highlight: open text threads draw `--comment-bg` with a 2 px `--comment-underline`, and the selected thread draws `--comment-bg-active`. Resolved and orphaned threads draw nothing. Light and dark tokens keep text ≥ 4.5:1.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | toolbar | "Yorum", "Tepki ekle" | "Comment", "Add reaction" (N) |
  | composer | "Yorum ekle…", "Yanıtla…", "Gönder", "İptal", "Bu yorum silinsin mi?" | "Add a comment…", "Reply…" (N), "Send", "Cancel", "Delete this comment?" (O) |
  | thread menu | "Düzenle", "Sil", "Çöz", "Yeniden aç", "Diziyi sil", "Yorum bağlantısını kopyala" | "Edit", "Delete", "Resolve", "Re-open" (N), "Delete thread" (O), "Copy link to comment" (N) |
  | states | "(düzenlendi)", "Bu yorum silindi", "{name} çözdü" | "(edited)" (N), "This comment was deleted", "Resolved by {name}" (O) |
  | block | "Yorum", "{n} yorum" | "Comment" (N), "{n} comments" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `thread-store.test.ts`:
    - `createThread posts the metadata and both ids, and resolves with the server's thread`;
    - `a refused request shows a toast and rejects`;
    - `addThreadToDocument sends the selection as relative-position JSON` (a stubbed binding);
    - `a commenter's auth cannot delete a thread; an editor's can`;
    - `resolveUsers names an author from comment metadata without calling api.users()`.
  - `comment-anchors.test.ts`: `image, database, subpage, pageLink, toc and breadcrumb anchor as block; paragraph and table as text` (F42; Task 11 adds `button`).
  - `e2e/collab-comments.spec.ts` (two browsers, owner and member):
    - `select a word, "Yorum", type and send: the word is highlighted in both browsers within 2 s`;
    - `⌘⇧M on a selection opens the composer`;
    - `"Yorum" is hidden for a selection across two blocks`;
    - `reply, react 👍, resolve; re-open from the thread menu`;
    - `@ in a comment lists people; the sent comment shows the mention chip`;
    - `an image attached to a comment loads`;
    - `"Yorum" on an image block adds a badge with 1; the badge opens the thread`;
    - `"Yorum" on a sub-page block makes a block thread`;
    - `a guest sees the owner's name on the owner's comment`;
    - `a commenter (comment level) comments but cannot type in the page`;
    - `a viewer sees threads and no composer or "Yorum" button`;
    - `"Tepki ekle" on a selection shows a 👍 chip; the other browser's click makes it 2`;
    - `deleting the commented sentence removes the highlight and keeps the thread`.
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- thread-store comment-anchors && npx playwright test --project collab e2e/collab-comments.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `comment-composer`, `comment-thread-open`, `comment-thread-resolved` (thread menu open), `comment-block-badge`, `comment-reaction-picker`, `comment-viewer` (`who` the viewer seed). Run as in Task 2. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): inline, block and text-reaction comments in the editor"`

### Task 5: Comments panel, page discussions, row and property comments, the "Yorumlar" button, page comment options

**Files:**
- Create: `web/src/comments/CommentsPanel.tsx`, `web/src/comments/panel-model.ts`, `web/src/comments/PageDiscussion.tsx`, `web/src/comments/CommentMargin.tsx`, `web/src/comments/PropertyComments.tsx`, `web/src/page/CustomizePage.tsx`
- Create tests: `web/test/panel-model.test.ts`, `e2e/collab-comments-panel.spec.ts`
- Modify: `web/src/shell/Topbar.tsx` ("Yorumlar" button between Paylaş and Geçmiş; "⋯ › Sayfayı özelleştir" for `edit`), `web/src/page/PageView.tsx` (discussion under the title; margin column), `web/src/page/page-state.ts` + `web/src/api.ts` (`comments_top`, `comments_inline` on `PageDetail` and `PagePatch`), `web/src/database/RowProperties.tsx` (property comment icon and count; the discussion under the properties), `web/src/database/peek/Peek.tsx` (Plan 5 Task 9's side and center peek: the "Yorumlar" button in the peek header, the discussion under the properties and the panel; F27), `web/src/editor/room.ts` (`PageMeta` and `parseRoomMessage` gain `comments_top`, `comments_inline`; F39), `web/src/router.ts` (`?thread=<id>` selects a thread when the page or the peek opens, also with `?peek=<row>`), `web/test/router.test.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`

**Interfaces:**
- Consumes: Task 4 store and extension (`useThreads`, `selectThread(id, true)`, the extension store's `threadPositions`); Task 3 `PATCH /api/pages/:id { comments_top, comments_inline }` and the worker `PageMeta` fields; Plan 5 `RowProperties` layout (`layoutSections(schema, layout, values)` in `shared/src/views/layout.ts`) and `Peek.tsx` (paths as Plan 5 shipped them; re-check at dispatch).
- Produces:
  - `orderThreads(threads: ThreadData[], ctx: { positions: Map<string, number>; blockOrder: string[]; schemaOrder: string[] }): ThreadData[]`. Page threads come first, newest first; then property threads in schema order; then text and block threads in document order. A thread with no position (orphaned) goes last.
  - `filterThreads(threads: ThreadData[], f: { status: 'open' | 'resolved'; author: string | null }): ThreadData[]`. `author` keeps a thread if any comment in it is by that person (O). Deleted threads are dropped.
  - `CommentsPanel`: a right panel 400 px wide (O), toggled by the topbar "Yorumlar" button (`MessageSquare` with the open count). It has "Açık" / "Çözülmüş" tabs and a "Kişi" filter listing this page's authors. Each thread is shown with `Thread` under its quote line. An orphaned thread is grouped under "Bağlamı silinmiş" with its saved quote. A click scrolls to the thread and selects it. The panel needs the editor: pages, row pages and rows open in the peek (F27; the peek header carries the same button and opens the panel beside the peek). Database pages show no button.
  - `PageDiscussion`: under the title (on row pages and in the peek: under the properties). It lists open `page` threads and offers "Yorum ekle…" to `comment`+. It is hidden when `comments_top = 'off'`; the panel still lists those threads.
  - `CommentMargin`: when `comments_inline = 'margin'` and the page area is ≥ 1,180 px wide (O), open text and block threads render in a right column at their mark's height, and collisions push down. Otherwise ('minimal', or a narrower page) a bubble with a count sits at the end of each block that has threads, and a click opens the floating thread.
  - `PropertyComments`: on a row page and in the peek, each eligible property (not title, formula, rollup or unique_id) with a value shows a comment icon on hover, or its open count when it has threads. A click opens a popover with its threads and a composer (`{ anchor: 'property', property }`).
  - `CustomizePage` (`edit`): "Sayfa tartışmaları: Göster | Kapalı"; "Satır içi yorumlar: Metnin yanında | Yalnız simge". Task 6 adds "Geri bağlantılar". A change writes no `changes` row (as `font`) and reaches open editors through `sendPageMeta`: Task 3 added the fields to the worker `PageMeta` and `patchPage`'s meta keys, and this task adds them to `web/src/editor/room.ts` (`PageMeta`, `parseRoomMessage`), so an open editor applies them live (F39).
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | topbar | "Yorumlar", "{n} açık yorum", "Sayfayı özelleştir" | "Comments" (N), "{n} open comments" (O), "Customize page" (N) |
  | panel | "Açık", "Çözülmüş", "Kişi", "Herkes", "Bağlamı silinmiş", "Bu sayfada açık yorum yok", "Çözülmüş yorum yok", "Paneli kapat" | "Open", "Resolved" (N), "Person", "Everyone", "Context deleted", "No open comments", "No resolved comments", "Close panel" (O) |
  | discussion | "Yorum ekle…" | "Add a comment…" (N) |
  | property | "Yorum ekle", "{n} yorum" | "Comment" (N), "{n} comments" (O) |
  | customize | "Sayfa tartışmaları", "Göster", "Kapalı", "Satır içi yorumlar", "Metnin yanında", "Yalnız simge" | "Page discussions" (N), "Show" (O), "Off" (N), "Inline comments" (N), "Next to text" (O), "Minimal" (N) |

- [ ] **Step 1: Write the failing tests.**
  - `panel-model.test.ts`:
    - `page threads come first, then property threads, then text threads in document order, orphans last`;
    - `the resolved filter shows only resolved threads`;
    - `the author filter keeps threads with any comment by that person`.
  - `router.test.ts`: `?thread=<id> parses onto the page route`; `?peek=<row>&thread=<t> parses both` (F27).
  - `e2e/collab-comments-panel.spec.ts`:
    - `the Yorumlar button shows 2 open; the panel lists both; resolving one moves it to Çözülmüş`;
    - `the Kişi filter keeps the member's thread only`;
    - `a click in the panel scrolls to the highlighted text`;
    - `a page discussion comment appears under the title in the other browser`;
    - `Sayfayı özelleştir › Sayfa tartışmaları: Kapalı hides the discussion for everyone; the panel still lists it`;
    - `Yalnız simge shows a bubble at the block instead of the margin thread; at 1,280 px the margin falls back to bubbles`;
    - `on a row page a comment on Durum shows a count next to it; the title property has no comment icon`;
    - `after an AI replaces the body, the thread stays in the panel with its quote and no highlight`;
    - `/p/<id>?thread=<t> opens with that thread selected`;
    - `a row opened in the side peek shows the Yorumlar button, the discussion under its properties and a property comment; ?peek=<row>&thread=<t> opens the peek with that thread selected` (F27);
    - `Sayfa tartışmaları: Kapalı set in one browser hides the discussion in the other browser's open editor without a reload` (F39).
- [ ] **Step 2: Run and see them fail.** `npm test -w web -- panel-model router && npx playwright test --project collab e2e/collab-comments-panel.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `comments-panel-open`, `comments-panel-resolved`, `comments-panel-orphan`, `page-discussion`, `comments-margin` (1920 px only), `comments-minimal`, `customize-page`, `row-property-comment`, `peek-comments`. Run as in Task 2. Expected: PASS, 0 findings.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): comments panel, page discussions, property comments and page comment options"`

### Task 6: Mention, assignment and share notifications; backlinks (migration 0024)

**Files:**
- Create: `worker/migrations/0024_links.sql`, `shared/src/blocks/refs.ts`, `worker/src/rooms/refs.ts`, `worker/src/pages/backlinks.ts`, `web/src/page/Backlinks.tsx`
- Create tests: `shared/test/refs.test.ts`, `worker/test/refs.test.ts`, `worker/test/assign-notify.test.ts`, `e2e/collab-backlinks.spec.ts`
- Modify:
  - shared: `shared/src/blocks/index.ts`, `shared/src/database/schema.ts` + `types.ts` (people config gains `notify: 'all' | 'users' | 'none'`; `normalize` reads a missing `notify` as `'all'`; F44);
  - room: `worker/src/rooms/schedule.ts` (the clock gains `flushActors`; F19), `worker/src/rooms/page-room.ts` (`d1Copy` appends ref statements; a `refs` table in the room's SQLite; `PageMeta` gains `backlinks`; F39);
  - notifications: `worker/src/comments/notify.ts` (`recipientsSql` shared), `worker/src/databases/rows.ts` + `workspace-do.ts` (assignment notifications in the write batches of `createRows`, `writeValues`, `moveRows` and `submitForm`; F20), `worker/src/acl/share.ts` (`putShare` writes kind `share`; F45);
  - backfill: `worker/src/databases/backfill.ts` (Task 1's job also writes the baseline `page_links`; F17);
  - pages: `worker/src/pages/routes.ts` (`GET /api/pages/:id/backlinks`), `worker/src/pages/write.ts` (`pageDetail` reads the backlink count and the first 20 in its D1 batch (F35); `patchPage` accepts `backlinks` and adds it to its meta key list (F39); `purgeStatements` deletes `page_links WHERE from_id IN set OR to_id IN set` (F37)), `worker/src/pages/duplicate.ts` (`copyPagesSql` copies `backlinks` like `font`; F11);
  - MCP: `worker/src/mcp/tools.ts` (`fetch` shows the people `notify` config in properties; F44);
  - web: `web/src/database/PropertyMenu.tsx` (people: "Bildirim", written as a schema `update` op with `if_schema_version`), `web/src/editor/room.ts` (`PageMeta`, `parseRoomMessage` gain `backlinks`), `web/src/api.ts` (`PageDetail.backlinks`), `web/src/page/PageView.tsx`, `web/src/page/CustomizePage.tsx`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`;
  - `worker/test/purge.test.ts` (re-measure the rows-written pin), spec §4 and §9.
  - `worker/src/index.ts` and `worker/src/cron-budget.ts` stay unchanged: there is no separate refs job (F17, F36).

**Migration 0024:**

```sql
CREATE TABLE page_links (from_id TEXT NOT NULL, to_id TEXT NOT NULL, PRIMARY KEY (to_id, from_id)) WITHOUT ROWID;
CREATE INDEX page_links_from ON page_links (from_id);
ALTER TABLE pages ADD COLUMN backlinks TEXT NOT NULL DEFAULT 'popover' CHECK (backlinks IN ('expanded', 'popover', 'off'));
```

**Interfaces:**
- Consumes: Task 3 `notifications`, `inbox_seq`, `recipientsSql`, `PageMeta`; Task 1 `Workspace.backfill()`, `blocksToSearchText`; Plan 3 `d1Copy`/`flushStatements`, the room clock (`worker/src/rooms/schedule.ts`); Plan 4 `createRows`, `writeValues`, `Workspace.updateSchema` (`PATCH /api/databases/:id/schema`, `if_schema_version`); Plan 5 `moveRows`, `submitForm`; `putShare`; PR #8 `purgeStatements`.
- Produces:
  - `blockRefs(blocks: Block[]): { pages: string[]; users: { block: string; user: string; text: string }[] }`. `pages` = page mentions, `page-link` blocks and inline links whose path is `/p/<uuid>` (any origin), deduplicated, at most 1,000. `subpage` blocks, Plan 5 `database` blocks, image/file sources and links to the page itself are left out (parity: "görsel bağlantısı geri bağlantı oluşturmaz"). `users` = user mentions with their block id and the block's `blocksToSearchText` text (≤ 200 characters; F1), at most 500.
  - The room clock gains `flushActors: string[]` (F19): the editors since the last successful D1 copy, in first-edit order, reset after the copy succeeds.
  - `type RefState = { pages: string[]; users: string[] /* "<block>:<user>" */ } | null`. `refStatements(db: D1Database, pageId: string, refs: ReturnType<typeof blockRefs>, prev: RefState, actors: string[]): { statements: D1PreparedStatement[]; next: RefState }`:
    - A changed page set → `DELETE FROM page_links WHERE from_id = ?` + one `INSERT … SELECT FROM json_each`.
    - New user keys → kind `mention` (block id, snippet) through `recipientsSql`, plus the `inbox_seq` bump. A recipient is skipped only when they are the window's only editor (`actors` = `[recipient]`); the notification's actor is the first editor in `actors` other than the recipient (F19).
    - `prev === null` (the first flush after the upgrade, or a new room) is a **baseline**: links are written and no notification is made.
    - Nothing changed → no statement (the D1 copy stays at 3 rows written).
    The room appends these statements to its flush batch and stores `next` only after the batch succeeds. MCP and REST content writes flush through the same path, so they notify the same way.
  - Assignment (F20): a write that adds users to a people property with `notify ≠ 'none'` inserts kind `assigned` (row id, property id, snippet = the row title) for the added users, in the write's batch, with recipients filtered by `recipientsSql` on the row. Writers that notify: `createRows`, `writeValues` (cells, paste, fill-down, MCP), `moveRows` (board or group by person), `submitForm` and `createFromTemplate` (Task 8). Writers that never notify: `importRows` (both forms, Task 10), duplicates, version restore, `change_type` and `writeTemplateValues` (Task 8). `'all'` and `'users'` behave the same until groups exist (Aşama 2).
  - People `notify` config (F44): written through the schema-edit path (`PATCH /api/databases/:id/schema` → `Workspace.updateSchema`, an `update` op with `config`, guarded by `if_schema_version`, P4-R81/R82), so it moves `schema_version`.
  - Share (F45): `putShare` that gives `u:<id>` a level ≥ `view` where they had none inserts kind `share` (snippet = the page title) in its batch, through `recipientsSql`. Grants to `w`, `tm:` and `to:` notify nobody.
  - `GET /api/pages/:id/backlinks` (`view`) → `{ pages: { id, title, icon, kind }[] }`: linking pages the reader can see, live, newest `edited_at` first, ≤ 200. Hidden ones are neither listed nor counted. The popover and the expanded list load it when opened.
  - `PageDetail.backlinks: { mode: 'expanded' | 'popover' | 'off'; count: number; first: { id, title, icon, kind }[] /* ≤ 20 */ }` (F35): when `backlinks <> 'off'`, `pageDetail` reads the visible count and the first 20 in its existing D1 batch, so opening a page costs no extra request; `'off'` reads nothing.
  - `PATCH /api/pages/:id { backlinks: 'expanded' | 'popover' | 'off' }` (`edit`, no `changes` row); the worker and web `PageMeta` carry it (F39).
  - `Workspace.backfill()` (Task 1) also writes each page's baseline `page_links` from `blockRefs`, never notifications (F17).
  - `Backlinks` under the title:
    - 'popover' → "{n} geri bağlantı" (the count from `PageDetail`) opening a list;
    - 'expanded' → the first 20 inline, "Tümünü göster" loads the rest;
    - 'off' → nothing.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | backlinks | "{n} geri bağlantı", "Geri bağlantılar", "Genişletilmiş", "Açılır pencerede", "Kapalı", "Tümünü göster" | "{n} backlinks", "Backlinks", "Expanded", "Show in popover", "Off" (N), "Show all" (O) |
  | people notify | "Bildirim", "Kullanıcılar ve gruplar", "Yalnız kullanıcılar", "Yok" | "Notify", "Users and groups", "Only users", "None" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/refs.test.ts`:
    - `page mentions, page-link blocks and /p/ links count; subpage blocks, database blocks, image sources and self links do not`;
    - `user mentions carry their block id and the block's search text cut to 200, without page labels`.
  - `worker/test/refs.test.ts`:
    - `a flush after adding @Üye notifies the member once; the next flush notifies nobody`;
    - `A mentions B, B types before the flush: B is notified by A` (F19);
    - `a person who mentions themself alone in the window is not notified`;
    - `a mention removed before the flush notifies nobody`;
    - `a mentioned guest without access gets nothing`;
    - `the first flush of an existing room is a baseline: links written, no notifications`;
    - `page_links follow the body: removing the mention removes the link`;
    - `an unchanged flush still writes 3 rows`;
    - `GET backlinks lists only pages the reader can see`;
    - `GET /api/pages/:id carries the visible backlink count and the first 20 in its batch; with backlinks off it reads none` (F35; rows read recorded);
    - `PATCH backlinks reaches an open editor as meta; copyPagesSql copies it` (F39, F11);
    - `an MCP update-page that adds a mention notifies like typing`;
    - `the backfill writes page_links for pages never opened and makes no notification` (F17);
    - `purging a page removes its links both ways` (both the cron and "Kalıcı olarak sil"; F37);
    - `sharing a page with a person notifies them (share); sharing with a teamspace does not` (F45).
  - `worker/test/assign-notify.test.ts`:
    - `adding the member to Sorumlu notifies them with kind assigned`, once per writer: `createRows`, `writeValues` (a cell, a paste, a fill-down), MCP `update-page` properties, `moveRows` (a board drag into the member's column), `submitForm` (F20);
    - `importRows, a row duplicate, a version restore and change_type notify nobody` (F20);
    - `notify none: nothing`;
    - `removing a person does not notify`;
    - `the actor assigning themselves gets nothing`;
    - `a member who cannot see the row gets nothing`;
    - `a pending account gets nothing` (F21);
    - `the notify config is a schema update: it moves schema_version, a stale if_schema_version → schema_conflict, a missing notify reads as all, MCP fetch shows it` (F44).
  - `purge.test.ts`: the rows-written pin re-measured with `page_links` (F37).
  - `e2e/collab-backlinks.spec.ts`:
    - `mentioning "Projeler" from a page shows "1 geri bağlantı" on Projeler; the popover opens the linking page`;
    - `Sayfayı özelleştir › Geri bağlantılar: Genişletilmiş lists them under the title`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- refs && npm test -w worker -- refs assign-notify purge && npx playwright test --project collab e2e/collab-backlinks.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `backlinks-popover`, `backlinks-expanded`, `property-people-notify`. Run as in Task 2. Expected: PASS, 0 findings. Spec §4 gains `page_links`, `pages.backlinks` and the people `notify` config (a schema edit; missing = `all`). Spec §9 gains "gövde bahsetmeleri D1 kopyasıyla (≤ 30 sn) bildirilir; bildiren, pencerede bahsi yazan kişidir (`flushActors`)". Spec §12 gains the `pageDetail` backlink rows read.
- [ ] **Step 5: Commit.** `git commit -m "feat(notifications,pages): mention, assignment and share notifications; backlinks"`

### Task 7: Inbox — API, grouped panel, actions, live badge, desktop notifications

**Files:**
- Create: `worker/src/inbox/inbox.ts`, `worker/src/inbox/routes.ts`, `web/src/inbox/inbox-store.ts`, `web/src/inbox/InboxItem.tsx`, `web/src/inbox/desktop-notify.ts`, `web/src/inbox/inbox.css`
- Create tests: `worker/test/inbox.test.ts`, `web/test/inbox-store.test.ts`, `web/test/desktop-notify.test.ts`, `e2e/collab-inbox.spec.ts`
- Modify:
  - worker: `worker/src/changes.ts` + `worker/src/pages/routes.ts` (`/api/changes` answers `inbox`), `worker/src/index.ts` (mount `/api/inbox`; the daily cron deletes archived notifications older than 180 days; F48), `worker/src/cron-budget.ts` (`CRON_D1_CALLS.notifications: 1`) + `worker/test/cron.test.ts`, `worker/src/users/routes.ts` (`PREF_VALUES.inbox_hidden` with a kinds-list validator in `parsePrefs`; F33);
  - web: `web/src/shell/InboxPanel.tsx` (rewritten), `web/src/shell/tree-sync.ts` (hands `inbox` to the store; in the desktop shell a hidden window polls every 60 s), `web/src/shell/Sidebar.tsx` (unread badge), `web/src/api.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/test/contrast-lib.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (member inbox: a mention, a reply, an assignment, a share);
  - desktop (F28): `desktop/src/preload.js` (`window.ernationDesktop.focusWindow()`), `desktop/src/main.js` (its IPC handler runs `win.show(); win.focus()`), `desktop/src/downloads.js` (`FILTERS` gain zip, csv and md, used by Task 9's downloads);
  - spec §4, §6, §9, §10, §12.

**Interfaces:**
- Consumes: Tasks 3 and 6 notifications and `inbox_seq`; Task 3 thread REST (`GET /:t`, reply, resolve) through Task 4's `api.threads`; Task 5 router `?thread=` and `?peek=`; `rankOnPageSql` (unchanged; F4); `window.ernationDesktop`.
- Produces:
  - Every `/api/inbox*` route needs the web session (`me.via === 'session'`, else 403 `account_session_required`; F26).
  - `GET /api/inbox?view=inbox|archive&unread=0|1&cursor=` → `{ items: InboxItem[]; unread: number; next_cursor: string | null }`, JSON built by D1, 50 per page, newest first. Items are left out (and not counted) when their page is trashed or the reader's rank on it is now below `view`, and when their kind is in `prefs.inbox_hidden`. `type InboxItem = { id; kind: 'mention' | 'comment' | 'reply' | 'assigned' | 'share'; page: { id; title; icon; kind; parent_title: string | null }; thread_id; comment_id; block_id; property_id; actor: { id; name; avatar }; snippet; created_at; read: boolean; archived: boolean }`. `parent_title` is filled only when the reader's rank on the parent is ≥ `view`, else `null` (F3).
  - `GET /api/inbox/count` → `{ unread: number }` (same rules, not archived). It scans at most the newest 100 unread items (F34); the badge shows "99+" above 99.
  - `POST /api/inbox/read { ids?: string[] /* ≤ 100 */; all?: true; read: boolean }` and `POST /api/inbox/archive { ids?: string[]; scope?: 'read' | 'all'; archived: boolean }` → `{ ok: true }`. Both touch only the caller's rows, write no `changes` row, and bump the caller's `inbox_seq` so their other windows refresh.
  - `/api/changes` answers `inbox: number` (`AuthUser.inbox_seq`) on every answer, also when `seq` is unchanged (row writes do not move `meta.seq`, P4-R83 I5). The idle poll stays at 5 rows read.
  - Prefs (F33): `inbox_hidden` is stored as a comma-separated string of kinds (e.g. `"mention,assigned"`); `parsePrefs` validates it against the five kinds with no duplicates; stored prefs stay ≤ 1 KB.
  - Cleanup (F48): the daily cron deletes notifications archived more than 180 days ago (O) in one D1 call, counted in `cron-budget.ts`.
  - `createInboxStore(deps: { list; count; read; archive; now })`: `unread`, `items(view, unreadOnly)`, `onInboxSeq(n)` (a rise refetches the count, and the list when the panel is open), and optimistic read/archive that rolls back with a toast.
  - Panel (`Popover`, 420 px, max height viewport − 80 px):
    - Header "Gelen Kutusu" with "⋯": Tümünü okundu say, Okunanları arşivle, Tümünü arşivle, and the kinds to show (writes `prefs.inbox_hidden`).
    - Tabs "Gelen Kutusu" / "Arşiv" and a "Yalnız okunmamış" toggle.
    - Items are grouped by page (header: icon, title, and `parent_title` when it is not `null`), newest first, with an unread dot. Hover actions: okundu/okunmadı and arşivle.
    - Comment kinds show the comment text, "Yanıtla…" (posts a reply) and "Çöz" ("Çözüldü" once resolved).
    - A click opens the page: at `#b-<block>` for mentions, with `?thread=<id>` for comments (a row's comment opens in the peek, `?peek=<row>&thread=<id>`; F27), the row page for assignments. It marks the item read.
  - Sidebar "Gelen Kutusu": a badge with the unread count (≥ 1; "99+" above 99), accessible name "Gelen Kutusu, {n} okunmamış".
  - `shouldNotify(item: InboxItem, s: { desktop: boolean; focused: boolean; startedAt: number; shown: Set<string> }): boolean` is true only in the desktop shell, only while the window is unfocused, only for items created after the app started, and once per item. `desktopNotify(item)` → `new Notification(title, { body: snippet, tag: id })`; a click calls `window.ernationDesktop.focusWindow()` when the shell offers it (feature-detected), else `window.focus()` (old shells 0.1.0–0.1.3; F28), and opens the item. In the desktop shell a hidden window polls `/api/changes` every 60 s (P6-R3; spec §9 keeps "gizliyken hiç yoklamaz" for the web). Notifications need an open window: on macOS, closing the window leaves no renderer and stops them (O; F28).
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | panel | "Gelen Kutusu", "Arşiv", "Yalnız okunmamış", "Tümünü okundu say", "Okunanları arşivle", "Tümünü arşivle", "Göster", "Okundu say", "Okunmadı say", "Arşivle", "Arşivden çıkar", "Yanıtla…", "Çöz", "Çözüldü", "Arşiv boş" | "Inbox", "Archive" (N), "Unread only" (O), "Mark all as read", "Archive read", "Archive all" (N), "Show" (O), "Mark as read", "Mark as unread", "Archive" (N), "Unarchive", "Reply…", "Resolve", "Resolved", "Nothing archived" (O) |
  | kinds | "Bahsetmeler", "Yorumlar ve yanıtlar", "Atamalar", "Paylaşımlar" | "Mentions", "Comments and replies", "Assignments", "Shares" (O) |
  | lines | "{actor} sizden bahsetti", "{actor} yorum yaptı", "{actor} yanıtladı", "{actor} sizi “{property}” alanına ekledi", "{actor} sizinle bir sayfa paylaştı" | "{actor} mentioned you" (N), "{actor} commented", "{actor} replied" (N), "{actor} added you to “{property}”", "{actor} shared a page with you" (O) |
  | badge | "{n} okunmamış", "99+" | "{n} unread", "99+" |
  | desktop | title "{actor} · {page}", body = snippet | same |

- [ ] **Step 1: Write the failing tests.**
  - `worker/test/inbox.test.ts`:
    - `the member's inbox lists a mention, a reply, an assignment and a share, newest first`;
    - `unread count; mark read; mark all read; archive read; archive all; unarchive`;
    - `an item on a page the member lost access to is neither listed nor counted; it returns with the access`;
    - `items on trashed pages are hidden and come back on restore`;
    - `a page shared directly with a guest under a private parent has parent_title null; a row-only reader's item on a row of a hidden database has parent_title null` (F3);
    - `prefs inbox_hidden "assigned" hides a kind from the list and the count; an unknown kind or a repeat → invalid_prefs` (F33);
    - `another user's notification ids are ignored`;
    - `a token caller → account_session_required` (F26);
    - `the count over 150 unread answers 100 and reads at most the newest 100` (F34; rows read recorded);
    - `the idle /api/changes poll still reads 5 rows and returns inbox, also when seq is unchanged`;
    - `the cron deletes notifications archived 181 days ago and keeps one archived 179 days ago` (F48);
    - `GET /api/inbox reads ≤ 120 rows for 50 items` (record).
  - `cron.test.ts`: the whole run's D1 calls include `notifications: 1` (F48).
  - `inbox-store.test.ts`: `a rising inbox number refetches the count once`; `a failed archive rolls back and toasts`.
  - `desktop-notify.test.ts`: `notifies only in the desktop shell, unfocused, once per item, never for items older than the start`; `a click calls focusWindow when the shell has it, else window.focus` (F28).
  - `e2e/collab-inbox.spec.ts` (two browsers):
    - `the owner mentions the member in a comment; within 15 s the member's badge shows 1; the Inbox lists it under the page; a click opens the page with the thread selected and clears the badge`;
    - `a reply typed in the Inbox appears in the thread`;
    - `Çöz in the Inbox resolves the thread`;
    - `Tümünü arşivle empties the list; Arşiv lists the items`;
    - `hiding Atamalar hides the assignment and lowers the count`;
    - `a comment on a row opens the row in the peek with the thread selected` (F27).
- [ ] **Step 2: Run and see them fail.** `npm test -w worker -- inbox cron && npm test -w web -- inbox-store desktop-notify && npx playwright test --project collab e2e/collab-inbox.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, including the desktop preload, IPC handler and `FILTERS` (no desktop test harness exists; the Task 12 live smoke covers the shell).
- [ ] **Step 4: Add Sweep screens and run.** Screens: `inbox-empty`, `inbox-items`, `inbox-reply`, `inbox-archive`, `inbox-menu`, `sidebar-inbox-badge`. Run as in Task 2. Expected: PASS, 0 findings.
- [ ] **Step 5: Update the spec (P6-R3, F28, F48).**
  - §9, the sidebar poll paragraph: add "İstisna (P6-R3): masaüstü uygulamasında gizli pencere 60 sn'de bir yoklar, böylece Gelen Kutusu bildirimleri işletim sistemi bildirimi olarak gelir (çalışan uygulama başına saatte en çok +60 istek); web uygulaması gizliyken yoklamaz."
  - §10: "Masaüstü bildirimleri: pencere odakta değilken yeni Gelen Kutusu öğeleri için (Plan 6). Bildirimler açık bir pencere ister; macOS'ta pencereyi kapatmak onları durdurur. Bildirime tıklamak pencereyi öne getirir (`focusWindow`; eski kabuklar `window.focus()`)."
  - §4: "Arşivlenmiş bildirimler 180 gün sonra günlük görevle silinir (P6-R56)."
  - §12: the Inbox costs; the hidden-poll budget (≈ 60 requests and 300 rows read per running hidden app per hour); the count's rows read.
- [ ] **Step 6: Commit.** `git commit -m "feat(inbox): grouped Inbox with actions, live badge and desktop notifications"`

### Task 8: Database templates (migration 0025)

**Files:**
- Create: `worker/migrations/0025_templates.sql`, `shared/src/database/templates.ts`, `worker/src/databases/templates.ts`, `web/src/database/templates/NewMenu.tsx`, `web/src/database/templates/TemplateBanner.tsx`, `web/src/database/templates/EmptyRowTemplates.tsx`
- Create tests: `shared/test/templates.test.ts`, `worker/test/templates.test.ts`, `e2e/database-templates.spec.ts`
- Modify:
  - DO (F10): `worker/src/databases/cache.ts` (templates stay in the cache as rows with `template: true`), `shared/src/query/run.ts` + `worker/src/databases/query.ts` (`runQuery` leaves templates out of views, counts, calculations, groups, charts, calendar, forms, linked views and peek order), `worker/src/databases/relations.ts` (partner lists and `mirror` never hold a template), `worker/src/databases/schema-ops.ts` (option deletes, property delete, `change_type` and renames convert template values like row values; the Plan 5 Task 9b two-way switch-on fill skips templates), `worker/src/databases/compute.ts` (rollups and `unique_id` skip templates), `worker/src/databases/versions.ts` (snapshots leave templates out; restore never touches a template row), `worker/src/databases/duplicate.ts` (a database duplicate copies templates as templates; F11), `worker/src/databases/rows.ts` (`duplicateRow` writes `template = 0`; F11), `worker/src/databases/workspace-do.ts`, `worker/src/databases/routes.ts`;
  - pages: `worker/src/pages/routes.ts` (`PATCH /api/pages/:tpl/properties` dispatches to `writeTemplateValues`), `worker/src/pages/write.ts` (creating, moving or restoring a page into a template's subtree checks the 50-sub-page cap; F12), `worker/src/pages/duplicate.ts` (`copyPagesSql` copies `template` for a database duplicate, writes 0 for a copied row; F11), `worker/src/acl/share.ts` (`putShare` refuses a template page; F43);
  - search and MCP: `worker/src/search/search.ts` (`template = 0`), `worker/src/mcp/tools.ts` (`fetch` of a database and `query` never list templates);
  - views: `shared/src/views/types.ts` + `validate.ts` (`FullView.default_template: string | null`, default `null`);
  - web: `web/src/database/views/Toolbar.tsx` (the split button's arrow), the group, board-column, gallery and calendar-day "+" as Plan 5 shipped them (use the default template with their values; F30), `web/src/database/RowProperties.tsx` + cells (tokens "Ben", "Bugün", "Şimdi" on template pages), `web/src/page/PageView.tsx` (banner; empty-row chooser), `web/src/api.ts`;
  - `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` ("Görevler" gains the template "Toplantı", set as default), spec §4 and §12.

**Migration 0025:**

```sql
ALTER TABLE pages ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
ALTER TABLE databases ADD COLUMN default_template TEXT;
CREATE INDEX pages_templates ON pages (parent_id, position) WHERE template = 1;
```

**Interfaces:**
- Consumes: Plan 4 `createRows` internals, `duplicateRow`/`duplicatePages` copying (body from the D1 copy after `PageRoom.runDue(now, { force: true })`, sub-pages, `Files.copyMany`, URL rewrite), the duplicate budgets (`DUPLICATES_PER_HOUR = 10`, `DUPLICATE_ROWS_PER_HOUR = 15_000`, `duplicateRefusal`, `noteDuplicate`), `normalizeValue`, `mirror`, `recompute`; Plan 5 `updateViews` (partial `update` ops, P5-R41/R61), `FullView`, `runQuery`; Task 6 assignment notifications; Task 1 F11 table.
- Produces:
  - A template is a row page (`kind 'row'`, `template = 1`) of its database: title, icon, values, body and sub-pages. It stays in the DO cache as a row with `template: true` (F10). Every row consumer filters it out: `runQuery` (views, counts, calculations, groups, charts, calendar, forms, linked views, peek order), relation partner lists and `mirror`, the Task 9b two-way fill, rollups, `unique_id`, MCP `query`/`fetch` lists, `exportCsv` (Task 9), CSV import (Task 10), search and notifications. Schema ops convert its values like a row's. Version snapshots leave templates out, and restore never touches a template row. A database duplicate copies templates as templates. People with `edit` on the database open it by URL.
  - Templates always inherit the database's ACL; `putShare` on a template page answers `template_not_shareable`, so a template id in a view needs no masking (F43).
  - `TEMPLATE_ME = '@me'` (a people value); `'@today'` and `'@now'` (a date `start`/`end`). `resolveTemplateValues(schema: Schema, values: Record<string, unknown>, ctx: { me: string; now: number; tz: string }): Record<string, unknown>`: `@today` is the creator's local date in `tz`, and `@now` is `YYYY-MM-DDTHH:mm` with `tz`. `normalizeTemplateValue(prop, input, ctx)` accepts the tokens; any other place → `invalid_property_value`.
  - `TEMPLATE_MAX_SUBPAGES = 50` (O; F12): a template's sub-page tree holds at most 50 pages. Creating, moving or restoring a page into a template's subtree, and `createTemplate { from }`, answer `template_too_large {max: 50}` past it.
  - DO methods (under `lock`):
    - `listTemplates(by, dbId)` → `{ templates: { id, title, icon, position }[]; default_template: string | null }` (`view`);
    - `createTemplate(by, dbId, input: { title?: string; from?: string })` (`edit`; `from` duplicates a template; at most 100 → `template_limit {max: 100}`);
    - `writeTemplateValues(by, tplId, values)` (`edit` on the database; no recompute, no mirror, no notification; F20);
    - `setDefaultTemplate(by, dbId, input: { template: string | null; view?: string })` (`edit`; with `view` it sends `updateViews` one partial `update` op `{ id: view, default_template }` and nothing else, so P5-R41/R61 placeholder rules never refuse or overwrite filters (F43); else it writes `databases.default_template`; one `schema` change);
    - `createFromTemplate(by, dbId, input: { template?: string | 'none' | null; view?: string; values?: Record<string, unknown>; after?: string | null; tz: string })`, which returns `{ rows: [RowOut] }` (`edit_content`). It works in this order:
      1. Pick the template: an absent or `null` one means the view's default, else the database's, else none; `'none'` means none. A trashed default counts as none.
      2. Start from the resolved template values, then apply `values` over them (a group's or a calendar day's value).
      3. Run the `createRows` path: unique ID, mirrored relations, computed values, assignment notifications (F20), `search_props` (F11).
      4. Copy the body. When the template has sub-pages or files, copy them as `duplicateRow` does: the use counts as one duplicate under `duplicateRefusal`/`noteDuplicate`, and its rows written go to the hourly rows budget (F12). A template with neither is a plain row create (body copy only) and counts as no duplicate.
      5. Set `template = 0` on the copy.
    - `applyTemplate(by, rowId, tplId, tz)`: refused unless the row's body is empty (`row_not_empty`). It fills the row's empty properties from the template and copies the body with one `PageRoom.writeContent` (blocks, files copied first); sub-pages and files count against the duplicate budgets as in `createFromTemplate`.
  - REST (every write needs the web session, `me.via === 'session'`, else 403 `account_session_required`; F26):
    - `GET /api/databases/:id/templates`;
    - `POST /api/databases/:id/templates { title?, from? }` → 201 `{ template }`;
    - `PUT /api/databases/:id/default-template { template, view? }`;
    - `POST /api/databases/:id/rows/from-template { template?, view?, values?, after?, tz }` → 201 `{ rows }`;
    - `POST /api/pages/:id/apply-template { template, tz }`.
    Delete is Plan 1's `DELETE /api/pages/:tpl` (trash; restore brings it back).
  - Web:
    - Toolbar "Yeni": the main part calls `rows/from-template` with the current view (so the default applies).
    - The arrow opens `NewMenu`: the templates (icon, title, "Varsayılan" tag; "⋯": Varsayılan yap › Tüm görünümler için / Bu görünüm için, Düzenle, Çoğalt, Sil), "Boş sayfa" (`'none'`) and "+ Yeni şablon". It needs `edit` for anything but using a template.
    - The group, board-column, gallery and calendar-day "+" (the hooks Plan 5 shipped) use the default with their values.
    - A template page shows `TemplateBanner` ("Şablonu düzenliyorsunuz: {database}", "Geri dön"). Its people cells offer "Ben", and its date cells "Bugün" and "Şimdi". Its share menu is disabled with "Şablonlar veritabanının paylaşımını izler."
    - An empty row page of a database with templates shows `EmptyRowTemplates` ("Bir şablonla başlayın") above the empty editor.
- New error codes:
  - `template_not_found` 404 "Şablon bulunamadı.";
  - `template_limit` 400 "Bir veritabanında en çok {max} şablon olabilir.";
  - `template_too_large` 413 "Bir şablonda en çok {max} alt sayfa olabilir." (F12);
  - `template_not_shareable` 409 "Şablonlar veritabanının paylaşımını izler; ayrıca paylaşılamaz." (F43);
  - `row_not_empty` 409 "Şablon yalnız boş bir sayfaya uygulanabilir."
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | menu | "Yeni", "Şablonlar", "Boş sayfa", "Yeni şablon", "Varsayılan", "Varsayılan yap", "Tüm görünümler için", "Bu görünüm için", "Düzenle", "Çoğalt", "Sil", "Bu şablon silinsin mi?" | "New", "Templates", "Empty page", "New template", "Default", "Set as default", "For all views", "For this view", "Edit", "Duplicate", "Delete" (N), "Delete this template?" (O) |
  | banner | "Şablonu düzenliyorsunuz: {database}", "Geri dön", "Şablonlar veritabanının paylaşımını izler." | "You’re editing a template in {database}" (N), "Back", "Templates follow the database’s sharing." (O) |
  | tokens | "Ben", "Bugün", "Şimdi", "Şablonu kullanan kişi", "Şablonun kullanıldığı gün" | "Me", "Today", "Now" (N), "The person who uses the template", "The day the template is used" (O) |
  | empty row | "Bir şablonla başlayın" | "Start with a template" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/templates.test.ts`:
    - `@me becomes the creator`;
    - `@today is 2026-12-01 in Europe/Istanbul at 2026-11-30T22:30Z and 2026-11-30 in UTC`;
    - `@now is a date-time with tz`;
    - `a token in a text property → invalid_property_value`.
  - `worker/test/templates.test.ts`:
    - `"Yeni" with a default template creates a row with its values, its body blocks and its sub-page`;
    - `a view default overrides the database default`;
    - `template 'none' creates an empty row`;
    - F10, one test per consumer: `templates are not in query results, totals, calculations, groups, charts, calendar, forms, linked views or peek order`; `a template's relation to Projeler does not appear in the Projeler row's partner list; rows made from it do`; `the two-way switch-on fill skips a template's relation`; `a rollup and unique_id skip templates`; `MCP query and fetch never list a template`; `search never returns a template`;
    - F10 schema ops: `deleting an option strips it from a template`; `change_type converts a template's value like a row's`; `deleting a property removes it from a template`; `a rename keeps the template's value`;
    - F10 versions: `a version snapshot holds no template`; `a version restore never touches a template` (one made after the version stays, not trashed);
    - F11: `a database duplicate copies its templates as templates; duplicateRow of a row made from a template writes template = 0; copyPagesSql keeps template for a database duplicate`;
    - F12: `a template with body only: 15 uses in an hour never hit duplicate_limited`; `a template with a sub-page counts one duplicate per use and its rows go to the hourly rows budget`; `the 51st sub-page under a template → template_too_large {max: 50}`;
    - F43: `setDefaultTemplate for a view sends a partial update op and leaves a filter with a {"$hidden": n} placeholder unchanged`; `sharing a template page → template_not_shareable`;
    - F26: `a token caller's template write → account_session_required`;
    - `a template image is copied and the new row's URL points under the new row`;
    - `edit_content uses templates but cannot create or edit them (403)`;
    - `writeTemplateValues keeps @me`;
    - `the 101st template → template_limit`;
    - `apply-template fills empty values and the body; a row with text → row_not_empty`;
    - `trashing the default template makes "Yeni" create an empty row`;
    - `rows from templates take unique ids in order; the template takes none`;
    - F20: `createFromTemplate with Sorumlu = the member notifies the member (assigned); Sorumlu = @me notifies nobody (the actor); writeTemplateValues notifies nobody`;
    - rows read/written per `from-template`, with and without a sub-page (record in spec §12; F12).
  - `e2e/database-templates.spec.ts`:
    - `create "Toplantı" with Durum = Sürüyor, Sorumlu = Ben and a to-do body; set it as default; "Yeni" as the member opens a row with those values and the member as Sorumlu`;
    - `"Yeni ▾ › Boş sayfa" creates an empty row`;
    - `duplicate and delete a template`;
    - `an empty row offers templates; picking one fills it`;
    - `a board column "+" uses the default and keeps the column's Durum`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- templates && npm test -w worker -- templates && npx playwright test --project database e2e/database-templates.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Add Sweep screens and run.** Screens: `database-new-menu`, `template-menu-default`, `template-editing`, `row-empty-templates`. Run `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep` (database views changed). Expected: PASS, 0 findings. Spec §4 gains `pages.template`, `databases.default_template`, the view `default_template`, "şablonlar veritabanı paylaşımını izler" and the 50-sub-page cap; spec §12 gains the rows per use.
- [ ] **Step 5: Commit.** `git commit -m "feat(databases): database templates with defaults, tokens and apply to empty rows"`

### Task 9: Export — Markdown pages, CSV databases, ZIP with sub-pages and files

**Files:**
- Create: `shared/src/io/zip.ts`, `shared/src/io/csv.ts`, `shared/src/io/names.ts`, `shared/src/io/export-blocks.ts`, `shared/src/io/index.ts`, `shared/src/blocks/file-refs.ts`, `worker/src/export/export.ts`, `worker/src/export/routes.ts`, `web/src/io/ExportDialog.tsx`, `web/src/io/export-run.ts`, `web/src/io/io.css`
- Create tests: `shared/test/zip.test.ts`, `shared/test/csv.test.ts`, `shared/test/names.test.ts`, `shared/test/export-blocks.test.ts`, `shared/test/file-refs.test.ts`, `worker/test/export.test.ts`, `web/test/export-run.test.ts`, `e2e/collab-export.spec.ts`
- Modify: `shared/src/index.ts`, `shared/src/blocks/index.ts` (exports `fileRefs`), `worker/src/pages/duplicate.ts` (`mediaRefs` takes its addresses from `fileRefs`; F14), `worker/src/databases/workspace-do.ts` (`exportCsv`), `worker/src/databases/routes.ts` (`POST /api/databases/:id/export`), `worker/src/index.ts` (mount `/api/export`), `web/src/shell/leave-guard.ts` (running-job registry; F29), `web/src/page/unsynced.ts` (its `beforeunload` handler also asks while a job runs), `web/src/shell/Topbar.tsx` ("⋯ › Dışa aktar"), `web/src/database/views/Toolbar.tsx` ("⋯ › Dışa aktar"), `web/src/api.ts`, `shared/src/errors.ts`, `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `worker/test/quota.test.ts`, `worker/bench/mcp-cpu.mjs`, `e2e/sweep/screens.ts`, spec §6 and §12

**Interfaces:**
- Consumes: `blocksToMarkdown`, `Block`; Plan 4 `displayText`, query engine, `Workspace.query` visibility; Plan 5 `runQuery` masking (`restricted` values, `{"$hidden": n}` filter placeholders, P5-R12/R41/R61), `FullView` (filter, sorts, `hidden`, `order`), the `database` block (`databaseId`, `linkId`); Task 8's template filter; Task 7's desktop `FILTERS` (zip, csv, md); `/api/files/<page>/<file>` downloads; `myAclsSql`.
- Produces (`@ernation/shared`):
  - `fileRefs(blocks: Block[]): string[]` (`shared/src/blocks/file-refs.ts`, F14): every file address a body holds (media blocks' `url`, children included), deduplicated, in document order. Task 11 extends it to walk button templates. The duplicate scan (`mediaRefs`), this task's export and Task 11's `insertButtonBlocks` all use it.
  - `zipParts(entries: { path: string; data: Uint8Array; mtime: Date }[]): Uint8Array[]`: a store-only ZIP (method 0) with UTF-8 names (general-purpose flag bit 11), CRC-32, DOS times and a central directory. It throws `ZipTooLarge` for more than 65,535 entries or 4 GiB (no ZIP64).
  - `toCsv(rows: string[][], opts?: { bom?: boolean }): string`: CRLF line ends; a field is quoted when it holds `,`, `"`, CR, LF or edge spaces, and `"` is doubled. A field starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'` (formula-injection guard, OWASP; O).
  - `parseCsv(text: string): { header: string[]; rows: string[][]; delimiter: ',' | ';' | '\t' }`: RFC 4180, BOM stripped, the delimiter sniffed from the header line outside quotes, rows padded or cut to the header's width.
  - `safeName(title: string, used: Set<string>, untitled: string): string`: removes `/ \ : * ? " < > |` and control characters, trims spaces and dots, keeps ≤ 100 characters, adds `_` to Windows reserved names (CON, PRN, AUX, NUL, COM1–9, LPT1–9), and suffixes case-insensitive duplicates " 2", " 3"; empty → `untitled`.
  - `exportBlocks(blocks: Block[], ctx: { origin: string; visible(id: string): boolean; pagePath(id: string): string | null; databasePath(id: string): string | null; filePath(url: string): string | null; inaccessible: string }): Block[]`:
    - A reference whose target the reader cannot see (`!visible(id)`: page mentions, `page-link`s, `subpage` and `database` blocks) becomes the plain text `ctx.inaccessible` ("Erişilemeyen sayfa" / "Inaccessible page") with no link and no label (F1).
    - A visible `subpage` becomes a paragraph linking to the sub-page file (relative) or to `<origin>/p/<id>`. Visible page mentions and `page-link`s point at the file or the URL.
    - A Plan 5 `database` block becomes a link to its exported `DB.csv` (`databasePath`) when included, else to `<origin>/p/<id>`; never a raw `<database>` tag, which a re-import would link to the original database (F9).
    - Media and file URLs under `/api/files/` become relative paths when the files are included, else absolute URLs.
    - The result goes through `blocksToMarkdown` (ErNation markdown; callouts stay `<callout>` tags, as Notion exports callouts as HTML). Task 11's `button` then writes as its `ernation-button` fence.
- Produces (worker). Every route needs the web session (`me.via === 'session'`, else 403 `account_session_required`; F26):
  - `POST /api/export/plan { root: string; subpages: boolean }` → `{ pages: { id, parent_id, kind, title, icon }[] }`: the root and, if asked, its visible live descendants (pages, databases, and sub-pages of rows; rows come through CSV; templates left out), breadth-first, ≤ 5,000 (`export_too_large {max: 5000}`). The descendant walk is a recursive CTE with P4-R83 I2's unary `+` hints (F47). Members need `view` on the root; guests need `full` (`export_not_allowed`, parity §2.3).
  - `POST /api/export/pages { ids: string[] /* ≤ 50 */ }` → `{ pages: { id, title, content_json }[]; next: string | null }`. D1 builds the JSON in id order and stops before the running `SUM(length(content_json))` passes 1,500,000 (a window function); a single larger page comes alone. Ids the caller cannot see are dropped silently.
  - `POST /api/export/visible { ids: string[] /* ≤ 1,000 */ }` → `{ visible: string[] }`: the ids the caller can see (`my_acl`, live); hidden and unknown ids are both absent (F1). `export-run.ts` calls it once per 1,000 distinct reference ids found in the bodies.
  - `Workspace.exportCsv(by: Caller, dbId: string, input: { view?: string; cursor?: string; tz: string; locale: 'tr' | 'en' })` → `{ header: string[] | null /* first call only */; csv: string /* lines, no header */; rows: { id: string; title: string; has_body: boolean }[]; next_cursor: string | null }`, 1,000 rows per call, behind `POST /api/databases/:id/export` (`view`; guests `full`). It runs on `runQuery`'s masked rows (F9), so templates are left out (F10), a `restricted` value exports empty (P4-R62/R67, including formula `email()`), and a view filter's `{"$hidden": n}` placeholder matches nothing (P5-R12). With `view`, it uses that view's filter, sorts and visible properties in view order; without it, every row in schema order. Values come from `displayText` in `locale`/`tz`. Relations are the titles of visible rows only, joined ", " (parity "CSV'de ilişkiler metin olur"); people are names, never emails (P4-R65); files are `name (url)`.
- Produces (web):
  - `type ExportOptions = { subpages: boolean; folders: boolean; files: boolean; db_scope: 'view' | 'all'; row_bodies: boolean }`.
  - `runExport(target: { page: string } | { database: string; view?: string }, opts: ExportOptions, deps): AsyncGenerator<{ done: number; total: number }, { blob: Blob; name: string; problems: string[] }>`. It runs plan → bodies in chunks → reference visibility (`/api/export/visible`) → files collected with `fileRefs` (each `GET`; a failure is skipped and listed) → database CSVs (plus row bodies as `.md` when `row_bodies`) → `exportBlocks` → `zipParts`, or one `.md`/`.csv` when there is a single file → `<a download>` (the desktop Save dialog offers zip, csv and md through Task 7's `FILTERS`).
  - Leave guard (F29): `startIoJob(): () => void` and `ioJobRunning(): boolean` in `web/src/shell/leave-guard.ts`. `runExport` registers on start and releases on finish, failure or "İptal"; while a job runs, the window's `beforeunload` (`web/src/page/unsynced.ts`) asks, which the desktop shell shows as its `will-prevent-unload` dialog.
  - Layout: `Title.md`. With `folders`, sub-pages go to `Title/Child.md`; without, flat. Files go to `Title/<safeName(file)>`. A database becomes `DB.csv` and `DB/<row>.md`.
  - Caps: 5,000 pages and 500 MB of files (O). Over them, a message and no download. "İptal" aborts every request.
  - Entry points: page "⋯ › Dışa aktar" (`view`; guests only with `full`) and the database toolbar "⋯ › Dışa aktar".
- New error codes: `export_too_large` 413 "Dışa aktarmak için çok büyük: en çok {max} sayfa."; `export_not_allowed` 403 "Misafirler yalnız tam erişimleri olan sayfaları dışa aktarabilir."
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | dialog | "Dışa aktar", "Biçim", "Markdown ve CSV", "Alt sayfaları dahil et", "Alt sayfalar için klasör oluştur", "Dosyaları ve görselleri dahil et", "Veritabanı", "Geçerli görünüm", "Tüm satırlar", "Satır içeriklerini dahil et", "İptal", "Hazırlanıyor… {done}/{total}", "Dışa aktarma bitti", "{n} dosya alınamadı", "Çok büyük: en çok {pages} sayfa ve {mb} MB dosya.", "Erişilemeyen sayfa" | "Export", "Export format", "Markdown & CSV", "Include subpages", "Create folders for subpages" (N), "Include files & images", "Database", "Current view" (N), "All rows", "Include row contents", "Cancel", "Preparing… {done}/{total}", "Export finished", "{n} files could not be read", "Too large: at most {pages} pages and {mb} MB of files.", "Inaccessible page" (O) |

- [ ] **Step 1: Write the failing tests.**
  - `zip.test.ts` (a small ZIP reader inside the test):
    - `two files with Turkish names read back with the same names, sizes, bytes and CRC-32`;
    - `the UTF-8 flag is set on every entry`;
    - `65,536 entries throw ZipTooLarge`.
  - `csv.test.ts`:
    - `round-trips quotes, commas, CR LF and Turkish text`;
    - `sniffs ; and tab delimiters, strips a BOM, keeps quoted newlines`;
    - `cells starting with = are prefixed with ' on export`.
  - `names.test.ts`: `illegal characters, empty titles, duplicates and CON`.
  - `file-refs.test.ts`: `fileRefs lists media URLs of nested children once each, in document order`.
  - `export-blocks.test.ts`:
    - `a subpage becomes a link to "Alt sayfa/Alt sayfa.md"`;
    - `an image under /api/files/ becomes "Sayfa/foto.png" when files are included, else an absolute URL`;
    - `a mention of a visible page outside the export becomes <origin>/p/<id>`;
    - `a mention, a page-link and a subpage the reader cannot see become "Erişilemeyen sayfa" with no link and no label` (F1);
    - `a database block becomes a link to DB.csv when included, else <origin>/p/<id>; no <database> tag remains` (F9).
  - `worker/test/export.test.ts`:
    - `plan lists visible descendants and leaves out the hidden sub-page and its subtree`;
    - `a guest with view → export_not_allowed; with full → ok`;
    - `a token caller → account_session_required` (F26);
    - `pages answers in chunks under 1.5 MB with next; a 1.7 MB page comes alone`;
    - `an invisible id is dropped and not named`;
    - `visible answers only the ids the caller can see; a hidden id and an unknown id look the same` (F1);
    - `database export follows the view: its filter, order and visible properties; relations as titles of visible rows only`;
    - F9: `a hidden row is not exported`; `a hidden related page's title is not exported`; `a restricted email formula exports empty`; `people export as names, never emails`; `a view filter with a {"$hidden": n} placeholder matches nothing`;
    - `a template is not exported` (F10);
    - `2,500 rows come in 3 calls with no repeats`;
    - `5,001 pages → export_too_large`;
    - rows read per call (record).
  - `quota.test.ts`: `the export plan over 5,000 pages reads ≤ 15,000 rows (3 × pages)` (F47).
  - `export-run.test.ts`:
    - `a page with 2 sub-pages and an image gives a ZIP with 3 .md files and the image`;
    - `one page without files gives a single .md`;
    - `a failing file is skipped and listed`;
    - `a running export holds the leave guard; it is released at the end and on cancel` (F29).
  - `e2e/collab-export.spec.ts`:
    - `"⋯ › Dışa aktar" of a page with a sub-page and an image downloads a ZIP whose .md links to the sub-page file`;
    - `exporting Görevler from its filtered view downloads only those rows as CSV`;
    - `a page mentioning the owner's private page exports, for the member, "Erişilemeyen sayfa" without its title` (F1);
    - `a guest with view sees no "Dışa aktar"`;
    - `reloading during an export asks first` (F29).
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- zip csv names export-blocks file-refs && npm test -w worker -- export quota && npm test -w web -- export-run && npx playwright test --project collab e2e/collab-export.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, moving `mediaRefs` onto `fileRefs` (the existing duplicate tests must pass unchanged).
- [ ] **Step 4: Add Sweep screens and run.** Screens: `export-dialog-page`, `export-dialog-database`, `export-progress`. Run as in Task 2. Bench cases `POST /api/export/pages` (1.5 MB answer), `POST /api/export/visible` (1,000 ids) and `POST …/export` (DO stubbed with 1,000 recorded CSV lines). Expected: PASS, 0 findings, Workers estimates ≤ 10 ms, recorded in spec §12.
- [ ] **Step 5: Commit.** `git commit -m "feat(io): Markdown and CSV export with sub-pages and files"`

### Task 10: Import — Markdown and text files, CSV as a new database or appended to one

**Files:**
- Create: `shared/src/io/split-markdown.ts`, `shared/src/io/csv-import.ts`, `shared/src/blocks/paging.ts`, `web/src/io/ImportDialog.tsx`, `web/src/io/CsvMapping.tsx`, `web/src/io/import-run.ts`
- Create tests: `shared/test/split-markdown.test.ts`, `shared/test/csv-import.test.ts`, `worker/test/import.test.ts`, `web/test/import-run.test.ts`, `e2e/collab-import.spec.ts`
- Modify:
  - shared: `shared/src/io/index.ts`, `shared/src/blocks/index.ts` (exports `escapeText`, `cutPart`, `firstCutAfter`; F40), `worker/src/content/paging.ts` (imports `cutPart`/`firstCutAfter` from `@ernation/shared` instead of defining them; `FETCH_PART_CHARS` stays);
  - worker (F6): Plan 5 Task 10's `Workspace.importRows` and `POST /api/databases/:id/rows/import` (in the files Plan 5 shipped them in: `worker/src/databases/workspace-do.ts`, `worker/src/databases/routes.ts` and its import module; re-check the paths at dispatch) gain the text-cell form and the problem report; the route needs the web session (F26);
  - web: `web/src/shell/Sidebar.tsx` ("İçe aktar" in the footer group above Çöp kutusu; hidden for guests), `web/src/shell/Topbar.tsx` ("⋯ › İçe aktar" for `edit_content`), `web/src/database/views/Toolbar.tsx` ("⋯ › CSV ile birleştir" for `edit_content`), `web/src/api.ts`;
  - `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `worker/test/quota.test.ts`, `worker/bench/db-cpu.mjs`, `e2e/sweep/screens.ts`, spec §6, §11 (a note that Plan 6 imports use other routes), §12, and parity §2.19 (the measured caps).
  - `shared/src/errors.ts` gains no code: Plan 5's `import_too_large` and `import_limited` and the existing `invalid_request`, `invalid_schema`, `content_too_large` and `page_content_full` cover every refusal (F6).

**Interfaces:**
- Consumes: Task 9 `parseCsv`; `escapeText` (`shared/src/blocks/markdown-inline.ts`, exported here), `markdownToBlocks` (server side, unchanged); `api.createPage`, `api.putContent(id, { mode: 'append', markdown })`, `api.trashPage`; Plan 4 `convertValue`, `ConvertCtx`, `MAX_TEXT_CHARS`, `MAX_PROPERTIES = 500`, `PATCH /api/databases/:id/schema` (`MAX_SCHEMA_OPS = 20`, `if_schema_version`); `POST /api/databases { parent, title, title_name, properties /* ≤ MAX_START_PROPERTIES = 50 */, subpage_block?, inline? }` (no `initial_rows`; F7); Plan 5 Task 10 `Workspace.importRows`, `POST /api/databases/:id/rows/import`, `IMPORT_ROWS_PER_HOUR = 15_000`, `import_too_large {max: 200}`, `import_limited`; Task 8's template filter; Task 9 `startIoJob` (leave guard); Plan 1 `MovePicker`.
- Produces (`@ernation/shared`):
  - `cutPart`, `firstCutAfter` move unchanged from `worker/src/content/paging.ts` into `shared/src/blocks/paging.ts`; the worker and `splitMarkdown` import them (F40).
  - `splitMarkdown(md: string, max: number): string[]`: parts of ≤ `max` characters, cut only where `cutPart`/`firstCutAfter` allow (never inside an indented line, a closing tag, a GFM table or a fence). A single larger block stays whole, and the server's `content_too_large` then reports that file.
  - `textToMarkdown(text: string): string`: one paragraph per line, markdown-special characters escaped with `escapeText`, empty lines as `<empty-block/>`.
  - `csvImportPlan(header: string[], target: Schema | null): { title: number; columns: { index: number; property: string | null; name: string }[] }`:
    - New database (`null`): column 0 is the title, named by its header ("Ad" when empty). The others become `rich_text` (names deduplicated " 2", empty → "Sütun {n}", at most 499 = `MAX_PROPERTIES` − 1). Notion's CSV import makes text columns too; Plan 4's type change converts them later.
    - Merge: headers are matched to property names after `normalizeForSearch`. Formula, rollup, created/edited, unique_id and relation are never matched (O: relation titles are ambiguous). Unmatched → `null` and listed.
  - `CSV_IMPORT_MAX_ROWS` (F8): ⌊`IMPORT_ROWS_PER_HOUR` / rows written per imported row⌋, rounded down to a hundred, with the rows-written figure measured in Step 4 on the dense fixture (expected 2,500–3,500).
  - `MARKDOWN_IMPORT_MAX_BYTES` (F31): the size of the largest dense-fixture Markdown file whose blocks fit `MAX_CONTENT_JSON_BYTES = 1_800_000`, rounded down to 10 KB, measured in Step 4 (expected ~500–700 KB; O).
- Produces (worker), extending Plan 5's method and route (F6); no second signature and no new route:
  - `type ImportRowsInput = { title: string; values?: Record<string, unknown> }[] | { columns: (string | null)[]; cells: string[][] }`. `Workspace.importRows(by: Caller, dbId: string, input: ImportRowsInput)` keeps Plan 5's form and adds the text-cell form:
    - `columns[i]` is the property id that cell `i` fills (the title property's id for the title column), or `null` to skip it.
    - Each cell is converted with `convertValue(textProp, prop, [{ type: 'text', text, styles: {} }], ctx)`, where `textProp` is a synthetic `rich_text` property. A cell that does not convert stays empty and is reported. A cell over `MAX_TEXT_CHARS` is cut and reported.
    - Both forms keep Plan 5's caps and path: ≤ 200 rows and ≤ 60 KB per call (`413 import_too_large {max: 200}`), the `createRows` value path in one `json_each` batch, unique IDs in order, `search_props` written (F11), templates ignored (never the default template; F10), no assignment notifications (F20), and the `IMPORT_ROWS_PER_HOUR` budget (`429 import_limited`).
    - The answer adds the problem report to Plan 5's: `{ created: number; problems: { row: number; column: number; code: 'invalid_property_value' | 'cut' }[] /* first 100 */ }`.
  - `POST /api/databases/:id/rows/import` (`edit_content` on the database) takes `{ rows }` or `{ columns, cells }`; a malformed body → `invalid_request`. It needs the web session (`me.via === 'session'`, else 403 `account_session_required`; F26). This is not `/api/import`, which spec §11 keeps for Plan 8.
- Produces (web): `runImport(job: { kind: 'markdown'; files: File[] } | { kind: 'csv_new'; file: File } | { kind: 'csv_merge'; file: File; database: string; columns: (string | null)[] }, target: ParentRef, deps): AsyncGenerator<{ done: number; total: number }, { created: number; problems: string[] }>`:
  - Markdown/text: at most 100 files of ≤ `MARKDOWN_IMPORT_MAX_BYTES` each (`.md`, `.markdown`, `.txt`); a larger file is refused before any request (F31). Each file makes a page titled with its name without the extension (Notion), then gets one `append` per `splitMarkdown(md, 200_000)` part. A failed file (including `page_content_full` mid-import) is reported and its half-made page trashed. Relative image paths stay as written (ZIP import is Aşama 2).
  - CSV new database (F7): `POST /api/databases { parent, title, title_name, properties: the first ≤ 49 rich_text columns }`; further columns through `PATCH /api/databases/:id/schema` `add` ops in calls of ≤ 20 (`MAX_SCHEMA_OPS`) with `if_schema_version`; then the rows through `rows/import` in the cells form, in calls of ≤ 200 rows and ≤ 60 KB. The progress counts the schema calls and the row calls. At most `CSV_IMPORT_MAX_ROWS` rows and 499 columns, checked before any request (F8). The daily write-quota warning shows when the file's estimated rows written (rows × the measured figure) pass 10 % of the daily 100,000 (P6-R58).
  - CSV merge: `CsvMapping` lists each column → property (auto-matched; "Atla"), then `rows/import` calls in the cells form. Existing rows are never changed (parity "yalnız ekler, var olanı güncellemez").
  - Every job registers with `startIoJob()` until it ends or is cancelled (F29). "İptal" stops after the current call; a cancelled import trashes its half-made page (a cancelled `csv_new` trashes the new database).
  - Target: the sidebar "İçe aktar" asks where to put the result (Özel, a teamspace, or a page through `MovePicker`). "⋯ › İçe aktar" uses the current page.
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | entries | "İçe aktar", "CSV ile birleştir" | "Import", "Merge with CSV" (N) |
  | dialog | "Metin ve Markdown", "CSV", "Dosya seçin", "Nereye?", "Özel", "İçe aktarılıyor… {done}/{total}", "{n} sayfa içe aktarıldı", "{n} satır eklendi", "{n} dosya alınamadı", "Bu dosya tek sayfa için çok büyük.", "En çok {n} dosya seçebilirsiniz.", "Dosya çok büyük (en çok {kb} KB).", "En çok {rows} satır ve {cols} sütun içe aktarılabilir.", "{rows} satır, günlük yazma kotasının yaklaşık %{pct}'ini kullanır. Devam edilsin mi?", "İptal" | "Text & Markdown", "CSV" (N), "Choose files", "Where?", "Private", "Importing… {done}/{total}", "{n} pages imported", "{n} rows added", "{n} files could not be read", "This file is too large for one page.", "You can choose at most {n} files.", "File too large (at most {kb} KB).", "At most {rows} rows and {cols} columns can be imported.", "{rows} rows use about {pct}% of the daily write quota. Continue?", "Cancel" (O) |
  | mapping | "Sütun", "Alan", "Atla", "Eşleşmeyen sütunlar atlanır.", "Var olan satırlar değişmez; yalnız yeni satırlar eklenir." | "Column", "Property", "Skip", "Unmatched columns are skipped.", "Existing rows stay as they are; only new rows are added." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `split-markdown.test.ts`:
    - `a 450,000-character file splits into 3 parts at block boundaries; the parts joined equal the input`;
    - `a GFM table and a code fence are never cut`.
  - `worker/test/paging.test.ts` passes unchanged on the moved `cutPart`/`firstCutAfter` (F40).
  - `csv-import.test.ts`:
    - `new database plan: first column is the title, duplicates "Ad 2", empty "Sütun 3"`;
    - `merge plan matches "durum" to "Durum" and never a formula or relation`;
    - `textToMarkdown escapes "# not a heading" and keeps empty lines` (with the exported `escapeText`).
  - `worker/test/import.test.ts`:
    - `200 rows in the cells form in one call: unique ids 1..200; "Sürüyor" becomes the status option; a bad date is reported and left empty`;
    - `Plan 5's { rows } form still works unchanged`;
    - `201 rows or 60 KB + 1 → import_too_large {max: 200}; past the hourly budget → import_limited` (F6);
    - `existing rows are untouched`;
    - `a 25,000-character cell is cut and reported`;
    - `view on the database → 403; a token caller → account_session_required` (F26);
    - `no assignment notifications; the default template is not applied; rows get search_props`;
    - `rows written per imported row on the dense fixture` (record; it sets `CSV_IMPORT_MAX_ROWS`, spec §12 and parity §2.19).
  - `import-run.test.ts`:
    - `a 450 KB markdown file makes one page with 3 appends`;
    - `a file over MARKDOWN_IMPORT_MAX_BYTES is refused before any request` (F31);
    - `a failing file trashes its page and is reported; page_content_full mid-import trashes the page and reports it` (F31);
    - `a CSV with 60 columns creates the database with 49 columns, adds 10 through one schema call, then imports the rows in calls of ≤ 200` (F7);
    - `CSV_IMPORT_MAX_ROWS + 1 rows are refused before any request` (F8);
    - `a running import holds the leave guard; cancel trashes the half-made page and releases it` (F29).
  - `e2e/collab-import.spec.ts`:
    - `import two .md files into Özel: two pages with their headings and lists`;
    - `import a CSV as a new database: 3 rows, text columns`;
    - `merge a CSV into Görevler: 2 new rows, existing rows unchanged, an unmatched column listed`.
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- split-markdown csv-import && npm test -w worker -- import paging && npm test -w web -- import-run && npx playwright test --project collab e2e/collab-import.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, moving `cutPart`/`firstCutAfter` first.
- [ ] **Step 4: Measure the caps, add Sweep screens and run.**
  - Measure rows written per imported row (the worker test above) and set `CSV_IMPORT_MAX_ROWS` (F8). Build the largest dense-fixture Markdown whose blocks fit 1.8 MB and set `MARKDOWN_IMPORT_MAX_BYTES` (F31). Record both in spec §12 and parity §2.19.
  - Screens: `import-dialog`, `import-target`, `csv-mapping`, `import-summary`. Run as in Task 2.
  - Add a `node worker/bench/db-cpu.mjs` case for `importRows` of 200 rows in the cells form (DO) and the Worker route with the DO stubbed.
  - Expected: PASS, 0 findings; Worker ≤ 10 ms; DO ≤ 2 s.
- [ ] **Step 5: Commit.** `git commit -m "feat(io): Markdown, text and CSV import"`

### Task 11: The "Düğme" / "Button" block with "Blok ekle" (P6-R2)

**Files:**
- Create: `shared/src/blocks/button.ts`, `web/src/editor/blocks/button.tsx`, `web/src/editor/blocks/ButtonSettings.tsx`, `web/src/editor/button-insert.ts`
- Create tests: `shared/test/blocks-button.test.ts`, `web/test/button-insert.test.ts`, `e2e/collab-button.spec.ts`
- Modify:
  - shared: `shared/src/blocks/spec.ts` (type `button`), `shared/src/blocks/markdown-write.ts` + `markdown-read.ts` (the fenced form), `shared/src/blocks/text.ts` (`blocksToText` and `blocksToSearchText`: text = the name), `shared/src/blocks/validate.ts` (the template is checked like a body; `structureProblem` refuses `button`, `subpage`, `database`, `columnList` and `column` blocks inside it; F13), `shared/src/blocks/refs.ts` (Task 6: template blocks are not links or mentions), `shared/src/blocks/file-refs.ts` (Task 9's `fileRefs` also walks button templates; F14), `shared/src/blocks/index.ts`, `shared/test/fixtures/all-blocks.ts`, `shared/test/blocks-markdown.test.ts`, `shared/test/blocks-yjs.test.ts`, `shared/test/file-refs.test.ts`, `shared/test/export-blocks.test.ts`;
  - worker (F14): `worker/src/pages/duplicate.ts` (`mediaRefs` finds template files through `fileRefs`; `rewriteBody` rewrites the file URLs inside a button's `blocks` prop to the copies), `worker/test/page-duplicate.test.ts`;
  - web: `web/src/editor/schema.ts`, `web/test/editor-schema.test.ts`, `web/test/blocks-golden.test.ts` (the custom type is skipped like `subpage`), `web/src/editor/slash-items.ts` + `web/test/slash-items.test.ts` (item `button`; the nested editor's items leave out "Sayfa", "Veritabanı", linked views, columns and `button`; F13), `web/src/editor/BlockMenu.tsx` ("Düğmeyi düzenle"), `web/test/comment-anchors.test.ts` (Task 4: `button` anchors as block; F42), `web/src/i18n/tr.ts`, `web/src/i18n/en.ts`, `web/src/theme.css` (button tokens), `web/test/contrast-lib.ts`;
  - MCP docs: `worker/src/mcp/instructions.md`, `docs/AI-KULLANIM.md`, `integrations/claude-plugin/skills/ernation/SKILL.md` (the fence);
  - sweep: `e2e/sweep/screens.ts`, `e2e/sweep/seed.setup.ts` (the page "Toplantı şablonu" with a button "Toplantı notu" holding a heading, a to-do and an image).

**Interfaces:**
- Consumes: Plan 3 `BLOCK_SPECS`, `createReactBlockSpec`, `blocksToMarkdown`, `markdownToBlocks(md, newId)`, `parseBlocks`, `structureProblem`, the writer's `fence(text, info, ind, out)` (it already grows past the longest backtick run), the reader's `fenced(p, line, f, info)`; `bodyEditable(page, state)` (`page-state.ts`); `carryFiles(blocks, pageId)` and `isForeignFile` (`web/src/page/file-copies.ts`, built on `POST /api/files/copy` → `Files.copy`); `uploads.ts`; `editorHost(editor)`; the editor's `dictionary`, `schema` and extensions (for the nested editor); `Modal`/`Popover`; `EmojiPanel` (`web/src/page/IconPicker.tsx`, exported by Task 4); Task 9 `fileRefs`, `exportBlocks`; Task 4 `commentAnchorFor`.
- Produces (`@ernation/shared`):
  - `BLOCK_SPECS.button = { content: 'none', props: { name: '', icon: '', position: 'below', blocks: '[]' } }`:
    - `position` is `'below' | 'above'`;
    - `blocks` is the JSON text of the template `Block[]`, at most `MAX_BUTTON_BLOCKS_BYTES = 262_144` bytes, nesting depth from Plan 3 rules;
    - a `button`, `subpage`, `database`, `columnList` or `column` block inside a template is refused (`structureProblem` → `invalid_content`; F13): `cloneWithNewIds` would keep their `pageId`/`databaseId`/`linkId`, so deleting an inserted copy would trash the real page through `subpage-sync`, and linked views would mismatch `linked_views (host_id, block_id)`;
    - the button has no children.
  - `buttonTemplate(block: Block): Block[]` (parses `blocks`; a bad value gives `[]`) and `cloneWithNewIds(blocks: Block[], newId: () => string): Block[]` (a deep copy, every block and child with a new id; content and props unchanged).
  - Markdown (ErNation dialect, lossless): an ErNation fence whose info is `ernation-button` followed by the `name`, `icon` and `position` attributes (`attrs()`, `&quot;`-escaped). The body is `blocksToMarkdown(template)`, and the fence is longer than any backtick run inside. Example:

    ````md
    ```ernation-button name="Toplantı notu" icon="📝" position="below"
    ## Gündem
    - [ ] Karar
    ```
    ````

    - The reader turns that info into a `button` whose `blocks` = `JSON.stringify(markdownToBlocks(body, newId))`.
    - A nested `ernation-button` fence inside a body → `invalid_content`.
    - A code block whose language is `ernation-button` is written as `ernation-button caption=""` (Plan 3's mermaid rule), so it reads back as code.
    - Text, search body, `content_text` and Task 6 refs: the button's name only.
  - `fileRefs` (Task 9) also returns the file addresses inside every button's template (F14). So the duplicate scan copies them and `rewriteBody` points the copy's template at the copies, export collects them, and `insertButtonBlocks` sees them.
- Produces (web):
  - Block `button` (`createReactBlockSpec`, `content: 'none'`): a gray rounded button with the emoji and name (Notion; tokens `--button-bg`, `--button-bg-hover`, text ≥ 4.5:1).
    - A gear on hover opens `ButtonSettings` for `edit_content`+. A newly inserted button opens it at once, with the name "Yeni düğme".
    - Clicking runs `insertButtonBlocks`.
    - Readers who cannot write the body (`!bodyEditable`: view, comment, a locked page, the trash, a read-only room) see it disabled: `aria-disabled`, tooltip "Düğmeyi kullanmak için düzenleme izni gerekir.", and no gear.
  - `ButtonSettings` (a `Popover` 420 px wide, anchored to the button):
    - "Düğme adı" (text, ≤ 200 characters) and the emoji (`EmojiPanel`, "Kaldır" clears it);
    - "Eylem: Blok ekle" (the only action; "Diğer eylemler yakında" is not shown);
    - "Nereye": "Düğmenin altına" | "Düğmenin üstüne";
    - "Eklenecek bloklar": a **nested BlockNote editor** built from the page editor's schema without `button`, `subpage`, `database`, `columnList` and `column` (F13), with the same dictionary, the slash menu minus those items ("Sayfa", "Veritabanı", linked views, columns, "Düğme"), and uploads (files go under the host page). It is not bound to Yjs: it starts from `buttonTemplate(block)`.
    - "Bitti" or closing the popover writes all props with one `editor.updateBlock` (a single Yjs transaction; concurrent edits of one button: the last save wins, O). An unchanged close writes nothing.
  - `insertButtonBlocks(editor: AnyEditor, buttonId: string, pageId: string): Promise<void>`:
    1. `cloneWithNewIds(buttonTemplate(block), uuid)`;
    2. `carryFiles(copy, pageId)` over the addresses `fileRefs(copy)` lists, which copies only files whose URL belongs to another page (`isForeignFile`; a button pasted from another page); files of this page are kept as they are;
    3. one `editor.insertBlocks(copy, buttonId, position === 'below' ? 'after' : 'before')`, right next to the button, the newest copy nearest to it (O).
    An empty template inserts nothing. A failed file copy keeps the old URL and shows the Plan 3 toast.
  - Slash item `button` in group "advanced": inserts a `button` block and opens its settings. Block menu: "Düğmeyi düzenle".
- New error code: none (a bad fence or a nested button is the existing `invalid_content`).
- Copy (tr O / en):

  | Key | tr | en |
  |---|---|---|
  | slash | "Düğme" / "Tıklayınca blok ekleyen bir düğme." / "düğme,buton,button,şablon,template" | "Button" (N) / "Insert blocks with a click." (O) / "button,template" |
  | settings | "Düğme adı", "Simge", "Kaldır", "Eylem", "Blok ekle", "Nereye", "Düğmenin altına", "Düğmenin üstüne", "Eklenecek bloklar", "Bitti", "Yeni düğme", "Düğmeyi düzenle" | "Button name", "Icon", "Remove", "Action", "Insert blocks" (N), "Where", "Below button", "Above button", "Blocks to insert", "Done" (N), "New button" (N), "Edit button" (O) |
  | disabled | "Düğmeyi kullanmak için düzenleme izni gerekir." | "You need edit access to use this button." (O) |

- [ ] **Step 1: Write the failing tests.**
  - `shared/test/blocks-button.test.ts`:
    - `cloneWithNewIds gives every block and nested child a new id and keeps content and props`;
    - `buttonTemplate of a bad value is []`;
    - `a button inside a template → invalid_content`;
    - `a template with a subpage block → invalid_content`; `a database block or a column inside a template → invalid_content` (F13);
    - `a template over 262,144 bytes → invalid_content`.
  - `shared/test/blocks-markdown.test.ts`:
    - `a button round-trips with name, icon, position and a template holding a heading, a to-do and a code fence`;
    - `the fence grows past a backtick run in the template`;
    - `a code block in language ernation-button stays a code block`;
    - `a nested ernation-button fence → invalid_content`.
    The all-blocks fixture gains a button.
  - `shared/test/blocks-yjs.test.ts`: `a button's blocks prop survives Yjs out and back`.
  - `text`/refs: `a button's text and search text are its name; a page mention inside its template is not a link`.
  - `file-refs.test.ts`: `fileRefs lists an image inside a button template` (F14).
  - `export-blocks.test.ts`: `a button exports as its ernation-button fence; its template image is collected and its path made relative when files are included` (F9, F14).
  - `worker/test/page-duplicate.test.ts`: `duplicating a page whose button template holds an image copies the image and points the copy's template at it` (F14).
  - `web/test/comment-anchors.test.ts`: `button anchors as block` (F42).
  - `web/test/editor-schema.test.ts`: the `button` type and props are declared.
  - `web/test/slash-items.test.ts`: `"düğme" and "button" find the item`; `the nested editor's items have no Sayfa, Veritabanı, linked view, column or Düğme` (F13).
  - `web/test/button-insert.test.ts` (jsdom editor env):
    - `a click inserts a copy after the button with new ids; a second click inserts another copy nearest the button`;
    - `position above inserts before the button`;
    - `a template image of this page keeps its URL; one of another page is copied (carryFiles called with it only)`;
    - `an empty template inserts nothing`;
    - `carryFiles receives the addresses fileRefs lists for the copy` (F14).
  - `e2e/collab-button.spec.ts`:
    - `"/Düğme" adds a button with its settings open; the owner names it "Toplantı notu", picks 📝 and types a heading and a to-do in "Eklenecek bloklar"; clicking twice inserts two copies below it`;
    - `"Düğmenin üstüne" inserts above`;
    - `the other browser sees the button and the inserted blocks live`;
    - `a guest with view sees the button disabled with the tooltip and no gear`;
    - `MCP fetch shows the ernation-button fence; update-page writing the same markdown back keeps the button and its template`;
    - `the button copied to another page and clicked there copies its image under that page; the original still loads`;
    - `duplicate a page whose button template has an image, purge the original, click the copy's button: the image loads` (F14);
    - `deleting an inserted copy trashes nothing` (F13).
- [ ] **Step 2: Run and see them fail.** `npm test -w shared -- blocks file-refs export-blocks && npm test -w worker -- page-duplicate && npm test -w web -- editor-schema slash-items button-insert comment-anchors && npx playwright test --project collab e2e/collab-button.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the block model, converters, the block, its settings with the nested editor, the insert, the slash and block-menu items, the `fileRefs`/`rewriteBody` template walk, and the MCP docs (the fence, and "a button cannot hold a button, a sub-page, a database or columns"). Run `claude plugin validate integrations/claude-plugin`.
- [ ] **Step 4: Add Sweep screens and run.** Screens: `button-block` (seeded page), `button-settings` (popover with the nested editor), `button-disabled` (`who: 'guest'`), `slash-button` (the slash menu filtered to "düğme"). Run `npm run typecheck && npm test && npm run build -w web && npm run e2e && SWEEP_MATRIX=reduced npm run sweep` (all projects: an editor block changed). Expected: PASS, 0 findings.
- [ ] **Step 5: Update the spec and parity (P6-R2).**
  - Spec §6 Sayfa: the block list gains "düğme (Blok ekle)".
  - Spec §16: the Aşama 2 list says "butonların diğer eylemleri ve veritabanı otomasyonları".
  - Parity §2.15: "Buton bloğu" and "Buton eylemi: blok ekleme" → 1 / 6. The other button rows stay 2 / 10+.
  - `shared/src/blocks/markdown.ts`'s header comment gains the `ernation-button` fence.
- [ ] **Step 6: Commit.** `git commit -m "feat(editor): button block that inserts template blocks"`

### Task 12: Go live (controller)

No code. After the final whole-branch review:

0. **Rehearse the migrations (F46).** The branch ships six: `0022_search`, `0023_comments`, `0024_links`, `0025_templates`, `0026_search_templates` and `0027_inbox_unread`. Export production table by table (`wrangler d1 export` fails on FTS5, so not as one file), load the export into a local D1 migrated to 0021, record the row counts (`pages`, pages with `content_json`, rows with text values; `comments` and `notifications` must be 0, as 0023 drops them), and apply **0022–0027** in order. Run `INSERT INTO pages_fts (pages_fts) VALUES ('integrity-check')` and `PRAGMA foreign_key_check` (both clean) after 0022 **and again after 0026**: 0026 is the riskiest file on live data. It drops the triggers, runs `ALTER TABLE pages DROP COLUMN search_acl` on the column the FTS5 table and its three triggers depend on, adds it back, runs a second FTS `'rebuild'` and replaces `idx_pages_acl` again. Then check that `SELECT COUNT(*) FROM pages WHERE search_acl IS NOT NULL` equals the live, non-template pages, that `meta.backfill` is `'0'` and that `idx_pages_acl` is `(acl_id, parent_id, trashed_at, template, id)`. Record the database size before and after each FTS rebuild (0022 and 0026). Wake a local Workspace DO on the copy and let the backfill reach `'done'`; record the rows it wrote. Delete the export afterwards (it holds production data; never commit it).
1. Record the database size (`wrangler d1 info DB`). Re-check that 0022–0027 are still the next free numbers on `main` (F5). Open a PR into `main` and merge it when CI (test, e2e, sweep, secrets) is green. Workers Builds applies migrations 0022–0027 (if not, run `wrangler d1 migrations apply DB --remote`). There is no DO migration. Record the size again: the cost of the two FTS rebuilds. Open any database once so the Workspace DO wakes and starts the backfill (F36).
   - **Old tabs (P6-R77, P6-R79, P6-R80).** Rooms refuse editors older than `EDITOR_SCHEMA_VERSION` (2): a tab or desktop window still on Plan 5's bundle cannot connect (`426 client_update_required`) and shows "reconnecting" until it is reloaded, so it cannot write over its socket, and rooms send nothing to a connection without the current version. Its offline edits stay in its own device copy, which has Plan 5's unversioned name (`ern-page-…`); the new bundle's copies are `ern-v2-page-…`, so the two never share a copy, and an old copy is **never merged**. When the new bundle starts or opens that page: an old copy of a page the unsynced mark names is kept read-only, and the page says "Güncellemeden önceki çevrimdışı değişiklikler uygulanmadı — gözden geçir", which opens the copy's text to copy by hand ("Sil" deletes it); any other old copy is deleted. So offline edits made in an old tab after the deploy are not applied by themselves. Residual: during the seconds a deploy takes to reach every Durable Object, an old tab still connected to a room running the old code could receive and strip new content created through a tab already on the new bundle. So reload or close every browser tab and desktop window right before the merge (that also sends any offline edits while the old code still takes them). Current bundles that meet a newer room reload by themselves (close 4426).
   - **Roll forward, never roll back, once comments exist.** Redeploying main's Worker after Plan 6 is live serves main's bundle, which has neither the `comment` mark nor the `button` block nor the version gate: every tab that reloads would strip comment marks and buttons from the pages it opens, for everyone. Fix forward on Plan 6's code; D1 Time Travel is only for data corruption.
   - **Desktop release (F28).** Task 7 changed `desktop/src/preload.js`, `main.js` and `downloads.js`: ship a desktop release with the merge. Shells 0.1.0–0.1.3 keep working through the `window.focus()` fallback.
2. Run the full sweep matrix locally (`npm run sweep`): 0 findings.
3. Live smoke test with the owner, a member, a guest and one AI token:
   - search with ⌘K and ⌘P: a body word, a row's text value, every filter, every sort;
   - an inline, a block, a page and a property comment; a reply; reactions on a comment and on text; resolve and re-open; the panel filters; "Sayfayı özelleştir";
   - mentions in a comment and in a page body; the member's badge and Inbox within one poll; reply and resolve from the Inbox;
   - the desktop app (new release) showing an OS notification while unfocused, and a click raising the minimized window; an old shell still opens the item;
   - backlinks;
   - a default template and "Ben"/"Bugün";
   - a "Düğme" with "Blok ekle": click it twice as the member; it is disabled for the guest;
   - a ZIP export with a sub-page and an image; a CSV export of a filtered view;
   - importing two `.md` files, a CSV as a new database, and a CSV merge;
   - MCP `search` returning the same titles and shape as before;
   - as the member: no search hit, snippet, Inbox group header or export line shows the title of the owner's private page (F1, F3);
   - an AI token calling a thread write, `/api/inbox` or an export answers `account_session_required` (F26).
4. Run `wrangler tail` and read `cpuTime` for `POST /api/search` (best, sorted, `in`), the thread writes, `GET /api/inbox`, `GET /api/inbox/count`, the idle `/api/changes`, `GET /api/pages/:id` with backlinks, `POST …/rows/from-template`, `POST /api/export/plan|pages|visible`, `POST …/export`, `POST …/rows/import` and the DO's `importRows`/`exportCsv`/`backfill`. Every Worker invocation must be < 10 ms. Record medians and maxima in spec §12.
5. After a day, measure D1 rows read by search (per query and as a daily total) and rows written by comments, notifications and imports, and compare them with spec §12. If search passes 10 % of the daily 5 M reads, open a follow-up (debounce, a cache of `my_acl`). Confirm `meta.backfill = 'done'` (F17) and record the rows the backfill wrote.
6. Update the spec and parity. Tasks 1, 3, 7 and 11 already wrote the P6-R5, P6-R4, P6-R3 and P6-R2 spec changes; check that they are on `main`.
   - spec §3: the Workspace backfill (one job, the DO's single alarm);
   - spec §4: check the 0023 lines (P6-R4) and the `pages_fts (search_title, search_body, search_props)` line (F49); add `page_links`, `pages.template`, `databases.default_template`, `pages.backlinks`, `meta.backfill`;
   - spec §6: Ara, Gelen Kutusu, Yorumlar, Dışa aktar, İçe aktar. Ayarlar › "dışa aktarma" is marked Plan 9 (whole workspace), and the sidebar "Şablonlar" is marked Aşama 2 (gallery) (F49);
   - spec §8: MCP `search` runs on the search module, still title-only with the same shape; Plan 7 widens it; thread writes, the Inbox, import, export and template writes need the web session until Plan 7 (F26);
   - spec §12: the live numbers;
   - spec §16: Plan 6's contents as built (with the button block, P6-R2).
7. Parity rows (P6-R1, P6-R6, and the rest):
   - **P6-R1**, §2.19: "Markdown ve CSV dışa aktarma", "Alt sayfaları dahil etme", "Markdown ve metin içe aktarma", "CSV içe aktarma" and "İçe aktarma dosya sınırları" → 1 / 6, with our measured limits (`MARKDOWN_IMPORT_MAX_BYTES` per Markdown file, `CSV_IMPORT_MAX_ROWS` CSV rows, 499 columns; F8, F31). "Tüm çalışma alanını dışa aktarma" stays 1 / 9. HTML/PDF export, printing and Word/HTML/PDF/ZIP import stay 2 / 10+.
   - **P6-R6**, §2.3: the "Genel erişim" row gains the note "aramadan gizleme seçeneği yapılmadı (kodda bayrak yok); arama yalnız izinlere bakar". No code.
   - §2.16 Masaüstü anlık bildirimi → 1 / 6 (P6-R3).
   - §2.18 Türkçe ve CJK: a note on prefix-of-run matching (P6-R5).
   - §2.21 "yeni sekme aramayla açılır" → 6 (tab "+" everywhere, ⌘T in the desktop app; F25).
8. Carries to Plan 7 (write into its draft's facts): mask page-reference labels in MCP `fetch` as `blocksToSearchText` does (F1); open thread writes, the Inbox, import, export and templates to access tokens with connection attribution (F26). Carry to Plan 5b: the consumers and the grant-before-notification rule appended to `plan5b-notes.md` before Task 1 (F4).
