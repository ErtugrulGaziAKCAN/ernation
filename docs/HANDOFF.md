# ErNation handoff

This is the entry point for any AI agent or developer who continues ErNation after Plan 4. ErNation is a free, team-only Notion clone. It runs on the Cloudflare Workers free plan and has a web app plus Mac and Windows desktop apps that update themselves.

> **On the maintainer's Mac** there is also a private, git-ignored companion file: `.superpowers/sdd/HANDOFF-local.md`. It holds the plan drafts' locations, local ledgers and the user-only steps. Read it after this file. Never copy its contents into this public repo.

## 1. What exists

| Plan | Scope | State |
|---|---|---|
| 1 Foundation | Worker, D1, auth, page tree, sharing, MCP connector | Live |
| 2 Access and desktop | Sign-up with owner approval, privacy and terms pages, icon, Electron app with self-update | Live |
| 3 Editor | BlockNote editor, live co-editing (PageRoom DO), files (sharded Files DO), media, version history | Live |
| 4 Database engine | Typed properties, relations, rollups, Formulas 2.0, server queries with per-reader masking, MCP/REST access, versions and duplicate, minimal table UI | Live (2026-12-01) |
| 5 Views | Table, board, list, calendar, gallery, chart and form views; filter, sort and group UI; linked and inline databases | Next |
| 6 Collaboration and I/O | Comments, notifications, search, templates, import and export | Planned |
| 7 Atlas | Chairman Atlas and the AI memory workflow read and write ErNation instead of Notion | Planned |
| 8 Migration | The whole Notion workspace moved into ErNation | Planned |
| 9 Backup | Encrypted daily backups and a restore drill | Planned |

- **Spec (binding):** `docs/superpowers/specs/2026-11-29-ernation-design.md`. §12 holds every measured free-plan cost.
- **Plans 1–4:** `docs/superpowers/plans/`.
- **Setup and operations:** `docs/KURULUM.md`.

## 2. How the code is laid out

- `worker/`: the Hono Worker plus the Durable Objects `PageRoom`, `Files` and `Workspace`.
  - D1 migrations live in `worker/migrations/` and are applied before deploy.
  - DO migration tags `v1` and `v2` are in `worker/wrangler.jsonc`. You cannot roll back past a DO tag; see KURULUM.
- `shared/`: code shared by the Worker, the DOs and the browser.
  - The database model, the formula engine (no `eval`; regex runs on a linear-time engine with one step budget per run) and the query engine.
- `web/`: the React 19 app (Vite).
- `desktop/`: the Electron shell.
- `e2e/`: Playwright end-to-end tests and the UI sweep.

## 3. Rules that must not be broken

1. **No secrets in the repo, in chat or in logs.** The repo is public. Never write tokens, passwords, invite links or personal data.
2. **`main` is protected.** Merge only through a PR, and only after the four CI checks (test, e2e, sweep, secrets) are green. Never force-push. Merging to `main` deploys to production automatically: D1 migrations run first, then the deploy. A change under `desktop/` also publishes a desktop release.
3. **Never delete live data.** Do not touch billing settings.
4. **Stay inside the free plan.** That means:
   - 10 ms CPU per Worker request;
   - 50 subrequests;
   - D1 limits of 5 M rows read and 100 k rows written per day, and 500 MB per database with a 2 MB cap per value;
   - DO SQLite storage of 1 GB per object.

   Every new path needs a quota test that counts D1 calls and rows, and its measured numbers go into spec §12.
5. **Hidden data must never leak.** Every read is masked per reader: rows, people (emails only for people the reader may list), formula and rollup values, relation lists (`{hidden: n}`), group keys, error codes and counts. "Hidden" and "does not exist" must give identical answers. Most of Plan 4's review findings were leaks of this kind, so probe every new path as an attacker.
6. **UI copy is Turkish, with English for the error-code texts.** The UI sweep must report 0 findings in all 12 cells: no text cut off, light and dark themes, Linux fonts in CI.
7. **Notion parity is the goal.** When the spec is silent, do what Notion does, and record the decision.

## 4. How to run a plan (the process that kept quality)

Every plan was written and executed with this loop. Keep it; it caught several data-loss and data-leak bugs before they reached production.

1. Branch from `main`. Commit the plan document. Run a **pre-flight scan** that checks every task's assumptions against the current code, and write down a ruling for each conflict.
2. **For each task:**
   1. Implement with TDD.
   2. Have a **separate reviewer** read the diff against the task brief and the spec. With Cursor or Codex, use a fresh session or agent for this.
   3. Fix, then get a scoped re-review. Repeat until it is clean.
3. **At the end:** one whole-branch review for cross-task problems, one fix wave and a re-review. Then open the PR, get CI green, merge, and smoke-test production (`scripts/smoke-prod.mjs` together with `wrangler tail` for CPU time).
4. **Keep a ledger.** Each plan's progress file records every decision as `Ruling: what — why — cost if wrong`. A new session resumes from the ledger and `git log`, not from memory.

## 5. Commands

```bash
npm ci
npm run typecheck
npm test            # shared, worker, web unit tests
npm run e2e         # Playwright
npm run sweep       # UI sweep (reduced; full in CI nightly)
```

## 6. Known follow-ups

- **Views (Plan 5):** turning a property into a two-way relation, and switching two-way on or off for an existing relation, need server operations.
- **Atlas sync (Plan 7):** a share, move, trash or restore of a database logs one aggregated change per database. Treat it as "re-read this database".
- **Before the Notion import (Plan 8):** check every recursive SQL statement for the query-planner trap fixed in Plan 4. Unary `+` hints on `parent_id` and `kind` stopped one 3,000-row share from reading 15 M rows.
- **Formula regex:** back-references, lookaround, and quantified groups that can match nothing are refused. Plan 8's parity check confirms they are acceptable.
