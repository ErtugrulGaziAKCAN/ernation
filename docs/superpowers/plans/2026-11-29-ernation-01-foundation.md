# ErNation Plan 1 — Denemeler ve Temel (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aşama 0'ın dört riskli varsayımını gerçek Cloudflare ücretsiz planında ölçmek, ardından ErNation'ın temelini kurmak: davetle giriş (e-posta + şifre ve Google), Notion'daki rollerin ve izin modelinin tamamı (teamspace'ler, özel sayfalar, paylaşım menüsü, izin seviyeleri, misafirler), erişim anahtarları, izne duyarlı sayfa ağacı API'si, değişiklik günlüğü ve Notion görünümünde, bölümlü kenar çubuklu ve sekmeli web kabuğu — canlı `ernation` Worker'ında, her `main` push'unda kendiliğinden yayınlanarak.

**Architecture:** Tek Cloudflare Worker (Hono yönlendirici) sabit dosyaları (Vite + React web uygulaması) sunar, `/auth` ve `/api` isteklerini D1'den yanıtlar. Kod npm workspaces ile `shared/`, `worker/`, `web/` paketlerine bölünür. İzinler her sayfada saklanan bir `acl_id` ile çözülür: sayfa izinlerini bağlı olduğu alandan (teamspace ya da kişinin özel bölümü) veya kendine özel izinleri olan en yakın atasından alır; görünürlük sorguları bu anahtar üzerinden tek SQL ile yapılır. Testler workerd içinde gerçek D1 ile (`@cloudflare/vitest-pool-workers`) ve uçtan uca Playwright ile `wrangler dev` üzerinde koşar.

**Tech Stack:** TypeScript 5.x, Node 22+, npm workspaces, Cloudflare Workers + D1 (wrangler 4.x), Hono 4.x, React 19 + Vite, Vitest + `@cloudflare/vitest-pool-workers`, Playwright. Spike'larda: `y-partyserver`, `yjs`, `@blocknote/core` + `@blocknote/server-util`.

**Spec:** `docs/superpowers/specs/2026-11-29-ernation-design.md` ve özellik listesi `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` (her özelliğin aşaması ve planı orada).

## Plan dizisi (alt sistem başına bir plan)

| # | Plan | Üretir |
|---|---|---|
| **1** | **Denemeler ve temel (bu dosya)** | Giriş, roller, teamspace'ler, özel sayfalar, paylaşım menüsü ve izin motoru, sayfa ağacı, Notion görünümlü kabuk (kenar çubuğu bölümleri, sekmeler), Türkçe/İngilizce, okunur temalar, AI bağlayıcısı (MCP) ve rehberi, uygulama çapı arayüz taraması, canlı yayın |
| 2 | Veritabanı motoru (`shared/`) | Bütün alan türleri, ilişkiler, Formüller 2.0'ın tamamı, bütün roll-up fonksiyonları, filtre/sıralama/gruplama/hesaplama motoru, alt öğeler + Workspace DO |
| 3 | Veritabanı görünümleri ve satır sayfası | Tablo, pano, liste, grafik, form; bağlı (linked) görünümler; satır sayfası düzeni; şablonlar; yan/orta/tam sayfa açma |
| 4 | Editör ve birlikte düzenleme | BlockNote + sütunlar + bütün Aşama 1 blokları, slash menüsü, kısayollar, sayfa seçenekleri, sürüm geçmişi; PageRoom DO + Files DO |
| 5 | Yorumlar, bahsetmeler, Gelen Kutusu, arama, geri bağlantılar | |
| 6 | Atlas bağlantısı | Atlas `server/sync.js` değişimi, `/chairman-memory` güncellemesi (MCP bağlayıcısı Plan 1'de kurulur; her plan kendi araçlarını ekler) |
| 7 | Masaüstü uygulaması | Electron kabuğu, sekmeler, güncelleyici, GitHub Actions sürümleri |
| 8 | Notion'dan taşıma | `tools/migrate` + karşılaştırma raporu + prova |
| 9 | Yedek, kota göstergesi, sağlamlaştırma | Gecelik dışa aktarma, kullanım uyarısı, son gözden geçirme |
| 10+ | Aşama 2 | Takvim, zaman çizelgesi, galeri, harita, akış, pano görünümleri; senkron bloklar; butonlar ve otomasyonlar; web'de yayınlama; çevrimdışı; ötekiler (özellik listesinde) |

Her planın bitme koşulları (kullanıcı isteği, 2026-11-29): (a) yeni ekranlar Task 18'deki uygulama çapı arayüz taramasına eklenir ve geçer; (b) yeni yetenekler MCP bağlayıcısına araç olarak eklenir ve bağlayıcı rehberi güncellenir; (c) Plan 2'den itibaren özel `chairman-atlas` reposundaki Chairman/Atlas birebir uyumluluk paketi geçer (Chairman şeması herkese açık bu repoya girmez).

Her plan bir öncekinin bittiği yerden başlar; Plan 2–9 bu plan bittikten ve Aşama 0 sonuçları spec'e işlendikten sonra yazılır.

Sonraki planlara notlar (Plan 1 son gözden geçirmesi, R23):
- **Plan 2:** `Workspace` DO değişiklikleri açık istemcilere WebSocket ile iter; `/api/changes` yoklaması yedek yol olur ve istemci ağacın tamamını değil yalnız değişen sayfaları alır. Tablo satırları (`kind = 'row'`) kenar çubuğu ağacında değildir (veritabanı görünümlerinde yaşar); satırların alt sayfaları için kural burada konur.
- **Plan 4:** sayfa içeriği kaydı (Yjs/D1 içerik yazması) ağacı değiştiren bir `changes` satırı yazmaz, yani açık istemcilerde ağacın tamamını yeniden çektirmez; yalnız ağaçta görünen alanlar (başlık, simge, konum, izin, çöp) yazar. Kapak `GET /api/pages/:id` ile döner; "Kapak ekle" o zaman açılır.
- **Plan 8'den önce:** `/api/tree` bölünür ya da sayfalanır (D1 tek değer sınırı ~2 MB; bütün ağaç tek JSON metni); taşımadan önce gerçek sayfa sayısıyla `rows_read` ve yanıt boyu ölçülür.

## Global Constraints

- Maliyet 0: hiçbir Cloudflare/Google/GitHub hizmetine kart girilmez; R2 ve Cloudflare Access kullanılmaz.
- Repo herkese açık: koda, test verisine veya commit'lere hiçbir anahtar, şifre, token, kişisel veri girmez; her push'ta gizli bilgi taraması koşar.
- Worker CPU: istek başına 10 ms (ücretsiz plan). Bir istekte D1 çağrıları `batch` ile birleştirilir (her D1 çağrısı ~1 ms CPU, Atlas'ta ölçüldü); büyük JSON ayrıştırılmaz, saklanan JSON metni birleştirilerek yanıt kurulur.
- Kimlikler UUID (v4, küçük harf, tireli); Notion'dan gelecek kimliklerle aynı biçim.
- Oturum çerezi: `ern_session`, `HttpOnly; Secure; SameSite=Lax; Path=/`, 30 gün kayar süre.
- Erişim anahtarı biçimi: `ern_` + 32 rastgele baytın base64url'i; sunucuda yalnız SHA-256 özeti.
- Şifre: tarayıcıda PBKDF2-SHA256, 600.000 tur, kullanıcıya özel 16 baytlık tuz, 32 bayt çıktı; sunucu bu çıktının SHA-256'sını saklar ve sabit sürede karşılaştırır.
- Davet bağlantısı 7 gün geçerli, tek kullanımlık.
- Çalışma alanı rolleri (Notion'daki gibi): `owner` (çalışma alanı sahibi), `membership_admin` (üye/misafir ekler-çıkarır), `member`, `guest` (yalnız kendisiyle paylaşılan sayfaları görür; teamspace'e ve "herkes" iznine giremez).
- Sayfa izin seviyeleri (artan sırada): `none`, `view`, `comment`, `edit_content` (yalnız veritabanı satırları ve değerleri), `edit`, `full` (düzenle + paylaş). Bir kişinin bir sayfadaki izni, sahip olduğu bütün yollardan (kişi, teamspace üyeliği, herkes) gelen en geniş seviyedir.
- Gizlilik: özel bölümdeki bir sayfa ve altı yalnız sahibine görünür (sahibi onu belirli kişilerle paylaşmadıkça; paylaşılan kişi yalnız o sayfayı görür); çalışma alanı sahibi dahil hiç kimse onu ağaçta, değişiklik günlüğünde, aramada, sekmede ya da bir hata mesajında göremez (görünmeyen sayfa her uçta `404` alır, `403` değil).
- Teamspace erişimi: `open` (her üye görür ve katılır), `closed` (listede görünür, davetle katılınır), `private` (üye olmayana görünmez). Teamspace'ler silinmez, arşivlenir.
- Silme: çöp kutusu 30 gün.
- Arayüz metinleri Türkçe ve İngilizce, dil başına tek dosyada (`web/src/i18n/tr.ts` şekli belirler, `en.ts` aynı şekli taşır); sunucu hataları kararlı `code` ile döner ve istemcide çevrilir.
- Görünüm Notion'a benzer; değerler `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` "Görsel tasarım değerleri" bölümünden alınır ve `web/src/theme.css` içinde CSS değişkeni olarak tek yerde durur. Notion'un logosu, adı, ikon dosyaları ve kodu kullanılmaz; ikonlar Lucide, yazı tipleri açık lisanslı.
- Lisans: GPL-3.0-or-later (BlockNote'un GPL'li `xl-*` paketlerini, örneğin çoklu sütunu, kullanabilmek için).
- Bağımlılık sürümleri tam (exact) yazılır ve kurulum anında en az 14 günlük sürüm seçilir.
- Worker adı `ernation`, D1 adı `ernation`, adres `https://ernation.chairman-atlas.workers.dev`.

## Review Focus

1. **Özel sayfanın sızması** — bir üyenin özel sayfası (ya da üye olunmayan private teamspace'teki sayfa) başka birinin ağacında, `/api/changes` yanıtında, sayfa adresini tahmin ederek açmada ya da taşıma/geri yükleme hatasında görünmez; sahibin rolü `owner` olsa bile. → Task 9 ve Task 10 testleri.
2. **Bir sayfayı kendi alt sayfasının altına taşıma** — döngü oluşmaz, 409 döner. → Task 10 testi.
3. **Kullanılmış ya da süresi geçmiş davet bağlantısı** — ikinci kullanım ve 7 günden eski davet reddedilir, anlaşılır mesaj gösterilir. → Task 6 testi.
4. **Alt sayfaları olan bir sayfayı silip geri yükleme** — alt ağaç birlikte çöpe gider ve birlikte geri gelir; tablo satırları ve kendine özel izinli alt sayfalar da dahil, izinleri değişmeden. → Task 10 testi.
5. **Türkçe karakter ve emoji içeren başlıklar** (`İş Ağacı 🧪`) — kaydedilir, sıralanır, aranır ve sekmede kesilmeden görünür. → Task 5 ve Task 10 testleri.

---

### Task 1: Repo iskeleti, testler ve CI

**Files:**
- Create: `package.json` (workspaces: `shared`, `worker`, `web`), `tsconfig.base.json`, `.nvmrc` (`22`)
- Create: `worker/package.json`, `worker/wrangler.jsonc`, `worker/src/index.ts`, `worker/vitest.config.ts`, `worker/test/health.test.ts`
- Create: `shared/package.json`, `shared/src/index.ts`
- Create: `web/package.json`, `web/vite.config.ts`, `web/index.html`, `web/src/main.tsx`
- Create: `.github/workflows/ci.yml`, `.gitleaks.toml`, `LICENSE` (GPL-3.0 tam metni; `package.json` alanları `"license": "GPL-3.0-or-later"`)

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
- [ ] **Step 3: Implement** Hono app in `worker/src/index.ts` with `/api/health`; `wrangler.jsonc`: name `ernation`, `main: src/index.ts`, `compatibility_date` = a date ≥14 days before install, `compatibility_flags: ["nodejs_compat"]`, `assets: { directory: "../web/dist", binding: "ASSETS", run_worker_first: ["/api/*", "/auth/*", "/mcp"] }`, `build.command: "npm run build -w web"`, D1 binding `DB` (database_id filled in Task 14; local tests use the pool's D1).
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
- Produces: tables exactly as spec §4: `users` (role `owner|membership_admin|member|guest`, plus `prefs` JSON), `invites`, `sessions`, `api_tokens`, `teamspaces(id, name, icon, description, access: open|closed|private, is_default, created_by, created_at, archived_at)`, `teamspace_members(teamspace_id, user_id, role: owner|member, position)`, `pages` (spec §4 columns plus `space_kind: teamspace|private`, `space_id` = teamspace id or owner user id, `acl_id`, `perm_custom INTEGER`, `locked INTEGER`), `acl_grants(acl_id, principal, level, PRIMARY KEY(acl_id, principal))`, `favorites(user_id, page_id, position)`, `databases`, `comments`, `notifications`, `changes` (plus `acl_id` column), `history`, `files`, `pages_fts` (FTS5, `tokenize = 'unicode61 remove_diacritics 2'`), `meta(key PRIMARY KEY, value)`. Indexes: `pages(parent_id, position)`, `pages(acl_id)`, `pages(trashed_at)`, `changes(seq)`, `changes(acl_id, seq)`, `acl_grants(principal)`, `teamspace_members(user_id)`, `sessions(user_id)`, `notifications(user_id, read_at)`.

- [ ] **Step 1: Failing test** — applies migrations via the pool's `applyD1Migrations`, then asserts each table exists (`SELECT name FROM sqlite_master`) and that `pages_fts` finds `'iş ağacı'` for a page titled `İş Ağacı 🧪` (Review Focus 5).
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
  - `POST /auth/invite` (owner or membership_admin) `{email, role}` → `{url}` (`/join#<token>`); a membership_admin cannot invite an `owner`. A `guest` invite may carry `page_id` + `level`: joining grants `u:<guest>` that level on that page (Task 9 `share`).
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
  - `members and guests cannot invite` → 403; `a membership_admin cannot invite an owner` → 403.
  - `repeated wrong logins slow down`: the 6th wrong key for one email within 15 minutes gets 429 with `Retry-After` ≥ 30, doubling on each further miss up to 900; a right key after the wait signs in (spec §7 "giriş denemelerinde artan bekleme").
  - `session slides: a request after 29 days extends expiry to now + 30 days`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** — tokens are 32 random bytes base64url; store only SHA-256 hex. Server stores `pw_hash = sha256(key)`; compare with `crypto.subtle.timingSafeEqual`. Bootstrap: if `users` is empty, `POST /auth/invite` is allowed once without a session when the request carries header `X-Bootstrap: <BOOTSTRAP_SECRET>` (Worker secret) and creates the `owner` invite.
- [ ] **Step 4: Run** → PASS; check `wrangler tail` locally is not needed — CPU is measured in Task 14.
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

### Task 9: İzin motoru, teamspace'ler ve paylaşım API'si

**Files:**
- Create: `shared/src/permissions.ts`, `shared/test/permissions.test.ts`
- Create: `worker/src/acl/acl.ts`, `worker/src/acl/teamspaces.ts`, `worker/src/acl/share.ts`, `worker/src/acl/routes.ts`
- Create: `worker/test/acl.test.ts`, `worker/test/teamspaces.test.ts`, `worker/test/share.test.ts`
- Modify: `worker/src/auth/routes.ts`, `worker/src/auth/google.ts` (a newly created non-guest user joins every `is_default` teamspace: `addToDefaultTeamspaces(db, userId): D1PreparedStatement[]`, run in the same batch as the user insert)

**Interfaces:**
- Consumes: `requireUser` (Task 6/8), schema tables `teamspaces`, `teamspace_members`, `acl_grants`, `pages.acl_id/perm_custom/space_kind/space_id` (Task 5).
- Produces (shared):
  - `type Level = 'none'|'view'|'comment'|'edit_content'|'edit'|'full'`; `LEVELS` in that order; `atLeast(have: Level, need: Level): boolean`.
  - `effectiveLevel(grants: {principal: string; level: Level}[], principals: string[]): Level` — the highest level among grants whose principal is in `principals`; `'none'` when none match.
- Key formats (exact strings):
  - Principals: `u:<userId>`; `w` = every non-guest user; `tm:<teamspaceId>` = that teamspace's members; `to:<teamspaceId>` = its owners.
  - ACL ids: `t:<teamspaceId>` (pages inheriting from a teamspace), `p:<userId>` (pages inheriting from that user's private section), `c:<pageId>` (a page with its own permissions and its inheriting descendants).
- Produces (worker):
  - `principalsOf(db, user): Promise<string[]>` — `u:<id>`, plus for non-guests `w` and `tm:`/`to:` of every teamspace they belong to.
  - `levelOn(db, user, pageId): Promise<Level>` and `visibleAclIds(db, user): Promise<string[]>` (one batched D1 call each); `p:<userId>` grants are implicit: only `u:<userId>` → `full`, no other principal can be added to it.
  - `requireLevel(c, pageId, need: Level)` → the page, or `404 {"error":"Sayfa bulunamadı."}` when the level is `none`, or `403 {"error":"Bu işlem için izniniz yok."}` when it is visible but lower than `need`.
  - Teamspaces: `GET /api/teamspaces` (open/closed ones for non-guests, private ones only for their members), `POST /api/teamspaces {name, icon?, access}` (owner/membership_admin/member), `PATCH /api/teamspaces/:id {name?, icon?, description?, access?, levels?: {owners, members, everyone}}` (teamspace owner or workspace owner), `POST /api/teamspaces/:id/join` (open only), `POST /api/teamspaces/:id/members {user_id, role}`, `DELETE /api/teamspaces/:id/members/:userId`, `POST /api/teamspaces/:id/archive` and `/restore`. Creating a teamspace writes grants on `t:<id>`: `to:<id>` → `full`, `tm:<id>` → `full`, `w` → `view` (open) / `none` (closed, private). The first teamspace is `is_default` and every new non-guest user joins it.
  - Share: `GET /api/pages/:id/share` → `{custom, inherited_from, grants:[{principal, level, name}]}` (`full` needed to see others' grants); `PUT /api/pages/:id/share {principal, level}` and `DELETE /api/pages/:id/share/:principal` (`full` needed). The first change on an inheriting page copies its current grants to `c:<pageId>`, sets `perm_custom=1` and moves the page and its inheriting descendants to `acl_id='c:<pageId>'` in the same batch. `POST /api/pages/:id/share/reset` returns it to inheriting from its parent.
  - Guests: `PUT …/share` with an email that has no user creates a `guest` invite tied to that page and level (Task 6); a guest's principals are only `u:<id>`.

- [ ] **Step 1: Failing unit tests** (`permissions.test.ts`): `effectiveLevel` returns the widest matching level (`[{w,view},{u:1,edit}]` for `['u:1','w']` → `edit`); returns `none` when nothing matches; `atLeast('edit','comment')` is true, `atLeast('view','comment')` false.
- [ ] **Step 2: Failing worker tests:**
  - `acl.test.ts`: `a private page is full for its owner and not found for everyone else, including the workspace owner` (Review Focus 1); `a guest with view on one page gets 404 on its sibling`; `a closed teamspace page is not found for a non-member`; `an open teamspace page is view for every member and not found for a guest`.
  - `teamspaces.test.ts`: `a private teamspace is missing from the list for non-members`; `join works for open and is refused (403) for closed`; `archiving hides its pages from members but keeps them`; `a new member is added to the default teamspace`.
  - `share.test.ts`: `sharing a page with a person copies inherited grants and adds theirs`; `descendants follow a customized parent`; `a child with its own grants keeps them when the parent changes`; `reset brings back inheritance`; `can edit cannot share` (403); `sharing with an unknown email creates a guest invite whose join grants that page`.
- [ ] **Step 3: Run** → FAIL. **Step 4: Implement.** **Step 5: Run** → PASS.
- [ ] **Step 6: Commit** `feat(acl): Notion permission levels, teamspaces, private sections and sharing`

### Task 10: Sayfa ağacı API'si ve değişiklik günlüğü

**Files:**
- Create: `shared/src/position.ts` (kesirli sıra anahtarları)
- Create: `worker/src/pages/routes.ts`, `worker/src/pages/tree.ts`, `worker/src/changes.ts`
- Create: `shared/test/position.test.ts`, `worker/test/pages.test.ts`, `worker/test/changes.test.ts`

**Interfaces:**
- Consumes: Task 9 `levelOn`, `visibleAclIds`, `requireLevel`.
- Produces (shared): `between(a: string|null, b: string|null): string` (lexicographic keys, base-62).
- Produces (worker):
  - `GET /api/tree` → `{teamspaces:[{id,name,icon,access,role}], pages:[{id,parent_id,parent_kind,kind,title,icon,position,space_kind,space_id,level}], favorites:[pageId], shared:[pageId]}` with only pages whose `acl_id` is in `visibleAclIds`, non-trashed (JSON text concatenated, no re-encode). `shared` = visible pages whose parent is not visible (Notion's "Paylaşılanlar" section).
  - `POST /api/pages {parent: {kind:'teamspace'|'private'|'page', id}, title?, icon?, after?: id}` → page (`edit` on the parent page, teamspace membership, or own private section); `PATCH /api/pages/:id {title?, icon?, cover?, locked?}` (`edit`); `POST /api/pages/:id/move {parent, after?}` (`full` on the page and `edit` on the target; an inheriting page takes the target's `acl_id`, a customized one keeps `c:<id>`; moving into the private section removes others' access on that page only, as in Notion); `DELETE /api/pages/:id` (trash subtree, `full`); `POST /api/pages/:id/restore`; `GET /api/trash` (only pages the user had `full` on); `PUT /api/favorites/:pageId {after?}`, `DELETE /api/favorites/:pageId`.
  - Every write appends `changes(seq, page_id, kind, actor_id, at, acl_id)` with `seq` taken inside the same batch: `(SELECT CAST(value AS INTEGER) FROM meta WHERE key='seq') + n` and `meta.seq` bumped in the batch (pattern proven in Atlas `server/sync.js`). A move between ACLs writes one change under the old `acl_id` (kind `gone`) and one under the new.
  - `GET /api/changes?since=N` → `{epoch, seq, more, changes:[{seq,page_id,kind}]}` (1000 per page), only rows whose `acl_id` is visible to the caller; `seq` is the latest overall so clients still advance.

- [ ] **Step 1: Failing tests:**
  - `between` keeps order for 1.000 random inserts and never returns equal keys.
  - `create, rename, list` round-trips a title `İş Ağacı 🧪` unchanged (Review Focus 5).
  - `moving a page under its own descendant is refused` → 409 `{"error":"Bir sayfa kendi alt sayfasının altına taşınamaz."}` (Review Focus 2).
  - `trashing a page trashes its subtree and restore brings all back`, including `kind='row'` children and a customized child with its grants unchanged (Review Focus 4).
  - `two creates with the same after-id both appear, in distinct positions`.
  - `the tree, changes and trash of another member never include my private pages or their titles` (Review Focus 1).
  - `a page shared with me under someone's private page appears in my shared list`.
  - `changes are numbered without gaps and a client that saw N gets only later ones`.
  - `trash older than 30 days is purged by the cron handler`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (cycle check with a recursive CTE on `parent_id`). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(pages): permission-aware page tree, favorites, trash, ordered change log`

### Task 11: Web kabuğu — giriş, Notion görünümlü kenar çubuğu, sekmeler

**Files:**
- Create: `web/src/api.ts`, `web/src/i18n/tr.ts`, `web/src/theme.css` (parity dosyasının "Görsel tasarım değerleri": yazı ölçeği, 10 renkli metin/arka plan paleti açık+koyu, kenar çubuğu ve sayfa genişlikleri; hepsi CSS değişkeni)
- Create: `web/src/auth/LoginPage.tsx`, `web/src/auth/JoinPage.tsx`
- Create: `web/src/shell/Sidebar.tsx`, `web/src/shell/SidebarSection.tsx`, `web/src/shell/PageTree.tsx`, `web/src/shell/Tabs.tsx`, `web/src/shell/tabs-store.ts`, `web/src/shell/Topbar.tsx` (breadcrumb, Paylaş, ⋯ menüsü), `web/src/page/PageView.tsx` (kapak, simge, başlık düzenleme; gövde Plan 4'te)
- Create: `web/test/tabs-store.test.ts`, `e2e/shell.spec.ts`, `playwright.config.ts`

**Interfaces:**
- Consumes: Task 6–10 endpoints; `deriveClientKey` from `shared`.
- Produces: `useTabs()` store: `open(pageId, {newTab?:boolean})`, `close(tabId)`, `reopenClosed()`, `activate(tabId)`, `tabs: {id,pageId,title}[]`, persisted in `localStorage` key `ern.tabs` (try/catch; works without storage). URL `/p/<pageId>`. Kenar çubuğu Notion sırasıyla: çalışma alanı adı menüsü, Ara, Ana sayfa, Gelen Kutusu (Plan 5'e kadar boş), sonra bölümler **Favoriler**, **Teamspace'ler** (her biri açılır, altında sayfaları), **Paylaşılanlar**, **Özel**; en altta Ayarlar, Şablonlar (Plan 3'e kadar gizli), Çöp kutusu. Her bölüm daraltılır; sayfalar sürüklenerek sıralanır ve bölümler arasında taşınır; satırda "+" ve "⋯" (Favorilere ekle, Kopyala bağlantı, Yeniden adlandır, Taşı, Sil). Kenar çubuğu genişliği sürüklenerek değişir ve daraltılır (⌘\\).

- [ ] **Step 1: Failing unit tests** (`tabs-store.test.ts`): opening an already open page activates it; ⌘-click opens a second tab; closing the active tab activates its right neighbour, else the left; ⌘⇧T reopens the last closed tab; state survives reload; corrupt storage falls back to one empty tab.
- [ ] **Step 2: Failing e2e** (`e2e/shell.spec.ts`, against `wrangler dev` with a bootstrapped owner):
  - owner signs in with a password; creates page `İş Ağacı 🧪` in the default teamspace, a child page, drags the child to the teamspace root; renames; trashes and restores the parent;
  - owner creates a page under **Özel**; a second browser context (member) does not see it, and opening its `/p/<id>` shows "Sayfa bulunamadı" (Review Focus 1); the member sees the teamspace page within 3 s of coming back to their window (R23: `/api/changes` is polled every 10 s while focused, 60 s while visible without focus, never while hidden, and at once on focus/visibility and after own writes);
  - dragging a page from **Özel** into the teamspace makes it appear for the member;
  - favorites: star a page, it appears under **Favoriler** and survives reload;
  - opens two pages in tabs with ⌘T and middle-click; reload keeps both tabs;
  - no console errors; light/dark/system theme switch; at 1280×800 and 1920×1080 the sidebar and page header match the parity values (sidebar width, page width, title size) within 2 px, measured with `getBoundingClientRect`.
- [ ] **Step 3: Run** → FAIL. **Step 4: Implement** (React 19, no router library: `history.pushState` + `popstate`; icons from `lucide-react`). **Step 5: Run** → PASS.
- [ ] **Step 6: Commit** `feat(web): sign-in, Notion-style sidebar sections, persistent tabs`

### Task 12: Paylaş menüsü ve teamspace ayarları ekranı

**Files:**
- Create: `web/src/share/ShareMenu.tsx`, `web/src/share/LevelPicker.tsx`, `web/src/teamspaces/TeamspaceSettings.tsx`, `web/src/teamspaces/TeamspaceBrowser.tsx`
- Test: `e2e/share.spec.ts`

**Interfaces:**
- Consumes: Task 9 share and teamspace endpoints; `GET /api/users` (Task 13 adds it — this task adds a minimal read-only version in `worker/src/users/routes.ts` that Task 13 extends).
- Produces: Notion'daki gibi sağ üstte **Paylaş** düğmesi: kişi veya e-posta arama kutusu, seviye seçici (Tam erişim, Düzenleyebilir, İçerik düzenleyebilir — yalnız veritabanlarında görünür —, Yorum yapabilir, Görüntüleyebilir, Erişim yok), mevcut kişiler/teamspace/"Çalışma alanındaki herkes" satırları, "Üst sayfadan devralınıyor" notu ve "Devralmaya dön" bağlantısı, "Bağlantıyı kopyala". Teamspace ekranı: Genel (ad, simge, açıklama, erişim türü, arşivle), Üyeler (ekle/çıkar, sahip yap), İzinler (sahipler/üyeler/herkes seviyeleri). Kenar çubuğunda "Teamspace'lere göz at" (açık ve kapalı olanlar, Katıl düğmesi).

- [ ] **Step 1: Failing e2e** (`e2e/share.spec.ts`):
  - owner shares a private page with a member at "Yorum yapabilir"; the member sees it under **Paylaşılanlar**, can open it, and the title field is read-only;
  - owner changes it to "Erişim yok"; the member's next tree refresh removes it and its URL shows "Sayfa bulunamadı";
  - sharing with an unknown email shows a copyable guest invite link; a new context joins with it and sees only that page;
  - a member creates a closed teamspace; another member sees it in the browser but "Katıl" is absent; the owner adds them and it appears in their sidebar.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): share menu with Notion permission levels, teamspace settings`

### Task 13: Üyeler, misafirler, davetler ve erişim anahtarları ekranları

**Files:**
- Create/Modify: `worker/src/users/routes.ts`, `web/src/settings/Members.tsx`, `web/src/settings/Tokens.tsx`, `web/src/settings/Settings.tsx` (Notion'daki gibi sol listeli ayarlar penceresi: Hesabım, Tercihler, Bağlantılar → Erişim anahtarları, Kişiler, Teamspace'ler)
- Test: `worker/test/users.test.ts`, extend `e2e/shell.spec.ts`

**Interfaces:**
- Produces: `GET /api/users` (non-guests see every user; guests see only users on pages shared with them), `PATCH /api/users/:id {role|disabled}` (owner; membership_admin may only change member↔guest and disable non-owners; the last owner cannot be demoted or disabled → 409). Kişiler ekranında sekmeler: Üyeler, Misafirler (hangi sayfalara erişimi olduğu ile), Bekleyen davetler (iptal edilebilir). Hesabım: ad, fotoğraf (Plan 4'teki Files DO'ya kadar yalnız emoji/baş harf), şifre değiştirme, "Tüm cihazlardan çıkış" (`POST /auth/logout-all`). Tercihler: tema, hafta başlangıcı, saat dilimi (`users.prefs` JSON).
- [ ] **Step 1: Failing tests:** owner changes a member to guest and the guest loses teamspace and `w` access on the next request; disabling a user ends their sessions and tokens; last owner protection; a membership_admin cannot make someone owner (403).
- [ ] **Step 2–4:** Run → FAIL, implement, run → PASS. E2E: owner creates an invite, copies the link, a new context joins; Tokens page creates a token, shows it once, revokes it.
- [ ] **Step 5: Commit** `feat(settings): people, guests, invites and access tokens screens`

### Görev sırası notu

Task 15–18, son gözden geçirmeden sonra kullanıcı isteğiyle eklendi ve Task 14'ten **önce** yapılır: 15 → 16 → 17 → 18 → 14.

### Task 15: Türkçe ve İngilizce arayüz

**Files:**
- Create: `web/src/i18n/en.ts`, `web/src/i18n/index.ts` (`useT()`, dil seçimi, `<html lang>`), `web/test/i18n.test.ts`
- Modify: `web/src/i18n/tr.ts` (tip kaynağı), arayüz bileşenleri (metinler `useT()` ile), `web/src/settings/Preferences.tsx` (Dil seçimi), `worker/src/users/routes.ts` (prefs `lang: 'tr'|'en'`), sunucu hata yanıtları (`{"error", "code"}`)

**Interfaces:**
- Produces: `type Messages = typeof tr` (en.ts aynı şekli zorunlu taşır); `useT(): Messages`; dil önceliği: `users.prefs.lang` → tarayıcı dili (`tr*` → tr, diğerleri → en) → tr; seçim anında uygulanır, yeniden yükleme gerekmez; ilk boyama için yerel kopya (tema gibi).
- Sunucu: her hata yanıtı mevcut Türkçe `error` metnine ek olarak kararlı bir `code` taşır (ör. `page_not_found`, `forbidden`, `invite_used`); istemci `code`'u seçili dile çevirir; bilinmeyen kod için sunucunun metni gösterilir.

- [ ] **Step 1: Failing tests:** `en.ts` ve `tr.ts` aynı anahtarlara sahip, boş değer yok (tip + çalışma zamanı); her sunucu hata kodu iki dilde karşılığa sahip; prefs `lang` doğrulanır (yalnız tr/en, 400); e2e: Tercihler'den English seçilince kenar çubuğu, ayarlar, paylaş menüsü, giriş hataları İngilizce; yeniden yüklemede kalır; İngilizce arayüzde hiçbir Türkçe sunucu metni görünmez (404 sayfası, 403 tostu, davet hataları).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(i18n): English and Turkish UI with server error codes`

### Task 16: Okunur temalar (açık, koyu, sistem)

**Files:**
- Create: `web/test/contrast.test.ts`
- Modify: `web/src/theme.css`, `docs/superpowers/specs/2026-11-29-ernation-notion-parity.md` §3 (değişen değerler ve nedeni)

**Interfaces:**
- Kural: okunurluk Notion'la birebir aynılıktan önce gelir. Her temada her metin rengi kullanıldığı her zemin üzerinde WCAG 2.1 AA: normal metin ≥ 4.5:1, 18 px+ ya da 14 px+ kalın metin ≥ 3:1, ikon ve odak halkası gibi arayüz parçaları ≥ 3:1. Devre dışı öğeler ve yer tutucular istisnadır ama yer tutucu ≥ 3:1 tutulur. Etiket/renk paleti (10 renk metin ve arka plan) da kendi zemininde ölçülür.

- [ ] **Step 1: Failing test** `contrast.test.ts`: `theme.css`'ten açık ve koyu token'ları okur, kullanılan (metin, zemin) çiftlerinin listesine (testte açıkça yazılı: gövde, ikincil, üçüncül/bölüm başlığı, kenar çubuğu satırı, sekme, düğme, bağlantı, hata, 10 renkli etiket ve vurgu) kontrast hesaplar; eşik altındakileri adıyla listeler.
- [ ] **Step 2: Run** → FAIL (beklenen: Notion'un üçüncül metni ~2.6:1 ile kalmaz).
- [ ] **Step 3: Implement** — eşiği geçen en yakın tonu seç (renk ailesini koru), parity §3'te eski ve yeni değeri "okunurluk için" notuyla yaz; e2e px ölçümleri değişmez.
- [ ] **Step 4: Run** → PASS; açık, koyu ve sistem kipinde ekran görüntüsü.
- [ ] **Step 5: Commit** `fix(theme): WCAG AA contrast in light and dark themes`

### Task 17: AI bağlayıcısı (MCP) ve rehberi

**Files:**
- Create: `worker/src/mcp/server.ts` (araçlar), `worker/src/mcp/instructions.md` (bağlayıcıyla gelen rehber), `worker/src/oauth/*` (yetkilendirme sayfası ve sağlayıcı bağlantısı), `worker/test/mcp.test.ts`, `worker/test/oauth.test.ts`
- Create: `.claude-plugin/marketplace.json`, `integrations/claude-plugin/.claude-plugin/plugin.json`, `integrations/claude-plugin/.mcp.json`, `integrations/claude-plugin/skills/ernation/SKILL.md`
- Create: `AGENTS.md` (repoda AI ile geliştirme kuralları), `CLAUDE.md` (AGENTS.md'ye yönlendirir), `docs/AI-KULLANIM.md` (Türkçe: Claude uygulaması, Claude Code, Codex, Cursor bağlama adımları)

**Interfaces:**
- `/mcp` (Streamable HTTP) iki yoldan kimlik doğrular: (a) OAuth 2.1 + dinamik istemci kaydı (`@cloudflare/workers-oauth-provider`; Claude uygulamasında "Özel bağlayıcı" olarak eklenir; onay sayfası ErNation oturumunu kullanır, kullanıcı "İzin ver" der); (b) `Authorization: Bearer ern_…` erişim anahtarı (Claude Code, Codex, Cursor). Kütüphane ikisini tek adreste taşıyamıyorsa (b) aynı araçlarla `/mcp/key` adresinde sunulur ve bu not spec §8'e yazılır.
- Her araç çağrısı bağlayan kişinin izinleriyle çalışır (`requireLevel`/`myAclsSql` yeniden kullanılır; görünmeyen = bulunamadı); değişiklik günlüğünde yapan kişi ve bağlantı etiketi ("Claude — OAuth" ya da anahtar etiketi) görünür. OAuth ile bağlanan istemci erişim anahtarı üretemez/iptal edemez ve davet, rol, şifre uçlarına erişemez (R11/R12 ile aynı).
- Araçlar (şimdi var olan yetenekler; Notion MCP adlarına yakın): `search` (başlıkta Türkçe katlamalı arama), `fetch` (sayfa: başlık, simge, üst zincir, alt sayfalar, seviye; içerik Plan 4'te), `create-pages`, `update-page` (başlık, simge, kilit), `move-pages`, `trash-page`, `restore-page`, `list-teamspaces`, `get-teamspace`, `get-share`, `share-page`, `unshare-page`, `list-users`, `get-self`. Her araç girdi şeması, Türkçe/İngilizce açıklama ve hata durumları taşır; `/api/tree` sıralanmamış döndüğü için araçlar konuma göre sıralar.
- `instructions.md`: bağlayıcının AI'a verdiği rehber (İngilizce yazılır, kullanıcıya kendi dilinde yanıt verilmesini söyler): ErNation'ın modeli (teamspace/özel/paylaşılan, izin seviyeleri), "oluştur/ekle/değiştir/taşı/paylaş" isteklerinin hangi araçlarla yapılacağı, emin olunamayan silme ve paylaşımda kullanıcıya sorulması, özel sayfalara saygı. Her yeni plan araç ekledikçe bu dosya güncellenir.
- Kota: OAuth deposu ücretsiz KV ya da D1 (karar ve günlük yazma tahmini spec §12'ye).

- [ ] **Step 1: Failing tests:** MCP `tools/list` beklenen araçları ve şemaları döner; her araç izin kurallarına uyar (başkasının özel sayfası `search`/`fetch`'te görünmez, `view` seviyesindeki kullanıcı `update-page` yapamaz); erişim anahtarıyla ve OAuth jetonuyla çağrı aynı kullanıcı olarak çalışır; iptal edilen anahtar/iptal edilen OAuth izni anında reddedilir; OAuth akışı: kayıt → yetkilendirme (oturumsuz ise giriş sayfasına) → izin → jeton → `/mcp` çağrısı; OAuth istemcisi `/api/tokens` POST'ta 403.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5:** Claude eklentisi: `claude plugin validate` (varsa) ve yerel `wrangler dev` adresine karşı Claude Code ile elle bir duman denemesi (sayfa oluştur, yeniden adlandır, paylaş, ara); sonuç raporda.
- [ ] **Step 6: Commit** `feat(mcp): ErNation connector with OAuth and access tokens, built-in AI guide, Claude plugin`

### Task 18: Uygulama çapı arayüz taraması

**Files:**
- Create: `e2e/sweep/sweep.spec.ts`, `e2e/sweep/screens.ts` (ekran listesi ve oraya nasıl gidileceği), `e2e/sweep/checks.ts`
- Modify: `package.json` (`npm run sweep`), CI (süre izin verirse her push'ta, vermezse gecelik)

**Interfaces:**
- Ekranlar: giriş (hatalı dahil), katılma, kabuk + sayfa, 404, çöp paneli, sayfa ⋯ menüsü, simge seçici, paylaş menüsü (teamspace sayfası, özel sayfa, salt-okunur kişi), teamspace ayarları (3 sekme), teamspace tarayıcısı, ayarlar penceresinin bütün bölümleri, onay pencereleri. Yeni planlar kendi ekranlarını `screens.ts`'e ekler.
- Her ekran × açık/koyu × tr/en × 1280×800, 1440×900, 1920×1080 için: konsol hatası yok; beklenmeyen ≥400 yanıt yok; metin kesilmesi/taşması yok (ellipsis amaçlı olanlar işaretli); üst üste binen etkileşimli öğe yok; her görünür düğme `elementFromPoint` ile tıklanabilir; `@axe-core/playwright` (MPL-2.0) renk kontrastı ve temel erişilebilirlik kuralları ihlalsiz; her ekran için tam sayfa görüntüsü ve hepsinin tek bir özet sayfası (artefakt).

- [ ] **Step 1: Write the sweep** (önce bilinen bir kusurla kırmızı olduğunu göster: ör. bir metni geçici olarak taşır).
- [ ] **Step 2: Run** → bulunan kusurları düzelt (her biri ayrı küçük commit).
- [ ] **Step 3: Run** → PASS; özet sayfası raporda.
- [ ] **Step 4: Commit** `test(e2e): app-wide UI sweep across themes, languages and sizes`

### Task 14: Canlı yayın ve otomatik dağıtım

**Files:**
- Modify: `worker/wrangler.jsonc` (real `database_id` and real `OAUTH_KV` namespace `id`; neither is a secret), `README.md` (kurulum bağlantısı), `docs/KURULUM.md` (ölçülen CPU tablosu, MCP satırları dahil)
- Already written in the final-review fix round (R24): `docs/KURULUM.md` (Türkçe kurulum rehberi: Cloudflare, Google OAuth istemcisi ve izin ekranı, gizli değerler, ilk sahip daveti, Workers Builds, dal koruması, canlı duman testi), `scripts/smoke-prod.mjs` (canlı duman testi; second final review: MCP + OAuth discovery checks added)

**Interfaces:** Produces: canlı `https://ernation.chairman-atlas.workers.dev`, `main` push'unda göçleri uygulayıp otomatik dağıtım, CI'sı geçmeden `main`'e girilemeyen dal.

- [ ] **Step 1:** `npx wrangler d1 create ernation`; put the id in `worker/wrangler.jsonc` (the id is not a secret); `npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc`. Then the MCP connector's OAuth store (`docs/KURULUM.md` §1b): `npx wrangler kv namespace create OAUTH_KV --config worker/wrangler.jsonc` and put its `id` in `kv_namespaces[0].id` of `worker/wrangler.jsonc` (not a secret; the all-zero placeholder must not reach production). Check both with `npx wrangler d1 list` and `npx wrangler kv namespace list`.
- [ ] **Step 2 (kullanıcı):** Google Cloud Console: OAuth izin ekranı (External, kapsamlar yalnız `openid`, `email`, `profile` — doğrulama gerektirmez) **yayınlanır** ("In production"); yayınlanmazsa her ekip üyesi "Test users" listesine eklenir, yoksa Google girişi reddeder. OAuth istemcisi (Web), yönlendirme adresi `https://ernation.chairman-atlas.workers.dev/auth/google/callback`. Kullanıcı `npx wrangler secret put GOOGLE_CLIENT_ID --config worker/wrangler.jsonc`, `GOOGLE_CLIENT_SECRET`, `BOOTSTRAP_SECRET` komutlarını kendi terminalinde çalıştırır (değerler sohbete ve repoya yazılmaz).
- [ ] **Step 3:** `npx wrangler deploy --config worker/wrangler.jsonc`; the user bootstraps the owner invite with `curl -X POST …/auth/invite -H "content-type: application/json" -H "X-Bootstrap: $BOOTSTRAP_SECRET" -d '{"email":"…"}'` in their own terminal; owner joins; afterwards `npx wrangler secret delete BOOTSTRAP_SECRET --config worker/wrangler.jsonc` (it no longer works once a user exists).
- [ ] **Step 4 (kullanıcı, panelde):** Cloudflare › Workers & Pages › ernation › Settings › Build: connect `ErtugrulGaziAKCAN/ernation`, production branch `main`, root directory `/`, build command empty (wrangler's `build.command` builds `web/`), **deploy command** `npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc && npx wrangler deploy --config worker/wrangler.jsonc`, non-production branch builds off. The Builds API token needs **Account › D1 › Edit** besides Workers Scripts (edit the token Cloudflare created for Builds, or make a custom token and select it there); without it the migration step fails and nothing deploys. Push a README change and confirm a new deployment appears (`npx wrangler deployments list --config worker/wrangler.jsonc`) and the new migration list is empty (`npx wrangler d1 migrations list ernation --remote --config worker/wrangler.jsonc`).
- [ ] **Step 5 (kullanıcı):** branch protection on `main` requiring the CI checks `test`, `e2e`, `sweep` (the reduced UI sweep; the nightly full matrix is not a merge gate), `secrets` (GitHub › Settings › Branches › Add rule, "Require status checks to pass", "Require branches to be up to date"; or `gh api -X PUT repos/ErtugrulGaziAKCAN/ernation/branches/main/protection --input -` with the JSON in `docs/KURULUM.md`). Merging `plan-01-foundation` into `main` happens through a pull request after this (R4).
- [ ] **Step 6: Production smoke (not the e2e suite), right after a deploy:** the owner makes a member invite for a throwaway address (Ayarlar › Kişiler › Davet et); the user runs `node scripts/smoke-prod.mjs --invite '<link>'` while `npx wrangler tail ernation --format json --config worker/wrangler.jsonc` runs in a second terminal. The script is read-mostly and reads no local secrets: health, signed-out 401s, JSON 404, the login page with its security headers, the expired-Google-flow redirect, the OAuth discovery documents (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`) and the unauthenticated `/mcp` 401 challenge; then the throwaway member joins, signs out and in with its password, reads the tree and an idle `/api/changes`; then the **MCP smoke**: the member makes an access token through its own session (never printed), runs `initialize`, `tools/list`, `create-pages` in its private section, `search`, `fetch`, `trash-page`, revokes the token and checks `/mcp` answers 401; the owner disables the member in Ayarlar › Kişiler when the script asks, and the script checks its session and login now get 401 (if the wait times out it prints a reminder to disable the member by hand). The script prints wall time per route.
  - **cpuTime gate:** every request `cpuTime ≤ 10` in `wrangler tail` (login included, and every MCP method, including the **first `/mcp` request on a fresh isolate** — the script's `initialize` right after the deploy; Task 17 measured ~10–11 ms locally for it, so a breach here means moving more warm-up to isolate start before merging). Record the max per route, MCP rows included, in `docs/KURULUM.md` §7. Queries that need SQLite ≥3.44 (aggregate `ORDER BY`, `FILTER`) are covered by the tree and changes calls.
  - **OAuth connect (kullanıcı):** one real connection from the Claude app (`docs/AI-KULLANIM.md` §1): add the custom connector, Connect, Allow on the consent page, ask for `get-self` in a chat, see it listed in Ayarlar › Bağlantılar; `/register`, `/authorize`, `/token` and `/mcp` stay under 10 ms `cpuTime` in the tail.
- [ ] **Step 7: Commit** `chore: production deploy, auto-deploy on main, setup guide`
