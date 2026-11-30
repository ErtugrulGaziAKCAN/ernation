# ErNation Plan 2 — Erişim ve masaüstü Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Anyone can request an account (password or Google) and an owner/membership admin approves it. Google sign-in is public. The app has its own icon. ErNation installs from GitHub Releases as a Mac/Windows app that updates itself.

**Architecture:** Sign-up adds a `status` to `users`. `pending` accounts pass only the session check: every other endpoint answers 403 `account_pending`. Approval endpoints live in `worker/src/users/signups.ts`. Static, bilingual legal pages are served from `web/public`. A thin Electron shell in `desktop/` loads the live site. It is its own npm package, outside the workspaces. Its updater is adapted from Chairman Atlas and reads the public GitHub Releases API with `fetch`, no `gh`. Google sign-in from the desktop app runs in the system browser and hands a one-time code back over `ernation://`.

**Tech Stack:**
- Existing: Hono / D1 / React 19 / vitest / Playwright.
- Electron 45.2.2 and electron-builder 26.18.0 (same as Atlas).
- `@resvg/resvg-js` and `png2icons` for icons, dev-only.

**Spec:** `docs/superpowers/specs/2026-11-29-ernation-design.md`, sections §2 (icon row), §7 (Kayıt + onay, Google ile giriş), §10 and §16 (plan order).

## Global Constraints

**Public repo**
- No secrets, tokens, personal data, Notion data or Chairman schema in the repo.
- Every error has a stable `code` in `shared/src/errors.ts` and an English text in `web/src/i18n/en.ts`. New Google refusal codes go in `GOOGLE_REFUSALS` and both `googleErrors` catalogs.

**Free-plan budget**
- Cloudflare free plan: at most 10 ms CPU per request and about 1 ms per D1 call, so batch the D1 calls.
- Idle paths must not add D1 reads.

**Sign-up rules (spec §7)**
- Per address: 5 sign-ups per day.
- At most 50 pending requests at once. Over either limit → 429 `signup_limited`.
- A pending request is purged after 30 days.
- Sign-up is open by default (`meta.signup_open` missing = open). The owner can close it.

**Roles at approval**
- Owner may grant `membership_admin`, `member` or `guest`.
- Membership admin may grant only `member` or `guest`. Anything else → 403 `invite_role_owner_only`, reusing the existing code.

**Agents (R11/R12)**
- Agents (`isAgent`) can never list, approve or reject sign-ups, or change `signup_open`. Any attempt → 403 `invite_session_required`, reusing the existing code.

**UI**
- Every new UI string exists in both `tr` and `en`.
- New screens get Sweep entries in `e2e/sweep/screens.ts`.
- WCAG AA contrast in light and dark.

**Desktop**
- Asset names:
  - `ErNation-<version>-mac-universal.zip`
  - `ErNation-<version>-win-x64.exe`
  - `ErNation-<version>-win-x64.zip`
- Identity: appId `app.ernation.desktop`, productName `ErNation`, bundle `ErNation.app`.
- Distribution: tags `v<x.y.z>`, first version `0.1.0`.
- Signing: unsigned (`identity: null`, `signAndEditExecutable: false`).
- URL: the window loads `https://ernation.chairman-atlas.workers.dev`. Override with env `ERNATION_URL`; only `http://localhost:*` and `https://*.workers.dev` are accepted.

**Icon (spec §2)**
- Our own SVG drawing: a white, slightly skewed box with a thick black outline and a black serif **E**.
- Notion's N logo is never copied or traced.

## Review Focus

1. **A pending account calls any app endpoint.** Covers `/api/tree`, `/api/pages`, search, `/api/users`, `POST /api/tokens`, `/authorize` and `/mcp` via a session-created token. Expected: 403 `account_pending` everywhere, except `/auth/me`, `/auth/logout` and `/auth/logout-all`. → Task 1 test `pending account is locked out of every app endpoint`.
2. **A pending email is used elsewhere.** A share or invite for an email whose account is pending must not attach grants to the pending account. Expected: 409 `account_pending_approval`. → Task 3 test `sharing with a pending email is refused`.
3. **Approve or reject while the requester is signed in.**
   - Reject: the open session dies on the next request (401).
   - Approve: the same session works at once with the chosen role, and members land in the default teamspace.
   → Task 3 tests.
4. **Sign-up with an email that differs only in case from an existing account or a live invite.** Expected: 409 `account_exists` for the account; invite applied (active, no approval) for the invite. → Task 2 tests.
5. **The desktop window is pointed at a foreign page** (a link in page content, `window.open`, a redirect). Expected: external http(s) links open in the system browser, never inside the app window. `ernation://` codes are single-use and expire after 60 s. → Task 6 (`classify`) and Task 7 (handoff) tests.

---

### Task 1: Pending accounts — schema and lock-out

**Files:**
- Create: `worker/migrations/0009_signups.sql`
- Modify:
  - `worker/src/auth/session.ts`: `requireUser` plus the `userFromSession` and `userFromTokenHash` SELECTs.
  - `worker/src/auth/routes.ts`: `/me`, `/logout`, `/logout-all`.
  - `worker/src/oauth/*`: the `/authorize` session check.
  - `shared/src/errors.ts` and `web/src/i18n/en.ts`.
- Test: `worker/test/signup-lockout.test.ts`. Also update `worker/test/schema.test.ts` if it pins columns.

**Interfaces:**
- Produces:
  - Column `users.status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending'))`.
  - Column `users.signup_via TEXT CHECK (signup_via IS NULL OR signup_via IN ('password','google'))`.
  - Index `users_status ON users(status)`.
  - `requireUser(c, opts?: { allowPending?: boolean }): Promise<AuthUser>`. `AuthUser` gains `status: 'active' | 'pending'`.
  - Error code `account_pending`, 403. Turkish text: "Hesabınız onay bekliyor."
- Consumes: `bootstrapOwner`, `send` and `joinWith` from `worker/test/helpers.ts`.

- [ ] **Step 1: Write the failing test.** Test `pending account is locked out of every app endpoint`:
  - Insert a user with `status='pending'`, `role='guest'` and a session. Build the session the way `helpers.ts` does: create a normal user, then `UPDATE users SET status='pending'`.
  - Assert 403 with code `account_pending` for each of:
    - `GET /api/tree`
    - `GET /api/users`
    - `GET /api/users/manage`
    - `POST /api/pages`
    - `GET /api/search?q=a`
    - `POST /api/tokens`
    - `GET /api/teamspaces`
    - `GET /api/changes?since=0`
    - `GET /authorize`: an HTML page, not a redirect into the app. Assert a status of 403.
  - Assert `GET /auth/me` → 200 with `user.status === 'pending'`.
  - Assert `POST /auth/logout` → 200.
  - Second test `a token minted before the account became pending stops working`: mint a token, set the account to pending, then `GET /api/tree` with the bearer token → 403 `account_pending`.

- [ ] **Step 2: Run the test and see it fail.** Run `npm test -w worker -- signup-lockout`. Expected: FAIL, because the column `status` does not exist yet.

- [ ] **Step 3: Implement.**
  - Write migration 0009.
  - Select `u.status` in both user lookups. In `requireUser`, `fail(403, 'account_pending')` when the status is pending and `allowPending` is not set.
  - Pass `{ allowPending: true }` in `/auth/me` (add `status` to its JSON), `/auth/logout` and `/auth/logout-all`.
  - Make the `/authorize` session lookup reject pending accounts with the existing bilingual HTML error page at 403.
  - Grep every caller of `userFromSession` and `userFromTokenHash` so none bypasses the check.

- [ ] **Step 4: Run the worker suite.** Run `npm test -w worker`. Expected: all pass, including the 221 existing tests.

- [ ] **Step 5: Commit.** `git commit -m "feat(auth): pending accounts reach only /auth/me and logout"`

### Task 2: Sign-up endpoints (password and Google)

**Files:**
- Create: `worker/src/auth/signup.ts`
- Modify:
  - `worker/src/auth/routes.ts`: mount `POST /auth/signup`.
  - `worker/src/auth/google.ts`: the `else` branch after the invite lookup.
  - `shared/src/errors.ts`: `GOOGLE_REFUSALS` gains `kayit-kapali` and `kayit-sinirli`.
  - `web/src/i18n/tr.ts` and `en.ts`: `googleErrors` and `errors`.
- Test: `worker/test/signup.test.ts`, plus new cases in `worker/test/google.test.ts`.

**Interfaces:**
- Consumes:
  - `claimInviteForNewUser(db, inv, account, now)` from `worker/src/auth/invites.ts`.
  - `normalizeEmail`, `cleanName`, `fail` and `jsonBody` from `worker/src/auth/http.ts`.
  - The `register_quota(day, key, n)` table.
- Produces:
  - `POST /auth/signup`. Body `{ email, name, key, salt }`, with the same key/salt format as `/auth/join`.
    - If a live invite exists for the email → `{ status: 'active' }` and a session cookie.
    - Otherwise → `{ status: 'pending' }` and a session cookie.
  - `createPendingUser(db, { email, name, pwSalt, pwHash, googleSub, via }, ip, now): Promise<{ ok: true; userId: string; sessionToken: string } | { ok: false; reason: 'closed' | 'limited' | 'exists' | 'sub_taken' }>`.
  - `signupOpen(db): Promise<boolean>`, which reads `meta.signup_open`. Missing or `'1'` means open.
  - Error codes:

    | Code | Status | Turkish text |
    |---|---|---|
    | `signup_closed` | 403 | "Bu çalışma alanı şu an yalnız davetle katılım kabul ediyor." |
    | `signup_limited` | 429 | "Çok fazla kayıt isteği var; daha sonra deneyin." |

    `account_exists` (409) already exists and is reused.

- [ ] **Step 1: Write the failing tests.** In `signup.test.ts`:
  - `password sign-up creates a pending account with a session`. Assert:
    - the row has `status='pending'`, `role='guest'` and `signup_via='password'`;
    - the cookie is set;
    - `GET /auth/me` shows pending.
  - `sign-up with an invited email (any letter case) applies the invite`. Invite `New@Example.com` as member, sign up as `new@example.com`. Expect `status: 'active'`, role member, and the invite marked used.
  - `sign-up with an existing account email (case variant) → 409 account_exists`. No new row is created.
  - `closed sign-up → 403 signup_closed`, after `meta.signup_open = '0'`.
  - `sixth sign-up from one address in a day → 429 signup_limited`. Send the header `CF-Connecting-IP: 203.0.113.7`.
  - `51st pending request → 429 signup_limited`.

  In `google.test.ts`, reuse the existing stubbed-JWKS harness:
  - `Google sign-in with no account and no invite creates a pending account (signup_via google)`.
  - `… when sign-up is closed → redirect /login?error=kayit-kapali`.
  - `… when limited → /login?error=kayit-sinirli`.

- [ ] **Step 2: Run the tests and see them fail.** Run `npm test -w worker -- signup google`. Expected: FAIL, because the route is not found.

- [ ] **Step 3: Implement `worker/src/auth/signup.ts`.**
  - Read the open flag, the pending count, today's quota row, the existing user and a live invite in one `db.batch`.
  - When an invite exists, delegate to `claimInviteForNewUser`.
  - Otherwise insert the user, add one to `register_quota` under key `signup:<ip>` and create the session, all in one batch.
  - The address is `CF-Connecting-IP`, falling back to `'unknown'`. Wire the Google `else` branch to `createPendingUser`, with `via` set to `'google'`.

- [ ] **Step 4: Run the suites.** Run `npm test -w worker && npm test -w web`. Expected: PASS. The web i18n type check catches any missing `googleErrors` key.

- [ ] **Step 5: Commit.** `git commit -m "feat(auth): self sign-up with password or Google lands in a pending state"`

### Task 3: Approval, rejection, closing sign-up, purge

**Files:**
- Create: `worker/src/users/signups.ts`
- Modify:
  - `worker/src/index.ts`: mount `/api/signups`; add the cron purge entry.
  - `worker/src/workspace.ts`: PATCH accepts `signup_open: boolean`.
  - `worker/src/pages/tree.ts`: the `workspace` JSON gains `signup_open`, plus `pending_signups` (a number) for owner and membership_admin only, otherwise null.
  - `worker/src/users/routes.ts`: lists exclude pending.
  - `worker/src/acl/share.ts`, `worker/src/auth/routes.ts`: `/auth/invite` and `/auth/reset`.
- Test: `worker/test/signups.test.ts`, plus new cases in `worker/test/cron.test.ts`.

**Interfaces:**
- Consumes:
  - `requireUser` and `isAgent`.
  - The add-to-default-teamspace helper that `claim()` in `invites.ts` uses. Export it as `addToDefaultTeamspacesStmts(db, userId): D1PreparedStatement[]` if it is not exported yet.
  - The `changes`-row and `bumpSeq` helpers used by `workspace.ts`.
- Produces:
  - `GET /api/signups` → `{ signups: { id, email, name, via: 'password' | 'google', created_at }[] }`, newest first.
  - `POST /api/signups/:id/approve` with body `{ role }` → `{ user: { id, role } }`.
  - `POST /api/signups/:id/reject` → `{ ok: true }`. This deletes the user row and its sessions.
  - `purgePendingSignups(db, now): Promise<void>`, which deletes pending users older than 30 days (`2_592_000_000` ms).
  - Error code `account_pending_approval`, 409, Turkish text: "Bu e-postanın katılma isteği onay bekliyor; önce Ayarlar › Kişiler › Katılma istekleri'nden onaylayın."
  - The tree JSON `workspace` becomes `{ name, icon, signup_open: boolean, pending_signups: number | null }`.

- [ ] **Step 1: Write the failing tests.**
  - `owner approves as member: same session works and lands in the default teamspace`.
  - `membership_admin cannot approve as membership_admin → 403 invite_role_owner_only`.
  - `reject deletes the account and its open session gets 401`.
  - `agents cannot list/approve/reject → 403 invite_session_required` (use `mintToken`).
  - `members and guests get 403 forbidden on /api/signups`.
  - `pending users are not in /api/users or /api/users/manage`.
  - `sharing with a pending email is refused → 409 account_pending_approval`. The same applies to `/auth/invite` with that email.
  - `owner closes sign-up via PATCH /api/workspace {signup_open:false}`. Assert that `/api/tree` shows `signup_open: false` and that a membership admin's PATCH is refused 403.
  - `tree shows pending_signups to admins only`.
  - Cron: `pending requests older than 30 days are purged, younger kept`.

- [ ] **Step 2: Run the tests and see them fail.** Run `npm test -w worker -- signups cron`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - Approve runs in one batch:
    - `UPDATE users SET status='active', role=? WHERE id=? AND status='pending'`. If 0 rows change → 404 `not_found`.
    - Default-teamspace inserts, for `member` or `membership_admin` only.
    - A `changes` row and `bumpSeq`, so other admins' badges refresh.
  - The `pending_signups` count is read inside the existing tree query as a scalar subquery when the caller is an admin, so there is no extra D1 call.

- [ ] **Step 4: Run all tests.** Run `npm test`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(users): approve or reject sign-up requests; owner can close sign-up"`

### Task 4: Web — sign-up, pending screen, requests tab, legal pages

**Files:**
- Create:
  - `web/src/auth/SignupPage.tsx`
  - `web/src/auth/PendingPage.tsx`
  - `web/src/settings/SignupRequests.tsx`
  - `web/public/gizlilik.html`
  - `web/public/kosullar.html`
  - `e2e/signup.spec.ts`
- Modify:
  - `web/src/router.ts`: route `{ name: 'signup' }` for `/signup`.
  - `web/src/App.tsx`: render `PendingPage` when `me.status === 'pending'`.
  - `web/src/auth/LoginPage.tsx`: "Hesap oluştur" link, plus footer links to `/gizlilik` and `/kosullar`.
  - `web/src/settings/Members.tsx`: tab `requests`, admin only, with a count badge.
  - `web/src/settings/WorkspaceGeneral.tsx`: the toggle.
  - `web/src/shell/Sidebar.tsx`: the Settings entry shows a badge when `workspace.pending_signups > 0`.
  - `web/src/api.ts`.
  - `web/src/i18n/tr.ts` and `en.ts`.
  - `e2e/sweep/screens.ts`.
- Test: `web/test/router.test.ts` (`/signup`), `e2e/signup.spec.ts`.

**Interfaces:**
- Consumes:
  - Task 2 `POST /auth/signup`.
  - Task 3 `/api/signups*` endpoints and tree `workspace.signup_open` / `pending_signups`.
  - `api.googleStart(next)`.
- Produces:
  - `api.signup(email, name, password)`, which derives the key with the existing kdf like `join` does.
  - `api.signups()`, `api.approveSignup(id, role)`, `api.rejectSignup(id)`.
  - `api.patchWorkspace({ signup_open })`.

**UI and copy:**
- Login page: under the form, "Hesabın yok mu? **Hesap oluştur**" / "No account? **Create one**". It is shown only when the tree is unavailable, so the login page always shows it. If the server answers `signup_closed`, the sign-up page shows that error.
- Sign-up page: "Continue with Google" button, then name, email and password (minimum 8 characters, same rule as join), then "Hesap oluştur" / "Create account".
- Pending page:
  - Title "Onay bekleniyor" / "Waiting for approval".
  - Text "Hesabın oluşturuldu. Çalışma alanı sahibi ya da bir yönetici onaylayınca ErNation açılacak." / "Your account was created. ErNation opens once the workspace owner or an admin approves it."
  - Buttons "Yeniden dene" (re-reads `/auth/me`) and "Çıkış yap".
  - It also polls `/auth/me` every 30 s while visible.
- Requests tab "Katılma istekleri" / "Join requests". One row per request:
  - name, email, date;
  - the badge "Google ile doğrulandı" / "Verified by Google" or "E-posta doğrulanmadı" / "Email not verified";
  - a role select: member and guest, plus membership admin for the owner;
  - "Onayla" / "Approve" and "Reddet" / "Reject". Reject asks for confirmation.
  - Empty state: "Bekleyen istek yok." / "No pending requests."
- Workspace toggle: "Herkes katılma isteği gönderebilir" / "Anyone can request to join". The off-state hint is "Yalnız davetle katılınır." / "Only invited people can join."
- Legal pages: static, self-contained HTML (inline CSS, light/dark via `prefers-color-scheme`), Turkish first, then English on the same page. Content:
  - what is stored: email, name, Google account id, content you write, sessions;
  - why: to run the workspace;
  - no sale, no ads, no third-party sharing except Cloudflare hosting and Google sign-in;
  - deletion: ask the workspace owner, who deletes the account;
  - contact: the repo's GitHub issues URL.
  - The terms page says: team-internal tool, provided as is, GPL-3.0 source.

- [ ] **Step 1: Write the failing tests.**
  - `router.test.ts`: `parseRoute('/signup','')` returns `{ name: 'signup' }`.
  - `e2e/signup.spec.ts` uses the `e2e/helpers.ts` patterns:
    - `a stranger signs up, sees the waiting screen, owner approves, stranger's page reload shows the app`;
    - `owner rejects and the stranger is sent to login`;
    - `closed sign-up shows the closed message`;
    - `/gizlilik and /kosullar load without a session and contain both languages`.

- [ ] **Step 2: Run the tests and see them fail.** Run `npm test -w web && npx playwright test e2e/signup.spec.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the screens and the copy above.**

- [ ] **Step 4: Add Sweep screens and run the checks.**
  - Add Sweep screens `signup`, `signup-closed`, `pending`, `settings-requests` (owner with one pending request seeded in `e2e/sweep/seed.ts`), `legal-privacy` and `legal-terms`.
  - Run `npm test && npm run e2e && SWEEP_MATRIX=reduced npm run sweep`. Expected: PASS, with 0 sweep findings.

- [ ] **Step 5: Commit.** `git commit -m "feat(web): sign-up page, waiting screen, join requests and legal pages"`

### Task 5: App icon

**Files:**
- Create:
  - `brand/icon.svg`: the 1024×1024 source drawing.
  - `scripts/build-icons.mjs`.
  - Generated and committed: `web/public/icon-192.png`, `web/public/icon-512.png`, `web/public/apple-touch-icon.png` (180), `desktop/build/icon.png` (1024), `desktop/build/icon.icns`, `desktop/build/icon.ico`.
  - `web/test/icons.test.ts`.
- Modify:
  - `web/public/favicon.svg`: a 32-viewBox simplification of the same drawing.
  - `web/index.html`: apple-touch-icon and 192/512 links.
  - `web/src/auth/AuthCard.tsx` and its CSS: `.auth-mark` renders `<img src="/favicon.svg">` instead of the letter.
  - Root `package.json`: script `icons`, devDeps `@resvg/resvg-js` and `png2icons`.

**Drawing (spec §2):**
- A white box, rotated so the top-left corner sits higher (a slight isometric skew of about 4°), with a thick black outline: stroke width 6% of the size.
- A black serif "E" centered inside it. Draw it as a path, not text, so it renders the same everywhere.
- Transparent background around the box, with rounded outer corners.
- It must read at 16 px. The favicon simplifies to the box and the E, with no skew detail.

- [ ] **Step 1: Write the failing test.** `icons.test.ts` asserts:
  - the files exist;
  - the PNG sizes are 192, 512 and 180, read from the IHDR header;
  - `favicon.svg` contains no `<text` element, because the E is a path.

- [ ] **Step 2: Run the test and see it fail.** Run `npm test -w web -- icons`. Expected: FAIL.

- [ ] **Step 3: Implement.** Draw `brand/icon.svg`. Write `scripts/build-icons.mjs`: resvg rasterizes the PNGs at 16/32/64/128/256/512/1024, then png2icons writes `.icns` and `.ico`. Run `npm run icons` and commit the outputs.

- [ ] **Step 4: Check the icon by eye and run the tests.**
  - Open `brand/icon.svg` and `web/public/favicon.svg` in the browser pane at 16 px and 512 px. Attach the screenshots to the task report.
  - Run `npm test`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(brand): ErNation app icon (own drawing) for web, macOS and Windows"`

### Task 6: Desktop shell and updater (`desktop/`)

**Files:**
- Create:
  - `desktop/package.json`: name `ernation-desktop`, version `0.1.0`, private, main `src/main.js`, devDeps electron 45.2.2 and electron-builder 26.18.0, scripts `start`, `test` (`node --test test/`), `dist:mac`, `dist:win`, plus the build block below.
  - `desktop/package-lock.json`.
  - `desktop/src/main.js`, `desktop/src/preload.js`, `desktop/src/urls.js`, `desktop/src/updates.js`.
  - `desktop/test/urls.test.js`, `desktop/test/updates.test.js`.
  - `web/src/shell/DesktopUpdateBar.tsx`.
- Modify:
  - `web/src/shell/Shell.tsx` (or wherever the top-level shell renders): mount `DesktopUpdateBar`.
  - `web/src/i18n/*`.
  - `.github/workflows/ci.yml`: new job `desktop` with `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix desktop && npm test --prefix desktop`.
  - `.gitignore`: `desktop/dist`, `desktop/node_modules`.

**Interfaces:**
- Produces:
  - `desktop/src/urls.js`:
    - `appOrigin(env): string`. Defaults to `https://ernation.chairman-atlas.workers.dev`. `ERNATION_URL` is honored only for `http://localhost:<port>` or `https://<x>.workers.dev`, otherwise the default.
    - `classify(url, origin): 'app' | 'external' | 'blocked'`. Same origin → `'app'`; other `http:`/`https:`/`mailto:` → `'external'`; anything else (`file:`, `javascript:`, `data:`) → `'blocked'`.
  - `desktop/src/updates.js`, the Atlas API minus `gh`:
    - `REPO = 'ErtugrulGaziAKCAN/ernation'`;
    - `compareVersions`;
    - `selectUpdate(release, current, platform, arch)`, with asset names `ErNation-${v}-mac-universal.zip` / `ErNation-${v}-win-x64.exe` and the same digest/size/state rules;
    - `checkUpdate(current, platform, arch, fetchFn = fetch)`, using `GET https://api.github.com/repos/${REPO}/releases/latest` with `Accept: application/vnd.github+json` and a 25 s timeout;
    - `downloadUpdate(candidate, fetchFn = fetch)`, which streams `browser_download_url` into `mkdtemp(tmpdir()/ernation-update-)` and then calls `verifyDownload`;
    - `verifyDownload`;
    - `prepareInstall(download, candidate, appPath)`. macOS: the bundle must be named `ErNation.app`, `CFBundleIdentifier` must be `app.ernation.desktop`, and the same swap script as Atlas is used. Windows: run the NSIS exe detached.
  - Preload exposes `window.ernationDesktop = { version, platform, onUpdate(cb), installUpdate(), checkUpdate() }`, through `contextBridge`. It is exposed only when `location.origin === appOrigin()`.
  - IPC channels: `update:check`, `update:install`, and the push `update:state` with `{ status, version, notes, message }`.

**Shell behavior (`main.js`):**
- Single-instance lock.
- `BrowserWindow`: 1280×820, minimum 900×600.
  - macOS: `titleBarStyle: 'hiddenInset'`.
  - `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
- Persistent default session, so the cookie survives restarts.
- `setWindowOpenHandler` and `will-navigate` go through `classify`: `'external'` → `shell.openExternal` + deny; `'blocked'` → deny.
- Application menu:
  - standard Edit and View items (zoom, reload);
  - Window menu without a ⌘W close accelerator: the web app owns ⌘T/⌘W for tabs;
  - the Quit item keeps ⌘Q.
- Update check runs 10 s after launch and every hour (`unref`), only when `app.isPackaged`. Status flow: idle → checking → downloading → ready. The result is sent to the renderer.
- The web `DesktopUpdateBar` shows "Yeni sürüm hazır (v{version})" / "New version ready (v{version})". Its buttons are "Yeniden başlat ve güncelle" / "Restart and update" and "Sonra" / "Later". It renders nothing when `window.ernationDesktop` is absent.

**`build` block (in `desktop/package.json`):**

| Key | Value |
|---|---|
| appId | `app.ernation.desktop` |
| productName | `ErNation` |
| artifactName | `ErNation-${version}-${os}-${arch}.${ext}` |
| directories | `{ output: 'dist', buildResources: 'build' }` |
| files | `['src/**/*', 'package.json']` |
| mac | `{ category: 'public.app-category.productivity', icon: 'build/icon.icns', identity: null, target: [{ target: 'zip', arch: ['universal'] }] }` |
| win | `{ icon: 'build/icon.ico', signAndEditExecutable: false }` |
| nsis | `{ oneClick: true, perMachine: false, runAfterFinish: true, createDesktopShortcut: true, shortcutName: 'ErNation' }` |
| protocols | `[{ name: 'ErNation', schemes: ['ernation'] }]` (used by Task 7) |

- [ ] **Step 1: Write the failing tests.** Port Atlas's updater cases to the new names.
  - `urls.test.js`:
    - the default origin;
    - `ERNATION_URL=https://evil.example.com` → default;
    - `http://localhost:8787` accepted;
    - `classify`: same-origin page → app; `https://github.com` → external; `mailto:` → external; `file:///etc/passwd` → blocked; `javascript:alert(1)` → blocked.
  - `updates.test.js`:
    - `selectUpdate` picks the right asset per platform;
    - it skips draft, prerelease and older releases;
    - it rejects a missing digest or two matching assets;
    - `verifyDownload` rejects a size or hash mismatch, using a temp file;
    - `checkUpdate` with a stub `fetchFn` returning a release JSON yields a candidate;
    - `downloadUpdate` with a stub stream writes and verifies, and deletes its temp dir on a hash mismatch.

- [ ] **Step 2: Run the tests and see them fail.** Run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix desktop && npm test --prefix desktop`. Expected: FAIL.

- [ ] **Step 3: Implement** `urls.js`, `updates.js`, `main.js`, `preload.js` and `DesktopUpdateBar`. Add the bar's i18n strings and a web unit test: it renders nothing without the bridge, and renders the bar for a `ready` status with a stub bridge.

- [ ] **Step 4: Run the tests and a local build.**
  - Run `npm test --prefix desktop && npm test -w web`. Expected: PASS.
  - Locally: `npm run dist:mac --prefix desktop` builds `desktop/dist/ErNation-0.1.0-mac-universal.zip`.
  - Launch `desktop/dist/mac-universal/ErNation.app` with `ERNATION_URL=http://localhost:8787` against `npm run dev`. Check:
    - the login page loads;
    - signing in with a password survives an app restart;
    - an external link opens the system browser.
  - Note the results in the report.

- [ ] **Step 5: Commit.** `git commit -m "feat(desktop): Electron shell with GitHub Releases self-update"`

### Task 7: Google sign-in from the desktop app (system browser handoff)

**Files:**
- Create:
  - `worker/src/auth/desktop.ts`
  - `worker/migrations/0010_desktop_handoff.sql`
  - `worker/test/desktop-handoff.test.ts`
- Modify:
  - `worker/src/auth/google.ts`: `start` accepts `desktop=1`, which is carried in the flow cookie; the callback redirects to `/auth/desktop/handoff`.
  - `worker/src/index.ts`: cron purge.
  - `desktop/src/main.js`: protocol handler, plus `open-url` (macOS) and `second-instance` argv (Windows).
  - `web/src/auth/LoginPage.tsx` and `SignupPage.tsx`: in the desktop app, the Google button calls `window.ernationDesktop.googleSignIn()` instead of following the link.
  - `desktop/src/preload.js`: add `googleSignIn()`.

**Interfaces:**
- Produces:
  - Table `desktop_handoffs(code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL)`.
  - `GET /auth/desktop/handoff`. It requires the browser session that the Google callback just created. It stores the signed-in user under a random 32-byte code (only the SHA-256 hash is stored, 60 s expiry) and answers with a small bilingual HTML page. The page redirects to `ernation://auth?code=<code>` and shows a "ErNation'ı aç" / "Open ErNation" link.
  - `POST /auth/desktop/redeem` with body `{ code }`. It is single-use: the row is deleted in the same batch that creates a new session for that user with `client='desktop'` (only if the account is not disabled). It sets the `ern_session` cookie to that session and returns `{ ok: true }`. An expired, used or unknown code → 400 `handoff_invalid` (new error code; Turkish text "Giriş bağlantısının süresi doldu; yeniden deneyin.").
  - `purgeDesktopHandoffs(db, now)`.
  - Desktop: `googleSignIn()` opens `${origin}/auth/google/start?desktop=1&next=/` with `shell.openExternal`. On `ernation://auth?code=…`, the main process POSTs `/auth/desktop/redeem` through `session.defaultSession.fetch` (so the cookie lands in the app's cookie jar), then reloads the window.
- **Session note:** the desktop gets its own session, created at redeem time; the browser keeps its own. The handoff row holds no session token, only the user id and the code hash.

- [ ] **Step 1: Write the failing tests.**
  - `handoff page needs a session (401 → login)`.
  - `redeem sets a working desktop session`. `/auth/me` with the new cookie → 200, and the sessions row has `client = 'desktop'`.
  - `code is single-use`: a second redeem → 400 `handoff_invalid`.
  - `code expires after 60 s`: set `now` via the existing clock-injection pattern, or insert a row with a past `expires_at`.
  - `pending accounts get a pending desktop session` (same lock-out as Task 1).
  - `cron purges expired handoffs`.
  - Desktop `urls.test.js`: `parseHandoff('ernation://auth?code=abc')` → `'abc'`. Any other host or path → null.

- [ ] **Step 2: Run the tests and see them fail.** Run `npm test -w worker -- desktop-handoff && npm test --prefix desktop`. Expected: FAIL.

- [ ] **Step 3: Implement the endpoints and the handler.**

- [ ] **Step 4: Run the tests and a manual check.**
  - Run `npm test && npm test --prefix desktop`. Expected: PASS.
  - Manual, on the packaged local app against `wrangler dev`, with the Google step stubbed by the existing test JWKS only if needed: the handoff page opens the app and the app shows the signed-in shell. Record the result.

- [ ] **Step 5: Commit.** `git commit -m "feat(desktop): Google sign-in through the system browser with a one-time code"`

### Task 8: Release pipeline and docs

**Files:**
- Create:
  - `.github/workflows/desktop-release.yml`
  - `desktop/scripts/next-version.mjs`
  - `desktop/scripts/release.sh`
- Modify:
  - `README.md`: an "İndir / Download" section linking `https://github.com/ErtugrulGaziAKCAN/ernation/releases/latest`.
  - `docs/KURULUM.md`:
    - a new §9 "Masaüstü uygulaması";
    - §2 updated: Google consent published, with home page, privacy and terms URLs and the authorized domain `chairman-atlas.workers.dev`;
    - sign-up and approval explained.
  - `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md`: Plan column numbers follow the new order in spec §16.
  - `AGENTS.md`: the `desktop/` layout and its test command.

**Interfaces:**
- Consumes: `desktop/package.json` scripts and `compareVersions` from `desktop/src/updates.js`.
- Produces:
  - Release `v<version>` titled `ErNation <version>`, with assets `ErNation-<v>-mac-universal.zip`, `ErNation-<v>-win-x64.exe` and `ErNation-<v>-win-x64.zip`.
  - Release notes: `## Değişiklikler` plus the git log of `desktop/` since the previous tag.

**Workflow and versioning:**
- Workflow triggers:
  - push to `main` with paths `desktop/**` or `.github/workflows/desktop-release.yml`;
  - `workflow_dispatch`.
- Job settings:
  - `runs-on: macos-latest`, timeout 40 min;
  - `permissions: contents: write`;
  - concurrency group `ernation-desktop-release`, with `cancel-in-progress: false`;
  - env `GH_TOKEN: ${{ github.token }}`.
- Job steps: checkout (fetch-depth 0), setup-node (`.nvmrc`), `npm ci --prefix desktop`, `npm test --prefix desktop`, `sh desktop/scripts/release.sh`.
- `release.sh` follows Atlas's `scripts/release.sh`. In CI it exits 0 when `HEAD` is not the tip of `origin/main`. It builds mac then win with `--config.extraMetadata.version=$VERSION` and `CSC_IDENTITY_AUTO_DISCOVERY=false`.
- `next-version.mjs`: the `package.json` version if its tag is free and no higher tag exists; otherwise the highest tag with patch + 1.

- [ ] **Step 1: Write the failing test.** `desktop/test/next-version.test.js` checks four cases: no tags; tag equal to the package version; a higher tag exists; an invalid tag is ignored.

- [ ] **Step 2: Run the test and see it fail.** Run `npm test --prefix desktop`. Expected: FAIL.

- [ ] **Step 3: Implement** the script, `release.sh`, the workflow and the docs.

- [ ] **Step 4: Run the tests and a dry run.**
  - Run `npm test --prefix desktop`. Expected: PASS.
  - Run `sh desktop/scripts/release.sh --dry-run`, which prints the version and asset names and builds nothing. Expected output: `0.1.0` and the three names.

- [ ] **Step 5: Commit.** `git commit -m "ci(desktop): publish Mac and Windows builds to GitHub Releases"`

### Task 9: Go live (controller; outward-facing steps need the user's OK where marked)

No code. This task is done by the controller after the final review.

1. Open a PR from `plan-02-access-desktop` into `main`. When CI is green, merge it (the user already approved merging Plan work into `main`, 2026-11-30). Apply migrations 0009 and 0010 remotely, then deploy. Workers Builds may already do both once the user connects it.
2. Google Auth Platform, project `ernation`:
   - Branding: home page `https://ernation.chairman-atlas.workers.dev`, privacy `…/gizlilik`, terms `…/kosullar`, authorized domain `chairman-atlas.workers.dev`.
   - Audience → **Publish app**.
   - If Google asks for verification, record exactly what it asks and report it.
3. The merge triggers `desktop-release.yml`, which should create `v0.1.0`. Check that the assets and their GitHub `digest` fields are present.
4. Install on this Mac:
   - download the mac zip from the release into a fresh folder;
   - unzip it into `/Applications/ErNation.app`;
   - remove the quarantine flag (`xattr -dr com.apple.quarantine /Applications/ErNation.app`), because the app is the user's own unsigned build;
   - open it and confirm the live login page loads.
5. Update check: bump `desktop/package.json` to `0.1.1` with a visible change (the window title shows the version in About), push, and wait for the `v0.1.1` release. In the installed `0.1.0`, the bar "Yeni sürüm hazır" appears; "Yeniden başlat ve güncelle" relaunches as `0.1.1`. This is the same proof Atlas used.
6. Live smoke:
   - sign up from a private window with a throwaway email → waiting screen;
   - the owner sees the badge and the request, then rejects it.
   - Record the `wrangler tail` `cpuTime` for `/auth/signup`, `/api/signups`, `/auth/desktop/redeem` (all must stay under 10 ms).
