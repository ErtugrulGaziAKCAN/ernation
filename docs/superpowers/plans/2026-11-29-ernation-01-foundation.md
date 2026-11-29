# ErNation Plan 1 — Denemeler ve Temel (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aşama 0'ın dört riskli varsayımını gerçek Cloudflare ücretsiz planında ölçmek, ardından ErNation'ın temelini kurmak: davetle giriş (e-posta + şifre ve Google), oturumlar, erişim anahtarları, sayfa ağacı API'si, değişiklik günlüğü ve sekmeli, kenar çubuklu web kabuğu — canlı `ernation` Worker'ında, her `main` push'unda kendiliğinden yayınlanarak.

**Architecture:** Tek Cloudflare Worker (Hono yönlendirici) sabit dosyaları (Vite + React web uygulaması) sunar, `/auth` ve `/api` isteklerini D1'den yanıtlar. Kod npm workspaces ile `shared/`, `worker/`, `web/` paketlerine bölünür. Testler workerd içinde gerçek D1 ile (`@cloudflare/vitest-pool-workers`) ve uçtan uca Playwright ile `wrangler dev` üzerinde koşar.

**Tech Stack:** TypeScript 5.x, Node 22+, npm workspaces, Cloudflare Workers + D1 (wrangler 4.x), Hono 4.x, React 19 + Vite, Vitest + `@cloudflare/vitest-pool-workers`, Playwright. Spike'larda: `y-partyserver`, `yjs`, `@blocknote/core` + `@blocknote/server-util`.

**Spec:** `docs/superpowers/specs/2026-11-29-ernation-design.md`

## Plan dizisi (alt sistem başına bir plan)

| # | Plan | Üretir |
|---|---|---|
| **1** | **Denemeler ve temel (bu dosya)** | Giriş, sayfa ağacı, sekmeli kabuk, canlı yayın |
| 2 | Veritabanı motoru (`shared/`) | Alan türleri, formül motoru, roll-up, filtre/sıralama, ilişki eşleme + Workspace DO |
| 3 | Veritabanı arayüzü | Tablo/pano/liste görünümleri, alan menüleri, satır paneli |
| 4 | Editör ve birlikte düzenleme | BlockNote + PageRoom DO + dosyalar DO |
| 5 | Yorumlar, bahsetmeler, Gelen Kutusu, arama | |
| 6 | MCP ve Atlas bağlantısı | `/mcp` araçları, Atlas `server/sync.js` değişimi, `/chairman-memory` güncellemesi |
| 7 | Masaüstü uygulaması | Electron kabuğu, güncelleyici, GitHub Actions sürümleri |
| 8 | Notion'dan taşıma | `tools/migrate` + karşılaştırma raporu + prova |
| 9 | Yedek, kota göstergesi, sağlamlaştırma | Gecelik dışa aktarma, kullanım uyarısı, son gözden geçirme |

Her plan bir öncekinin bittiği yerden başlar; Plan 2–9 bu plan bittikten ve Aşama 0 sonuçları spec'e işlendikten sonra yazılır.

## Global Constraints

- Maliyet 0: hiçbir Cloudflare/Google/GitHub hizmetine kart girilmez; R2 ve Cloudflare Access kullanılmaz.
- Repo herkese açık: koda, test verisine veya commit'lere hiçbir anahtar, şifre, token, kişisel veri girmez; her push'ta gizli bilgi taraması koşar.
- Worker CPU: istek başına 10 ms (ücretsiz plan). Bir istekte D1 çağrıları `batch` ile birleştirilir (her D1 çağrısı ~1 ms CPU, Atlas'ta ölçüldü); büyük JSON ayrıştırılmaz, saklanan JSON metni birleştirilerek yanıt kurulur.
- Kimlikler UUID (v4, küçük harf, tireli); Notion'dan gelecek kimliklerle aynı biçim.
- Oturum çerezi: `ern_session`, `HttpOnly; Secure; SameSite=Lax; Path=/`, 30 gün kayar süre.
- Erişim anahtarı biçimi: `ern_` + 32 rastgele baytın base64url'i; sunucuda yalnız SHA-256 özeti.
- Şifre: tarayıcıda PBKDF2-SHA256, 600.000 tur, kullanıcıya özel 16 baytlık tuz, 32 bayt çıktı; sunucu bu çıktının SHA-256'sını saklar ve sabit sürede karşılaştırır.
- Davet bağlantısı 7 gün geçerli, tek kullanımlık.
- Roller: `owner`, `member`, `guest` (guest yalnız okur).
- Silme: çöp kutusu 30 gün.
- Arayüz metinleri Türkçe ve tek dosyada (`web/src/i18n/tr.ts`).
- Bağımlılık sürümleri tam (exact) yazılır ve kurulum anında en az 14 günlük sürüm seçilir.
- Worker adı `ernation`, D1 adı `ernation`, adres `https://ernation.chairman-atlas.workers.dev`.

## Review Focus

1. **Türkçe karakter ve emoji içeren başlıklar** (`İş Ağacı 🧪`) — kaydedilir, sıralanır, aranır ve sekmede kesilmeden görünür. → Task 9 testi.
2. **Bir sayfayı kendi alt sayfasının altına taşıma** — döngü oluşmaz, 409 döner. → Task 9 testi.
3. **Kullanılmış ya da süresi geçmiş davet bağlantısı** — ikinci kullanım ve 7 günden eski davet reddedilir, anlaşılır mesaj gösterilir. → Task 6 testi.
4. **Alt sayfaları olan bir sayfayı silip geri yükleme** — alt ağaç birlikte çöpe gider ve birlikte geri gelir; tablo satırları da dahil. → Task 9 testi.
5. **Aynı anda iki istemcinin aynı yere sayfa eklemesi** — iki sayfanın sırası çakışmaz, ikisi de görünür. → Task 9 testi.

---

### Task 1: Repo iskeleti, testler ve CI

**Files:**
- Create: `package.json` (workspaces: `shared`, `worker`, `web`), `tsconfig.base.json`, `.nvmrc` (`22`)
- Create: `worker/package.json`, `worker/wrangler.jsonc`, `worker/src/index.ts`, `worker/vitest.config.ts`, `worker/test/health.test.ts`
- Create: `shared/package.json`, `shared/src/index.ts`
- Create: `web/package.json`, `web/vite.config.ts`, `web/index.html`, `web/src/main.tsx`
- Create: `.github/workflows/ci.yml`, `.gitleaks.toml`

**Interfaces:**
- Produces: `GET /api/health` → `200 {"ok":true,"version":"<package.json version>"}`; `npm test` (tüm paketler), `npm run dev` (`wrangler dev`, web build dahil), `npm run deploy`.

- [ ] **Step 1: Write the failing test** `worker/test/health.test.ts`

```ts
import { SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
it('health answers ok with the version', async () => {
  const res = await SELF.fetch('https://ernation.test/api/health');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
});
```

- [ ] **Step 2: Run** `npm test -w worker` → FAIL (no handler).
- [ ] **Step 3: Implement** Hono app in `worker/src/index.ts` with `/api/health`; `wrangler.jsonc`: name `ernation`, `main: src/index.ts`, `compatibility_date` = a date ≥14 days before install, `compatibility_flags: ["nodejs_compat"]`, `assets: { directory: "../web/dist", binding: "ASSETS", run_worker_first: ["/api/*", "/auth/*", "/mcp"] }`, `build.command: "npm run build -w web"`, D1 binding `DB` (database_id filled in Task 12; local tests use the pool's D1).
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: CI** `.github/workflows/ci.yml` on push/PR: `npm ci`, `npm test`, `npm run build -w web`, gitleaks action with `.gitleaks.toml` (rules: Notion `ntn_`/`secret_`, Google `GOCSPX-`, `ern_` tokens, generic high-entropy). Push and confirm the workflow is green.
- [ ] **Step 6: Commit** `chore: workspace skeleton, health endpoint, CI with secret scan`

### Task 2: Deneme A — Durable Object işlemci payı (atılacak kod)

**Files:**
- Create: `spikes/do-cpu/wrangler.jsonc`, `spikes/do-cpu/src/index.ts`, `spikes/do-cpu/README.md` (sonuç)

**Interfaces:** Produces: karar — "Workspace DO formül sonuçlarını sunucuda hesaplar" (evet/hayır). Spec §17 güncellenir.

- [ ] **Step 1:** Worker `ernation-spike-cpu` (ayrı ad), SQLite-backed DO `Burn` with `burn(ms: number): Promise<{ms:number}>` doing busy work (SHA-256 loop) for `ms` ms; Worker route `/burn?ms=N` calls the DO via RPC.
- [ ] **Step 2:** Deploy; call `/burn?ms=5`, `50`, `500`, `5000` three times each while `npx wrangler tail ernation-spike-cpu --format json` records `cpuTime` and `outcome`.
- [ ] **Step 3:** Record in `spikes/do-cpu/README.md`: the largest `ms` with `outcome: ok` on all three calls, and the error text above it. Expected decision rule: ≥500 ms ok → server-side formulas; otherwise client/paged evaluation (spec §17 fallback).
- [ ] **Step 4:** Update spec §17 and §4 ("Formül ve roll-up sonuçları …") with the measured result; `npx wrangler delete ernation-spike-cpu`.
- [ ] **Step 5: Commit** `spike: Durable Object CPU allowance on the free plan (result in spec)`

### Task 3: Deneme B — Yjs odası uyku ve kalıcılık (atılacak kod)

**Files:**
- Create: `spikes/yjs-room/wrangler.jsonc`, `spikes/yjs-room/src/index.ts`, `spikes/yjs-room/test/room.mjs`, `spikes/yjs-room/README.md`

**Interfaces:** Produces: `PageRoom` için onaylanmış desen (YServer `onLoad`/`onSave`, `static options = { hibernate: true }`, kayıt aralığı).

- [ ] **Step 1:** `YServer` subclass `Room` persisting the Yjs update to DO SQLite in `onSave` (callback options: wait 2000 ms, max wait 30000 ms) and loading it in `onLoad`.
- [ ] **Step 2:** `test/room.mjs` (Node, `yjs` + `y-partyserver/provider` over `ws`): client A writes 200 characters, client B sees them within 2 s; both disconnect; wait 120 s (hibernation); client C connects and reads the same 200 characters; then deploy a new version (`wrangler deploy`) and repeat C.
- [ ] **Step 3:** Run against the deployed spike; record pass/fail per check, `wrangler tail` CPU per message, and rows written per save in `README.md`.
- [ ] **Step 4:** Update spec §9 with the confirmed pattern or the failure and chosen alternative (`y-durableobjects`); delete the spike Worker.
- [ ] **Step 5: Commit** `spike: Yjs room hibernation and persistence (result in spec)`

### Task 4: Deneme C — BlockNote ↔ markdown gidiş-dönüş

**Files:**
- Create: `spikes/blocknote-md/roundtrip.mjs`, `spikes/blocknote-md/README.md`
- Input (read only): `../chairman-atlas/notion/pages/*.md` (7 dosya)

**Interfaces:** Produces: içerik saklama kararı — D1'de `content_md` BlockNote'un markdown dışa aktarımı mı, yoksa BlockNote JSON + ayrı markdown mı.

- [ ] **Step 1:** Script: for each file, `ServerBlockNoteEditor.create().tryParseMarkdownToBlocks(md)` → `blocksToMarkdownLossy(blocks)`; write a unified diff per file.
- [ ] **Step 2:** Run with Node; record per file: changed line count and which constructs change (tables, nested lists, callouts, links, emoji).
- [ ] **Step 3:** Decision in `README.md` and spec §4: if any table/list/link is lost, store BlockNote JSON as the source of truth and markdown only as a derived copy.
- [ ] **Step 4: Commit** `spike: BlockNote markdown round-trip on the protocol pages (result in spec)`

### Task 5: D1 şeması (göç 0001)

**Files:**
- Create: `worker/migrations/0001_init.sql`
- Create: `worker/test/schema.test.ts`

**Interfaces:**
- Produces: tables exactly as spec §4: `users`, `invites`, `sessions`, `api_tokens`, `pages`, `databases`, `comments`, `notifications`, `changes`, `history`, `files`, `pages_fts` (FTS5, `tokenize = 'unicode61 remove_diacritics 2'`), `meta(key PRIMARY KEY, value)`. Indexes: `pages(parent_id, position)`, `pages(trashed_at)`, `changes(seq)`, `sessions(user_id)`, `notifications(user_id, read_at)`.

- [ ] **Step 1: Failing test** — applies migrations via the pool's `applyD1Migrations`, then asserts each table exists (`SELECT name FROM sqlite_master`) and that `pages_fts` finds `'iş ağacı'` for a page titled `İş Ağacı 🧪` (Review Focus 1).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Write** `0001_init.sql` per spec §4 (+ `meta` rows `epoch` random UUID, `seq` `0`). FTS kept in sync by triggers on `pages` insert/update/delete of `title`, `content_text`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): initial D1 schema with FTS5 search`

### Task 6: Davet, şifre ve oturum

**Files:**
- Create: `worker/src/auth/crypto.ts`, `worker/src/auth/invites.ts`, `worker/src/auth/password.ts`, `worker/src/auth/session.ts`, `worker/src/auth/routes.ts`
- Create: `shared/src/kdf.ts` (browser + test use)
- Create: `worker/test/auth.test.ts`

**Interfaces:**
- Produces (shared): `deriveClientKey(password: string, saltB64: string): Promise<string>` (PBKDF2-SHA256, 600000, 32 bytes, base64url).
- Produces (worker):
  - `POST /auth/invite` (owner) `{email, role}` → `{url}` (`/join#<token>`).
  - `GET /auth/salt?email=` → `{salt}` (unknown emails get a deterministic fake salt, HMAC of email with `meta.salt_secret`, so existence is not revealed).
  - `POST /auth/join` `{token, name, key}` → sets cookie, `{user}`; `POST /auth/login` `{email, key}` → sets cookie; `POST /auth/logout`; `GET /auth/me` → `{user}` or 401.
  - `requireUser(c): Promise<User>` middleware (cookie or, from Task 8, Bearer); `User = {id, email, name, role}`.
  - `createSession(db: D1Database, userId: string, client: 'web'|'desktop'): Promise<string>` (returns the raw token; stores its hash) and `setSessionCookie(c, token)`.
  - `POST /auth/reset` (owner) `{email}` → `{url}`; join flow reused for setting a new password.

- [ ] **Step 1: Failing tests** in `auth.test.ts`:
  - `owner invites, invitee joins with a password and is signed in` (cookie attributes exactly `HttpOnly; Secure; SameSite=Lax; Path=/`).
  - `login with the right key works, wrong key gives 401 after constant-time compare`.
  - `an invite cannot be used twice` → 410 `{"error":"Bu davet bağlantısı kullanılmış."}`; `an invite older than 7 days is rejected` → 410 `{"error":"Bu davetin süresi dolmuş."}` (Review Focus 3).
  - `salt for an unknown email looks like a real one` (same length, stable across calls).
  - `guest cannot invite` → 403.
  - `repeated wrong logins slow down`: the 6th wrong key for one email within 15 minutes gets 429 with `Retry-After` ≥ 30, doubling on each further miss up to 900; a right key after the wait signs in (spec §7 "giriş denemelerinde artan bekleme").
  - `session slides: a request after 29 days extends expiry to now + 30 days`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** — tokens are 32 random bytes base64url; store only SHA-256 hex. Server stores `pw_hash = sha256(key)`; compare with `crypto.subtle.timingSafeEqual`. Bootstrap: if `users` is empty, `POST /auth/invite` is allowed once without a session when the request carries header `X-Bootstrap: <BOOTSTRAP_SECRET>` (Worker secret) and creates the `owner` invite.
- [ ] **Step 4: Run** → PASS; check `wrangler tail` locally is not needed — CPU is measured in Task 12.
- [ ] **Step 5: Commit** `feat(auth): invites, client-derived passwords, sliding sessions`

### Task 7: Google ile giriş

**Files:**
- Create: `worker/src/auth/google.ts`
- Create: `worker/test/google.test.ts`

**Interfaces:**
- Consumes: `session.ts` `createSession(db, userId, client): Promise<string>`.
- Produces: `GET /auth/google/start?next=` (state + PKCE in a 10-minute `ern_oauth` cookie) and `GET /auth/google/callback` → sets session, redirects to `next`. Secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

- [ ] **Step 1: Failing tests** with `fetchMock` for `https://oauth2.googleapis.com/token`:
  - `a Google account whose verified email has a pending invite joins and gets that invite's role`.
  - `a Google account with no invite and no user is refused` → redirect to `/login?error=davet-yok`.
  - `a mismatched state is refused` → 400.
  - `an unverified Google email is refused`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** — verify the ID token's `iss`, `aud`, `exp`, `email_verified` with Google's JWKS (`https://www.googleapis.com/oauth2/v3/certs`, cached in `meta` for 1 h); link `google_sub` on first login.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(auth): Google sign-in for invited emails`

### Task 8: Erişim anahtarları (AI ajanları ve araçlar için)

**Files:**
- Create: `worker/src/auth/tokens.ts`
- Modify: `worker/src/auth/session.ts` (`requireUser` accepts `Authorization: Bearer ern_…`)
- Create: `worker/test/tokens.test.ts`

**Interfaces:**
- Produces: `POST /api/tokens {label}` → `{token, id}` (token shown once); `GET /api/tokens` → `[{id,label,created_at,last_used_at}]`; `DELETE /api/tokens/:id`. `requireUser` returns `{...user, via: 'session'|'token', tokenLabel?}`.

- [ ] **Step 1: Failing tests:** `a token authenticates as its user`; `a revoked token gets 401 immediately`; `listing never returns the token or its hash`; `last_used_at updates at most once per minute` (bounded D1 writes).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(auth): personal access tokens for agents`

### Task 9: Sayfa ağacı API'si ve değişiklik günlüğü

**Files:**
- Create: `shared/src/position.ts` (kesirli sıra anahtarları)
- Create: `worker/src/pages/routes.ts`, `worker/src/pages/tree.ts`, `worker/src/changes.ts`
- Create: `shared/test/position.test.ts`, `worker/test/pages.test.ts`, `worker/test/changes.test.ts`

**Interfaces:**
- Produces (shared): `between(a: string|null, b: string|null): string` (lexicographic keys, base-62).
- Produces (worker):
  - `GET /api/tree` → all non-trashed `{id,parent_id,parent_kind,kind,title,icon,position}` (JSON text concatenated, no re-encode).
  - `POST /api/pages {parent_id|null, title?, icon?, after?: id}` → page; `PATCH /api/pages/:id {title?, icon?, cover?}`; `POST /api/pages/:id/move {parent_id|null, after?: id}`; `DELETE /api/pages/:id` (trash subtree); `POST /api/pages/:id/restore`; `GET /api/trash`.
  - Every write appends `changes(seq, page_id, kind, actor_id, at)` with `seq` taken inside the same batch: `(SELECT CAST(value AS INTEGER) FROM meta WHERE key='seq') + n` and `meta.seq` bumped in the batch (pattern proven in Atlas `server/sync.js`).
  - `GET /api/changes?since=N` → `{epoch, seq, more, changes:[{seq,page_id,kind}]}` (1000 per page).
  - Guests: all writes → 403.

- [ ] **Step 1: Failing tests:**
  - `between` keeps order for 1.000 random inserts and never returns equal keys.
  - `create, rename, list` round-trips a title `İş Ağacı 🧪` unchanged (Review Focus 1).
  - `moving a page under its own descendant is refused` → 409 `{"error":"Bir sayfa kendi alt sayfasının altına taşınamaz."}` (Review Focus 2).
  - `trashing a page trashes its subtree and restore brings all back`, including `kind='row'` children (Review Focus 4).
  - `two creates with the same after-id both appear, in distinct positions` (Review Focus 5).
  - `changes are numbered without gaps and a client that saw N gets only later ones`.
  - `trash older than 30 days is purged by the cron handler`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (cycle check with a recursive CTE on `parent_id`). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(pages): page tree API, trash, ordered change log`

### Task 10: Web kabuğu — giriş, kenar çubuğu, sekmeler

**Files:**
- Create: `web/src/api.ts`, `web/src/i18n/tr.ts`, `web/src/theme.css` (Notion'a yakın: Inter yerine sistem yazı tipi, 14 px gövde, kenar çubuğu `#f7f7f5`/koyu `#202020`)
- Create: `web/src/auth/LoginPage.tsx`, `web/src/auth/JoinPage.tsx`
- Create: `web/src/shell/Sidebar.tsx`, `web/src/shell/PageTree.tsx`, `web/src/shell/Tabs.tsx`, `web/src/shell/tabs-store.ts`, `web/src/page/PageView.tsx` (başlık + simge düzenleme; gövde Plan 4'te)
- Create: `web/test/tabs-store.test.ts`, `e2e/shell.spec.ts`, `playwright.config.ts`

**Interfaces:**
- Consumes: Task 6–9 endpoints; `deriveClientKey` from `shared`.
- Produces: `useTabs()` store: `open(pageId, {newTab?:boolean})`, `close(tabId)`, `activate(tabId)`, `tabs: {id,pageId,title}[]`, persisted in `localStorage` key `ern.tabs` (try/catch; works without storage). URL `/p/<pageId>`.

- [ ] **Step 1: Failing unit tests** (`tabs-store.test.ts`): opening an already open page activates it; ⌘-click opens a second tab; closing the active tab activates its right neighbour, else the left; state survives reload; corrupt storage falls back to one empty tab.
- [ ] **Step 2: Failing e2e** (`e2e/shell.spec.ts`, against `wrangler dev` with a bootstrapped owner):
  - owner signs in with a password; creates page `İş Ağacı 🧪`, a child page, drags the child to the root; renames; trashes and restores the parent;
  - opens two pages in tabs with ⌘T and middle-click; reload keeps both tabs;
  - a second browser context (member) sees the new page within 3 s (polls `/api/changes` every 2 s while visible);
  - no console errors; dark theme toggles.
- [ ] **Step 3: Run** → FAIL. **Step 4: Implement** (React 19, no router library: `history.pushState` + `popstate`). **Step 5: Run** → PASS.
- [ ] **Step 6: Commit** `feat(web): sign-in, sidebar page tree, persistent tabs`

### Task 11: Kullanıcılar ve davetler ekranı (yalnız sahip)

**Files:**
- Create: `worker/src/users/routes.ts`, `web/src/settings/Members.tsx`, `web/src/settings/Tokens.tsx`
- Test: `worker/test/users.test.ts`, extend `e2e/shell.spec.ts`

**Interfaces:**
- Produces: `GET /api/users` (all signed-in roles), `PATCH /api/users/:id {role|disabled}` (owner; the last owner cannot be demoted or disabled → 409).
- [ ] **Step 1: Failing tests:** owner changes a member to guest and the guest's next write gets 403; disabling a user ends their sessions and tokens; last owner protection.
- [ ] **Step 2–4:** Run → FAIL, implement, run → PASS. E2E: owner creates an invite, copies the link, a new context joins; Tokens page creates a token, shows it once, revokes it.
- [ ] **Step 5: Commit** `feat(settings): members, invites and access tokens screens`

### Task 12: Canlı yayın ve otomatik dağıtım

**Files:**
- Modify: `worker/wrangler.jsonc` (real `database_id`), `README.md` (kurulum)
- Create: `docs/KURULUM.md` (Cloudflare, Google OAuth istemcisi, ilk sahip daveti)

**Interfaces:** Produces: canlı `https://ernation.chairman-atlas.workers.dev`, `main` push'unda otomatik dağıtım.

- [ ] **Step 1:** `npx wrangler d1 create ernation`; put the id in `wrangler.jsonc`; `npx wrangler d1 migrations apply ernation --remote`.
- [ ] **Step 2 (kullanıcı):** Google Cloud Console'da OAuth istemcisi (Web), yönlendirme adresi `https://ernation.chairman-atlas.workers.dev/auth/google/callback`; kullanıcı `npx wrangler secret put GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `BOOTSTRAP_SECRET` komutlarını kendi terminalinde çalıştırır (değerler sohbete yazılmaz).
- [ ] **Step 3:** `npx wrangler deploy`; bootstrap the owner invite with `curl -X POST …/auth/invite -H "X-Bootstrap: $BOOTSTRAP_SECRET"` run by the user; owner joins.
- [ ] **Step 4:** Cloudflare › Workers & Pages › ernation › Settings › Builds: connect `ErtugrulGaziAKCAN/ernation`, branch `main`, root `/`, deploy `npx wrangler deploy --config worker/wrangler.jsonc`, preview builds off. Push a README change and confirm a new deployment appears (`npx wrangler deployments list`).
- [ ] **Step 5: Measure:** `npx wrangler tail ernation --format json` while running the e2e suite against production with a throwaway member: every request `cpuTime ≤ 10` (login included); record max per route in `docs/KURULUM.md`.
- [ ] **Step 6: Commit** `chore: production deploy, auto-deploy on main, setup guide`
