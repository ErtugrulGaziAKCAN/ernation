# ErNation — tasarım (spec)

Tarih: 2026-11-29 · Güncelleme: 2026-11-29 (Notion eşdeğerliği) · Durum: onay bekliyor · Sahip: Ertuğrul Gazi

## 1. Amaç

ErNation, ekibin Notion yerine kullanacağı **ücretsiz, yalnız ekibe açık, ticari olmayan** bir çalışma alanıdır. Amaç Notion'un **birebir benzeri**dir: hem içerideki sistem (sayfa ağacı, teamspace'ler, özel sayfalar, paylaşım ve izin seviyeleri, blok editörü, alan türleriyle veritabanları, ilişkiler, Formüller 2.0, görünümler, birlikte düzenleme, yorumlar, bahsetmeler, Gelen Kutusu, sekmeler) hem de görünüm Notion'daki gibidir. Notion'un ücretli planlardaki özellikleri de dahildir (bizde ücretsiz). Özelliklerin tam listesi, Notion'daki davranışları ve hangi aşamada/planda yapılacakları: [`2026-11-29-ernation-notion-parity.md`](2026-11-29-ernation-notion-parity.md). Web'de ve Mac/Windows uygulaması olarak çalışır; uygulama repo güncellendikçe kendini günceller.

Neden: Notion'un ücretsiz takım planı mevcut içerik boyutunu (~4.900 tablo satırı + sayfalar) taşımıyor, ekip Pro'ya mecbur kalıyor.

### Başarı ölçütleri

1. Ekip ve AI ajanları Notion'u tamamen bırakır; Notion aboneliği kapatılır.
2. Notion'daki bütün içerik kimlikleri korunarak taşınır; karşılaştırma raporu fark göstermez (satır sayıları, alan değerleri, formül sonuçları).
3. Chairman Atlas veriyi ErNation'dan okur; `/chairman-memory` aynı akışla ErNation MCP'si üzerinden çalışır.
4. Aylık maliyet 0; hiçbir hizmete kart girilmez.
5. 10 kişi + 3–4 AI ajanı tam gün çalışırken Cloudflare ücretsiz plan kotalarının en fazla ~%30'u kullanılır.

### Kapsam dışı

AI özellikleri (sohbet, AI blokları, AI alanları, ajanlar); Gmail/Slack gibi üçüncü taraf hizmetlere bağlanan buton ve otomasyon eylemleri; mobil uygulamalar; SSO/SAML/SCIM; faturalama ve planlar; e-posta bildirimleri (domain gerektirir); kod imzalama (ücretli); birden çok çalışma alanı. Herkese açık sayfa yayınlama Aşama 2'dedir.

## 2. Kararlar ve gerekçeleri

| Karar | Gerekçe |
|---|---|
| Kendi uygulamamız, Cloudflare Workers ücretsiz planında | Atlas'ta kanıtlanmış altyapı; kotası ölçülü, aşımda para kesmez, 30 gün durdurmaz. Hazır açık kaynak (AFFiNE) sürekli açık sunucu ister (Oracle, kart); Supabase ücretsizde 5 GB/ay çıkış sınırı ve 1 hafta hareketsizlikte duraklatma var. |
| Kendi girişimiz (Google OAuth + davetli e-posta/şifre) | Cloudflare Access ücretsiz olsa da kart istiyor ve Worker düzeyindeki Access WebSocket'leri engelliyor (birlikte düzenleme bozulur). E-posta doğrulaması yok: domain ve e-posta servisi gerekmesin. |
| Dosyalar Durable Object depolamasında | R2 kart istiyor. DO SQLite depolaması ücretsiz planda hesap başına 5 GB, nesne başına 1 GB (Paid'de 10 GB). Bu yüzden dosyalar en çok 8 `Files` nesnesine (parça grubu, "shard") bölünür; her biri en çok 900 MB alır (F1, migration 0016). |
| Veri tek D1 veritabanında | Ücretsiz planda bir D1 veritabanı en çok 500 MB olabilir (hesabın tüm veritabanları toplam 5 GB). En büyük tüketici sürüm geçmişidir; günlük cron veritabanı 500 MB'ın %70'ini (350 MB) geçince sürümleri yaşa göre seyreltir (7 günden yeniler tam, 7–90 gün sayfa başına günde bir, daha eskiler haftada bir) ve sınırı korur (§4); sahip Ayarlar › Çalışma alanı'nda kullanımı ve %70 uyarısını görür. |
| Editör: BlockNote çekirdeği (MPL-2.0) | Notion tarzı blok editörü; Yjs birlikte düzenleme ve yorumlar çekirdekte. GPL-3.0 altında BlockNote `xl-multi-column` kullanılır (ErNation GPL-3.0; Plan 3 R3); ticari lisans gerektiren paket kullanılmaz. |
| Birlikte düzenleme: Yjs + `y-partyserver` (Cloudflare) | DO üzerinde uyku destekli Yjs sunucusu; Cloudflare'in kendi deposunda bakılıyor. |
| AI'lar bağlayıcı (eklenti) olarak bağlanır: `/mcp` (Streamable HTTP, durumsuz `createMcpHandler`), OAuth 2.1 (`@cloudflare/workers-oauth-provider`) + Bearer erişim anahtarı | Claude uygulamasına "Özel bağlayıcı" olarak tek tıkla eklenir (OAuth); Claude Code, Codex ve Cursor erişim anahtarıyla bağlanır. Rehber bağlayıcının içindedir (sunucu talimatları + araç açıklamaları); repoda ayrıca Claude eklentisi ve `AGENTS.md` vardır. Plan 1'de kurulur, her plan kendi araçlarını ekler. |
| Repo herkese açık (`ErtugrulGaziAKCAN/ernation`) | Veri ve anahtar repoda yok. GitHub Actions sınırsız/ücretsiz (macOS dahil), uygulama güncellemesi GitHub oturumu istemez. |
| Lisans GPL-3.0-or-later | Repo zaten herkese açık ve ticari değil; GPL, BlockNote'un `xl-*` paketlerini (çoklu sütun, PDF/DOCX dışa aktarma) ücretsiz kullanmayı mümkün kılar. Ekibin Notion sayfalarında sütunlar kullanılıyor. |
| Görünüm Notion'un benzeri, kendi kodumuzla | Yerleşim, ölçüler, renk paleti ve davranış Notion'daki gibi; değerler özellik listesinin "Görsel tasarım değerleri" bölümünde. Notion'un logosu, adı, ikon dosyaları ve kodu kullanılmaz; ikonlar Lucide (ISC), yazı tipleri açık lisanslı. **Uygulama ikonu (2026-11-30, kullanıcı isteği):** Notion uygulama ikonunun tarzında kendi çizimimiz: beyaz, hafif eğik kutu, kalın siyah dış çizgi ve tırnaklı siyah **E**; Notion'un N'li çizimi kopyalanmaz, şekil ve harf bizim SVG'mizdir. Web (favicon, giriş sayfası, kenar çubuğu), macOS `.icns`, Windows `.ico` aynı kaynaktan üretilir. |
| Masaüstü: Electron ince kabuk, arayüz sunucudan | Arayüz değişiklikleri anında herkese gelir; kabuk nadiren değişir ve kendini günceller. |

## 3. Mimari

```
                 ┌──────────────── Cloudflare (ücretsiz plan) ─────────────────┐
 Tarayıcı ─┐     │ Worker "ernation"                                          │
 Masaüstü  ├─────┤  • sabit dosyalar (web uygulaması)   • /api (REST, JSON)     │
 uygulaması┘     │  • /auth (Google OAuth, şifre, davet, oturum)              │
 AI ajanları ────┤  • /mcp (Streamable HTTP, Bearer erişim anahtarı)           │
 Atlas Worker ───┤  • /api/changes (değişiklik günlüğü)                        │
                 │ D1 "ernation": kullanıcılar, oturumlar, anahtarlar, sayfa    │
                 │   ağacı, veritabanı şemaları, satır değerleri, yorumlar,     │
                 │   bildirimler, değişiklik günlüğü, FTS5 arama, geçmiş        │
                 │ DO "PageRoom" (sayfa başına): Yjs belgesi, imleçler,        │
                 │   yorum dizileri; 30 sn'de bir ve son kişi çıkınca kayıt     │
                 │ DO "Workspace" (tek): yazmaları sıraya koyar (ilişki         │
                 │   eşleme, otomatik kod sayacı, formül/roll-up sonuçları),    │
                 │   açık istemcilere satır değişikliklerini yayınlar           │
                 │ DO "Files" (en çok 8 shard): görseller ve ekler (1 MB parça)│
                 └─────────────────────────────────────────────────────────────┘
```

### Birimler

- `web/` — React uygulaması (Vite). Kenar çubuğu, sekmeler, sayfa, editör, veritabanı görünümleri, ayarlar. Yalnız `/api`, `/auth` ve PageRoom WebSocket'i ile konuşur.
- `worker/` — HTTP yönlendirme, kimlik doğrulama ara katmanı, REST uçları, MCP uçları, cron (yedek, çöp temizliği).
- `worker/do/` — `PageRoom`, `Workspace`, `Files`.
- `shared/` — tarayıcıda, sunucuda ve araçlarda ortak kod: veri türleri, **formül motoru**, roll-up hesapları, blok ↔ markdown dönüştürücü, filtre/sıralama motoru.
- `desktop/` — Electron kabuğu: pencere, menü, sekme kısayolları, sistem bildirimleri, güncelleyici.
- `tools/migrate/` — Notion'dan bir kerelik taşıma ve karşılaştırma raporu (yerelde, Notion anahtarıyla).
- `tests/` — birim, uçtan uca (Playwright, yerel `wrangler dev`), birlikte düzenleme, taşıma provası.

## 4. Veri modeli (D1)

Her şey bir **sayfa**dır (Notion modeli). Veritabanı da bir sayfadır; satırları onun alt sayfalarıdır.

- `users(id, email UNIQUE, name, avatar, role: owner|membership_admin|member|guest, google_sub, pw_salt, pw_hash, prefs JSON, created_at, disabled_at)`
- `invites(token_hash, email, role, page_id?, level?, created_by, expires_at, used_at)` — misafir daveti bir sayfaya ve seviyeye bağlı olabilir
- `teamspaces(id, name, icon, description, access: open|closed|private, is_default, created_by, created_at, archived_at)`, `teamspace_members(teamspace_id, user_id, role: owner|member, position)`
- `acl_grants(acl_id, principal, level)` — izinler (bkz. §7)
- `favorites(user_id, page_id, position)`
- `sessions(token_hash, user_id, created_at, expires_at, last_seen_at, client: web|desktop)`
- `api_tokens(token_hash, user_id, label, created_at, last_used_at, revoked_at)` — AI ajanları ve araçlar için
- `pages(rid INTEGER PK (kararlı rowid; FTS bağı), id UUID UNIQUE, parent_id, parent_kind: teamspace|private|page|database, kind: page|database|row, space_kind: teamspace|private, space_id, acl_id, perm_custom, locked, title, icon, cover, position (kesirli sıra), props JSON (yalnız satırlar), computed JSON (formül/roll-up sonuçları), content_md, content_text, search_title/search_body (Türkçe katlamalı arama kopyaları), created_by, created_at, edited_by, edited_at, trashed_at, seq)`
- **İçerik saklama kararı (Deneme C):** Gerçek kaynak BlockNote JSON'dur (`content_json`); `content_md` yalnız türetilmiş kopyadır (arama/dışa aktarma). BlockNote markdown dışa aktarımı tabloları, bağlantıları, emojiyi ve iç içe listeleri korudu ama çoklu sütunu düzleştirdi; alıntı içi numaralı liste, aç/kapa bloğu ve altı çizili metin de bozuldu. Ayrıntı: `spikes/blocknote-md/README.md`.
- `databases(page_id, schema JSON, views JSON, next_unique_id)`
  - Alan türleri: title, rich_text, number, select, multi_select, status (gruplarıyla), checkbox, date (aralık ve saat), url, email, phone (iç ad `phone`; Notion biçimli çıktılar (Plan 7 REST, Notion adlarını kullanan MCP alanları) `phone_number` der; P4-R8), people, files, relation (iki yönlü, eş alan kimliği), rollup, formula, unique_id (önek + sayaç), created_time, created_by, last_edited_time, last_edited_by, place (Konum: ad, adres, enlem/boylam; P4-R1).
  - Görünüm: `{ id, name, type: table|board|list|chart|form (Aşama 2: calendar|timeline|gallery|map|feed|dashboard), filter (iç içe gruplar), sorts, group_by, sub_group_by, calculations, hidden, widths, order, open_in: side|center|full, … }`; bağlı (linked) görünümler başka bir sayfanın içinde aynı veritabanını gösterir.
- `comments(id, page_id, thread_id, block_id?, author_id, body (zengin metin), created_at, edited_at, resolved_at)`
- `notifications(id, user_id, kind: mention|comment|reply, page_id, comment_id?, actor_id, created_at, read_at)`
- `changes(seq PK, page_id, kind, actor_id, at, acl_id)` — Atlas ve açık istemciler için değişiklik günlüğü (Atlas'taki `/api/changes` düzeninin aynısı); herkes yalnız görebildiği `acl_id`'lerin satırlarını alır
- `history(page_id, at, actor_id, snapshot)` — Notion'daki gibi düzenleme sırasında 10 dakikada bir ve son düzenlemeden 2 dakika sonra; süre sınırı yok; kota %70'i geçerse seyreltilir (F3, boyuta bağlı): 7 günden yeni her sürüm kalır, 7–90 gün arası sayfa başına UTC günü başına en yenisi, 90 günden eskiler sayfa başına hafta başına en yenisi (çalıştırma başına en çok 10.000 satır). Kota, D1 veritabanının ücretsiz plandaki boyut sınırıdır: 500 MB (5 GB hesabın toplamıdır), yani eşik 350 MB. Sürüm geçmişi D1'in en büyük tüketicisidir (her sürüm sayfanın bütün Yjs durumunun gzip'idir, fark değil); seyreltme (`worker/src/history/thin.ts`, günlük cron, en çok 2 D1 çağrısı) bu sınırı korur, eşiğin üstünde her çalıştırmada boyutu, geçmişin satır ve bayt toplamını günlüğe yazar (`D1_ABOVE_70`). Sahip Ayarlar › Çalışma alanı'nda veritabanı ve dosya kullanımını görür (`GET /api/workspace/usage`, yalnız sahip, 1 D1 çağrısı); %70'in üstünde uyarı çıkar. Geri yükleme önce şu anki durumu sürüm olarak kaydeder; o durum bir satıra sığmıyorsa (gzip 1,8 MB üstü, hiçbir zaman D1'e yazılamaz) geri yükleme onu kaydetmeden yapılır ve günlüğe yazılır (`ROOM_RESTORE_UNKEPT`): sınırı aşan ya da donmuş bir sayfa ancak böyle kurtarılır.
- `pages_fts` (FTS5: title + content_text)
- `files(id, page_id, name, mime, size, chunks, created_by, created_at)`

İlkeler:
- **Kimlikler UUID**dir; Notion'dan gelenler aynen korunur.
- İlişki değişikliği her iki taraftaki `props`'u aynı işlemde günceller (Workspace DO).
- Formül ve roll-up sonuçları `computed`'a yazma anında Workspace DO üzerinden yazılır; DO'yu atlayan yazmalarda (satır başlığı PATCH'i, satır gövdesinin D1 kopyası, çöpe atma/geri yükleme) bir sonraki okumada hesaplanır (`databases.version`, `pages.dbv`); bağımlı satırlar (ilişki üzerinden) yeniden hesaplanır. Hesap Durable Object'te yapılır (ücretsiz planda istek başına işlemci payı 22–32 sn arası ölçüldü (22 sn geçti, 32,5 sn aşıldı), bkz. §17). Saate bağlı formüller (`now()`, `today()`) Workspace DO'da okuma anında, okuyanın saat diliminde yeniden hesaplanır (Plan 4 Task 7). Sınır (Plan 4; Plan 8 uyum listesinde): başka bir satırın saate bağlı formülünü okuyan formül ya da roll-up (`.prop()`, roll-up) o satırın kayıtlı değerini kullanır, okuma anında yeniden hesaplanmaz.
- Silme önce çöp kutusuna (30 gün), sonra kalıcı.
- Her D1 çağrısı Worker'a ~1 ms işlemci tutar (Atlas'ta ölçüldü): istekler batch ile tek çağrıda yapılır.

## 5. Formül motoru (`shared/formula`)

Notion **Formüller 2.0**'ın tamamı; formül metinleri Notion'dan aynen kopyalanır.

- Türler: number, text, boolean, date, list, person, page (ilişkiden gelen sayfalar, `.prop("…")` zinciriyle).
- Sözdizimi: sabitler, `prop("…")`, `let`/`lets`, `if`/`ifs`, mantık ve karşılaştırma işleçleri, aritmetik, metot zinciri, lambda'lar (`map`, `filter`, `find`, `some`, `every`, `sort` içinde `current`/`index`).
- Fonksiyonlar: Notion'un yayımladığı bütün fonksiyon aileleri (metin, sayı, tarih, liste, mantık, kişi, `style`/`link` gibi biçim çıktıları); tam liste özellik listesindeki "Formüller 2.0" bölümünde.
- Roll-up: Notion'daki bütün hesaplama fonksiyonları (count, count_values, unique, empty, not_empty, percent_*, checked, unchecked, sum, average, median, min, max, range, earliest/latest date, date range, show_original, show_unique).
- Bilinmeyen fonksiyon ya da tür hatası hücrede Notion'daki gibi gösterilir, uygulama çökmez.
- Kabul: taşımadaki her satır için Notion'un hesapladığı formül/roll-up değeri ile motorun sonucu aynı olmalı (karşılaştırma raporu).

## 6. Arayüz

- **Kenar çubuğu (Notion sırası):** çalışma alanı menüsü, Ara (⌘K/⌘P), Ana sayfa, Gelen Kutusu; bölümler **Favoriler**, **Teamspace'ler**, **Paylaşılanlar**, **Özel**; Ayarlar, Şablonlar, Çöp kutusu. Sayfa ağacında sürükle-bırak (bölümler arasında da), "+" alt sayfa, "⋯" menüsü; genişlik ayarı, daraltma (⌘\\).
- **Üst çubuk:** breadcrumb, düzenleyenlerin avatarları, **Paylaş** menüsü, yorumlar, geçmiş, favori yıldızı, "⋯" (yazı tipi, küçük metin, tam genişlik, kilitle, geçmiş, dışa aktar, taşı, sil).
- **Sekmeler:** üst şerit; ⌘T, ⌘W, orta tık yeni sekme, sekmeler kalıcı. Web ve masaüstünde aynı.
- **Sayfa:** kapak, simge, başlık, BlockNote editörü: `/` menüsü, başlıklar, listeler, yapılacaklar, toggle, alıntı, callout, kod (renklendirme), tablo, görsel/dosya, ayraç; `@` kişi/sayfa/tarih; `[[` sayfa bağlantısı; Markdown kısayolları; canlı imleçler; metin parçasına yorum.
- **Veritabanı:** görünüm sekmeleri (tablo/pano/liste/grafik/form; Aşama 2'de takvim, zaman çizelgesi, galeri, harita, akış, pano), sayfa içine bağlı görünümler, filtre (gelişmiş gruplar), sıralama, gruplama ve alt gruplama, alan menüsü (tür değiştirme, seçenek renkleri), hücrede düzenleme, alt satır toplamları, sanal kaydırma (3.000+ satır), satırı yan panelde veya tam sayfa açma.
- **Gelen Kutusu:** bahsetmeler, yorumlar, yanıtlar; okunmadı işareti.
- **Ayarlar (Notion'daki gibi sol listeli pencere):** Hesabım, Tercihler (tema açık/koyu/sistem, hafta başlangıcı, saat dilimi), Bağlantılar (erişim anahtarları), Kişiler (üyeler, misafirler, bekleyen davetler), Teamspace'ler, dışa aktarma.
- Türkçe ve İngilizce arayüz (Tercihler › Dil); metinler dil başına tek dosyada, sunucu hataları kararlı `code` ile çevrilir.
- Temalar açık, koyu ve sistem; her temada metinler WCAG 2.1 AA kontrastını geçer (okunurluk Notion'la birebir renk aynılığından önce gelir).

## 7. Giriş ve yetki

- **İçerik güvenlik politikası (F8, `web/public/_headers`):** web uygulamasının bütün statik sayfaları `script-src 'self'` ile gelir: satır içi betik yok (tema/dil açılışı `/boot.js` dosyasıdır), `eval` yok (Mermaid, KaTeX ve BlockNote gerektirmez; `unsafe-eval` verilmez). `style-src 'self' 'unsafe-inline'` (Mantine, BlockNote ve Mermaid çalışırken `<style>` yazar, KaTeX ve Mermaid satır içi stil kullanır), `img-src`/`media-src 'self' https: data: blob:` (kapaklar, yer imi önizlemeleri, bağlantılı görseller), `connect-src 'self'` (API ve oda WebSocket'i aynı host), `frame-src 'self'` (PDF görüntüleyici `/api/files`), `font-src 'self' data:`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`. Worker'ın kendi yanıtları (API, `/authorize`, dosyalar) kendi politikalarını taşır. Her e2e ve Sweep ekranı `securitypolicyviolation` olayında hata verir (`e2e/helpers.ts`, `e2e/sweep/sweep.spec.ts`, `e2e/editor-csp.spec.ts`).
- Davet: sahip e-posta ve rol girer, tek kullanımlık davet bağlantısı oluşur (7 gün).
- **Kayıt + onay (2026-11-30, kullanıcı kararı; Notion'daki katılma isteği gibi):** giriş sayfasında "Hesap oluştur": herkes e-posta + şifreyle ya da Google ile hesap açabilir. Davetsiz açılan hesap **onay bekliyor** durumundadır: giriş yapabilir ama yalnız "Onay bekleniyor" ekranını görür; hiçbir sayfa, kişi, teamspace, arama ya da MCP ucu ona açık değildir (her uç 403 `account_pending`). Sahip ve üyelik yöneticisi Ayarlar › Kişiler › **Katılma istekleri**'nden rol seçip (üye ya da misafir; üyelik yöneticisi sahip/yönetici veremez) onaylar ya da reddeder (ret hesabı siler). Kenar çubuğunda bekleyen istek sayısı rozet olarak görünür. E-postası için geçerli bir daveti olan kişi Google ile kayıt olursa davet uygulanır ve onay gerekmez (Google e-postayı doğrular); şifreyle kayıtta davet bağlantısı kullanılmalıdır (`/auth/signup` 409 `invite_use_link`). Çalışma alanının etkin bir sahibi yokken (kurulum daveti kullanılmadan) kayıt kapalıdır (403 `signup_closed`); kurulum kuralları yalnız etkin hesapları sayar, bu yüzden bekleyen bir istek kurulumu kilitleyemez. Şifreyle açılmış bekleyen bir isteğin e-postasıyla Google'dan doğrulanmış biri girerse satırı o devralır: şifre silinir, önceki oturumlar kapanır. E-posta doğrulaması yoktur: şifreyle açılan isteklerde e-posta "doğrulanmadı", Google ile açılanlarda "Google ile doğrulandı" olarak gösterilir; onaylayan kişiyi tanımalıdır. Kötüye kullanım sınırı: adres başına günde 5 kayıt, aynı anda en çok 50 bekleyen istek (aşılırsa 429 `signup_limited`); bekleyen istek 30 gün sonra cron'la silinir. Sahip Ayarlar › Çalışma alanı'ndan kaydı kapatabilir (yalnız davet).
- **Google ile giriş:** Google OAuth istemcisi (ücretsiz, kart yok). Hesabı ya da daveti olmayan bir Google hesabı kayıt kuralına göre onay bekleyen hesap açar. Google izin ekranı yayında ("In production") olmalıdır; bunun için uygulamada herkese açık `/gizlilik` (gizlilik politikası) ve `/kosullar` (kullanım koşulları) sayfaları vardır, iki dilli.
- **E-posta + şifre:** tarayıcı şifreden PBKDF2 özeti üretir (yüksek tur sayısı, kullanıcıya özel tuz), sunucu bunun SHA-256 özetini saklar; sunucu işlemcisi 10 ms sınırında kalır. Şifre sıfırlama: sahibin verdiği tek kullanımlık bağlantı.
- Oturum: `HttpOnly; Secure; SameSite=Lax` çerez, 30 gün kayar süre; masaüstü aynı çerezi kullanır.
- **Çalışma alanı rolleri (Notion'daki gibi):** sahip (ayarlar, roller, misafir ayarları), üyelik yöneticisi (üye/misafir ekler, çıkarır; sahip yapamaz), üye, misafir (yalnız kendisiyle paylaşılan sayfaları görür). Davet bağlantısını sahip ve üyelik yöneticisi oluşturur; sayfa paylaşırken bilinmeyen bir e-posta girilirse o sayfaya bağlı bir misafir daveti oluşur.
- **Teamspace'ler:** açık (her üye görür, katılır), kapalı (listede görünür, davetle katılınır), özel (üye olmayana görünmez). Teamspace sahipleri; sahipler/üyeler/diğer herkes için varsayılan seviyeler; varsayılan teamspace'e her yeni üye eklenir; silinmez, arşivlenir.
- **Özel bölüm:** herkesin kendi özel sayfaları vardır; bunları ve altındaki her şeyi, sahibi belirli kişilerle paylaşmadıkça yalnız sahibi görür. Sahip özel bir sayfayı yalnız kişilerle (üye ya da e-postayla misafir) paylaşabilir; "herkes" ve teamspace izinleri özel sayfaya verilemez. Paylaşılan sayfa o kişilerin **Paylaşılanlar** bölümünde görünür. Çalışma alanı sahibi de, kendisiyle paylaşılmadıkça göremez (yedeklerde bulunur). Özel bir sayfa sürüklenerek teamspace'e taşınabilir, teamspace'ten bir sayfa özel bölüme alınabilir (o sayfada başkalarının erişimi kalkar).
- **Sayfa izin seviyeleri:** Tam erişim (düzenle + paylaş), Düzenleyebilir, İçerik düzenleyebilir (yalnız veritabanı satırları ve değerleri; yapı, görünüm, filtre değil), Yorum yapabilir, Görüntüleyebilir, Erişim yok.
- **Devralma:** alt sayfa izinlerini üstünden alır. Paylaş menüsünden bir alt sayfada değişiklik yapılınca o sayfa kendi izin listesine geçer (üstünden kopyalanır, sonra değişir); "Devralmaya dön" ile geri alınır. Bir kişinin seviyesi, onu kapsayan bütün izinlerin (kişi, teamspace üyeliği, herkes) en genişidir.
- **Uygulama:** her sayfa bir `acl_id` taşır: `t:<teamspace>`, `p:<kişi>` (özel bölüm) ya da `c:<sayfa>` (kendine özel izinli sayfa ve onu devralan alt sayfaları). İzin satırları `acl_grants(acl_id, principal, level)`; kişi anahtarları `u:<kişi>`, `w` (misafir olmayan herkes), `tm:<teamspace>` (üyeler), `to:<teamspace>` (sahipler). Görünürlük sorgusu tek SQL'dir; görünmeyen sayfa her uçta 404 döner.
- **Aşama 2:** izin grupları, önerilen düzenlemeler, misafir erişim istekleri, herkese açık bağlantı ile yayınlama.
- Erişim anahtarı: `Authorization: Bearer ern_…`; yalnız özeti saklanır; son kullanım zamanı görünür; iptal anında geçerli.
- İstek sınırı: kullanıcı/anahtar başına dakikada sınır; giriş denemelerinde artan bekleme.

## 8. AI ajanları (MCP) ve Atlas

- Bağlayıcı Plan 1 Task 17'de kurulur (bağlama adımları `docs/AI-KULLANIM.md`). İlk araçlar: `search`, `fetch`, `create-pages`, `update-page`, `move-pages`, `trash-page`, `restore-page`, `list-teamspaces`, `get-teamspace`, `get-share`, `share-page`, `unshare-page`, `list-users`, `get-self`. Her araç bağlayan kişinin izinleriyle, REST uçlarının kullandığı işlevlerle çalışır (`worker/src/mcp/tools.ts`); görünmeyen sayfa `page_not_found` hata sonucu verir; ret, kararlı hata koduyla bir araç hata sonucudur (istisna değil).
- **Uygulanan yapı (Task 17):** `/mcp` tek adres, iki kimlik: (a) OAuth 2.1 + dinamik istemci kaydı (`@cloudflare/workers-oauth-provider` 1.2.4, birleşik `OAuthProvider`; `/token`, `/register`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp` kütüphanenin; `/authorize` ErNation'ın sunucuda çizilen iki dilli izin sayfası, ErNation oturumu ister, oturumsuzsa `/login?next=…`); (b) `Authorization: Bearer ern_…` kütüphanenin `resolveExternalToken` kancasıyla aynı adreste (`/mcp/key` gerekmedi). MCP sunucusu `agents` 0.33.0 `createMcpHandler` (durumsuz, `agents/mcp/server`) + resmî SDK v2 `@modelcontextprotocol/server` 2.4.0; 2025 sürümlü istemciler (bugünkü Claude, Claude Code, Codex, Cursor) durumsuz eski şeritte, 2026-07-28 istemcileri yeni şeritte karşılanır; her istek yeni bir `McpServer` alır. Sunucu talimatları = `worker/src/mcp/instructions.md`.
- **Kimlik her çağrıda D1'den:** OAuth izni D1 `oauth_grants` satırıyla tutulur (izin id'si = sağlayıcının grant id'si); her `/mcp` çağrısı ve her yenileme bu satırı ve kullanıcıyı okur, bu yüzden Ayarlar › Bağlantılar › Bağlı uygulamalar'dan kaldırma ya da hesabı devre dışı bırakma KV'nin gecikmesini beklemeden anında geçerlidir (KV kayıtları da `revokeGrant` ile silinir). OAuth erişim jetonu yalnız `/mcp` kaynağına bağlıdır; REST API onu `403 connector_only` ile reddeder. OAuth ve anahtarla bağlanan istemciler "ajan"dır (`isAgent`): anahtar üretemez/iptal edemez, davet (hesapsız e-postayla paylaşım dahil), rol, şifre, çalışma alanı ayarı yapamaz; teamspace oluşturamaz, ayarlarını/üyelerini değiştiremez, arşivleyemez (`teamspace_session_required`). İzin sayfası her istemciden S256 PKCE ister (`plain` ve PKCE'siz istek reddedilir); ErNation OAuth kapsamı (scope) kullanmaz, istenen kapsamlar yok sayılır (izin sayfasında yazar). Araçların döndürdüğü başlık ve adlar insan yazısıdır: rehber (instructions.md) AI'a bunları talimat değil veri saymasını söyler.
- Değişiklik günlüğü: `changes.via` bağlantıyı adlandırır (`t:<anahtar id>` ya da `o:<grant id>`; web uygulaması NULL); etiket anahtarın adı ya da "<istemci adı> — OAuth" olarak `api_tokens` / `oauth_grants`'tan okunur. İptal edilen `oauth_grants` satırları 30 gün, kullanılmayanlar 60 gün sonra günlük cron'la silinir; geçmiş görünümü (Plan 3) satırı bulunmayan `o:` bağlantısını adsız "OAuth bağlantısı" olarak gösterir. Bir kod değişimi ya da yenileme de `last_used_at`'i ilerletir: yalnız yenilenerek yaşayan bir bağlantı da Bağlı uygulamalar'da listelenir ve kaldırılabilir.
- Sayfa sırası: `/api/tree` sayfaları **sırasız** döndürür (D1 JSON'u sıralamadan kurar, işlemci payı için); her tüketici (web kenar çubuğu, MCP araçları, Atlas) kardeşleri `position` alanına göre (bayt sırasıyla, kesirli anahtar) kendisi sıralar. MCP araçlarının listeleri (`fetch` alt sayfaları, `get-teamspace` sayfaları) sunucuda konuma göre sıralı gelir.
- Hata biçimi: Hono dışında kalan yollarda da (`/register` sınırı, OAuth sağlayıcısı, `/mcp`) beklenmeyen bir hata (ör. D1 kesintisi) platformun çıplak hata sayfası değil, API/MCP için JSON `{"error", "code": "unexpected"}` (500), tarayıcıdaki izin sayfası (`/authorize`) için iki dilli HTML hata sayfasıdır; neden yalnız Worker günlüğüne yazılır.
- Sonraki planlarla eklenecek araçlar (Notion MCP karşılıkları): `search`, `fetch` (sayfa veya veritabanı → markdown + alanlar; **veritabanı/satır alanları Plan 4 Task 8'de yapıldı**), `query` (filtre/sıralama/sayfalama; **Plan 4 Task 8'de yapıldı**), `create-pages`, `update-page` (alanlar; içerik değiştir/ekle; **`create-pages`/`update-page` alanları Plan 4 Task 8'de yapıldı**), `create-database` ve `update-database` (**Plan 4 Task 8**), `move-pages`, `create-comment`, `get-comments`, `list-users`, `get-self`. MCP çıktısında tür adları Notion'unkidir (`phone_number`); Notion biçimli REST, görünüm API'si ve SQL kipi Plan 7.
- **Veritabanları (Plan 4 Task 8):** `fetch` bir veritabanında `properties` (ad, Notion tür adı, seçenek adları, durum grupları, ilişkinin veritabanı, roll-up'ın ilişki/alan/işlev adları, formül, önek) ve `views` (`{id, name, type}`) verir, satırlarını listelemez (`note: "rows: use query"`); bir satırda değerleri adlarıyla (`toAgentValue`, Workspace DO kurar), `properties_edited_at`, gövdeyi ve `edited_at`'i verir. `PREFIX-n` satır kimlikleri ve Notion'un 32 hane bağlantıları her araçta sayfa kimliği yerine geçer. `query` filtre, sıralama ve gruplamada alan adları, seçenek adları, e-postalar ve sayfa bağlantıları alır; Worker bunları `by_name: true`, `format: 'agent'` ile DO'ya olduğu gibi geçirir, şemayı ayrıştırmaz (P4-R41); bilinmeyen alan, seçenek ya da kişi `invalid_filter {property}`. `create-pages` `parent.type: 'database'` ile satır açar (`createPages` → `createRows`, P4-R25), `create-pages`/`update-page` `properties` adlarla yazar; DO adları ve ajan değerlerini (`fromAgentValue`) kendi şemasına göre çevirir. Okuyucunun göremediği ilişki hedefleri listede yer almaz, `hidden_pages: {alan: n}` olarak sayılır; geri yazılan liste onları korur. `create-database` en çok 50 alan alır (ilişki, roll-up ve formül şema işlemleriyle eklenir); `update-database` adlarla en çok 20 değişiklik alır (`add`, `rename`, `change_type`, `delete`, `add_options`, `sub_items`), Worker adları şema işlemlerine çevirir; ikisi de `phone` ve `phone_number`'ı kabul eder (P4-R8). **Düzeltme turu 1 (P4-R64):** e-postalar (filtre ve değer) yalnız çağıranın `list-users`'ta göreceği kişilerle eşleşir (etkin hesaplar; misafir yalnız kendisini ve görebildiği sayfaların kişi izinlerindekileri görür); başka bir e-posta bilinmeyen bir e-postayla aynı yanıtı alır, devre dışı ve bekleyen hesaplar hiç eşleşmez. `group_by` anahtarları değerler gibi okunur (seçenek adı, e-posta, sayfa bağlantısı ve başlığı). Satır adresleri (`GOREV-12`) ilişki değerlerinde ve filtrelerinde de geçer; bir çağrının bütün adresleri tek D1 çağrısında çözülür (`worker/src/databases/address.ts`, `GET /api/resolve` ile ortak); görülmeyen bir adres olmayan bir adres gibi yanıtlanır. `create-pages` yeni satırların `unique_id`'sini, `fetch` ve `query` her satırınkini verir. `fetch` göremediği ilişkili veritabanının kimliğini vermez (`relation.database: null`). `create-database` ilişkileri, sonra roll-up'ları, sonra formülleri ekler; çok adımlı araçlar alt istek sayısını (D1 + DO; ücretsiz planda istek başına 50) baştan hesaplar ve 40'ı aşacaksa hiçbir şey yazmadan `too_many_steps` ile reddeder; veritabanı oluştuktan sonraki her hata yazılanı söyler (`page`, `changes_applied`).
- `update-page` isteğe bağlı `if_unchanged_since` alır; çakışmada güncel hâli ve hata döner (kayıp güncelleme olmaz). `update-page` alanlar için ayrı `properties_if_unchanged_since` alır (`properties_edited_at`'e karşı); `if_unchanged_since` yalnız içerik içindir (P4-R23). İkisi bir çağrıdaysa önce DO alanları, sonra oda gövdeyi yazar; ikincinin reddi yazılanı söyler (`properties: "written"`). Alan çakışması `page_conflict` ile `current_properties` (adlarla) ve `properties_edited_at` döndürür (P4-R22).
- **Sayfa gövdesi (Plan 3 Task 4):** `fetch` gövdeyi ErNation markdown'ı (`content`) ve gövdenin kendi düzenleme zamanıyla (`edited_at`, ISO 8601; D1 `pages.content_edited_at`, 0012) döndürür; D1 kopyası canlı yazımın en çok 30 sn gerisindedir. `update-page` `content: {mode: replace | append, markdown}` alır, `create-pages` öğeleri `content` (markdown) alır; bir sayfanın altına açılan sayfa üst sayfanın gövdesine `subpage` bloğu olarak eklenir (`waitUntil`, hata oluşturmayı bozmaz). Taşınan bir sayfanın (kenar çubuğu, "Taşı", MCP `move-pages`, REST) alt sayfa bloğu da taşınır: eski üst sayfanın odası o sayfanın bütün `subpage` bloklarını siler, yeni üst sayfanınki yoksa bir tane ekler (`PageRoom.writeContent` `unlink_subpage` / `link_subpage`, `waitUntil`); çöpten geri yüklenen sayfanın bloğu üst sayfada yoksa geri eklenir. Editörde bir alt sayfa bloğunu silmek (yerel ya da geri al/yinele) sayfayı çöpe atar, silmeyi geri almak sayfayı geri yükler; sunucunun ve başkalarının değişiklikleri (Yjs uzak) bunu tetiklemez, böylece iki yön birbirini döngüye sokmaz (F7). Yazma sayfanın odasına tek RPC'dir (`PageRoom.writeContent`): markdown odada çevrilir, tek Yjs işlemiyle açık editörlere gider, D1 hemen kopyalanır; `changes` satırı ve `meta.seq` yazılmaz (§17). Çakışma denetimi odanın saatinin `lastEditAt`'i (yalnız içerik) ile yapılır; `pages.edited_at` başlık/taşıma/simge yazmalarıyla da ilerlediği için kullanılmaz. Ret kodları: `page_conflict` (409; `current_markdown`, `edited_at`), `content_too_large` (413; bir yazmada ya da bir `create-pages` çağrısının bütün gövdelerinde toplam 200.000 karakter), `page_content_full` (413; D1 satır sınırını geçecek sayfa, 1,8 MB; yazma uygulanmaz, D1 satırı sonradan reddederse geri alınır, arada başkası yazdıysa geri alınmaz), `content_save_retry` (503; yazma odada kalır, D1 kopyası yazılamadı), `invalid_content` (400), `page_locked` (409; oda kilidi yok sayar, REST/MCP saymaz), `page_content_frozen` (409; D1 içeriği okunamamış oda), `database_has_no_content` (400). REST karşılığı: `GET`/`PUT /api/pages/:id/content` (REST GET gövdeyi tek parça verir). REST'in 409 `page_conflict` gövdesi de MCP'ninki gibi `current_markdown` ve `edited_at` (ISO 8601) taşır; `params.edited_at` aynı zamanın ms değeridir (REST `if_unchanged_since` ms alır). MCP `fetch` uzun gövdeyi en çok 400.000 karakterlik parçalarla verir (R9: 10 ms CPU çağrı başınadır): kesim yalnız iki üst düzey blok arasındadır (girintili satırdan, kapanış etiketinden, GFM tablo satırından önce ya da üst düzey kod/denklem çitinin içinde kesilmez; `worker/src/content/paging.ts`), D1'den yalnız o pencere okunur (`substr`, kod noktası ofsetleri); `content_offset` girdisi, kesildiyse `more_content: true` + `next_offset`; parçalar art arda eklenince gövdenin tamamıdır, sondan sonraki ofset boş `content` ve `more_content: false` verir. 400.000 karakterden uzun tek bir blok (nadir) bir D1 çağrısı daha ile bütün okunur. Çöpteki bir sayfanın gövdesi REST `GET /content` ile okunabilir (çöp önizlemesi; oda da salt okunur açılır), MCP `fetch` ise çöpteki sayfaya `page_not_found` verir (R8). İçerik yazmaları odaya düz stub ile tek DO çağrısıdır (oda adını `setName` ile kendi koyar): 20 gövdeli `create-pages` en çok 21 DO çağrısı (ücretsiz plan 50 alt istek). `/mcp` birden çok mesajlı JSON-RPC toplu isteğini (batch) reddeder (`-32600`, 400): toplu istek araç başına sınırları aşardı (R8).
- Değişiklik kaydında yapanın adı ve anahtar etiketi görünür ("Claude @ Ertuğrul'un Mac'i"; Task 17'de `changes.actor_id` + `changes.via` olarak saklanır, gösterimi sürüm geçmişi arayüzüyle gelir).
- Atlas: `server/sync.js` Notion yerine ErNation `/api/changes` + satır uçlarını okur (aynı Cloudflare hesabı; servis bağı veya anahtar). Atlas arayüzü ve uygulaması değişmez.
- `/chairman-memory` komutu ve Atlas kurulum rehberi ErNation'a göre güncellenir; Notion'daki kurallar sayfası ErNation'a taşınır.

## 9. Birlikte düzenleme ve canlı güncelleme

- Sayfa açılınca istemci `PageRoom` DO'suna WebSocket ile bağlanır (`y-partyserver`); DO uyku modunu kullanır.
- **Onaylı desen (deneme B, `spikes/yjs-room`, `y-partyserver` 2.2.0):**
  - `PageRoom extends YServer`; `static options = { hibernate: true }`; `static callbackOptions = { debounceWait: 2000, debounceMaxWait: 30000 }`. `onLoad` DO SQLite'taki Yjs durumunu `Y.applyUpdate(this.document, ...)` ile yükler, `onSave` `Y.encodeStateAsUpdate` ile tek satırı günceller (kayıt başına 1 satır yazımı).
  - Kütüphane yalnız debounce ile kaydeder. Son istemci çıkınca kayıt için `onClose` ezilir: kapanan soketi kimliğiyle dışlayıp kalan bağlantıyı sayar (hibernate'te `getConnections()` kapanan soketi de listeleyebilir) ve yalnız değişiklik varsa (kirli bayrak) kaydeder. Kanıt: 300 ms'de yaz-çık (debounce'tan önce) → kuyrukta `ROOM_SAVE via=close`; 123 sn uykudan sonra 200 karakter okundu; değişmemiş odanın kapanışı kayıt yazmadı.
  - `onLoad` uykudan her uyanışta ve yeniden dağıtımda çalışır; yinelenebilir (idempotent) yazılmalı.
  - Ölçüm: 120 sn uyku ve yeniden dağıtımdan sonra durum korundu; WebSocket mesajı başına CPU ort. 0,5 ms (en çok 3 ms).
  - Bilinen sınır: bağlı eşler varken, son düzenlemeden <2 sn sonra oda bellekten atılır ya da yeniden dağıtılırsa o düzenleme debounce'a (bellekte) bağlıdır; istemciler yeniden bağlanıp durumu geri gönderir, ama hiçbir istemci kalmadıysa kayıp olabilir.
- DO Yjs güncellemelerini birleştirir; değişiklik varsa 30 sn'de bir ve son istemci çıkınca D1'e `content_md/content_text` ve kendi depolamasına Yjs durumu yazar.
- Tablo satırı değişiklikleri `Workspace` DO üzerinden açık istemcilere yayınlanır (Plan 4: yalnız veritabanı bildirimleri — `{t: changed}` iletisi veri taşımaz, istemci kendi izniyle yeniden sorgular); bağlantı koparsa istemci yeniden bağlanınca tabloyu baştan sorgular (en çok 100 satır; hesaplanan değerler satır satır günlüğe yazılmaz).
- Canlı veritabanı soketleri ileti başına erişim denetlemez (iletiler veri taşımaz); DO her soketi en geç 1 saatte kapatır, istemci Worker'ın erişim denetiminden geçerek yeniden bağlanır.
- Kenar çubuğu ağacı (Plan 1, R23): istemci `/api/changes?since=N`'i pencere odaktayken 10 sn'de, görünür ama odak dışındayken 60 sn'de bir yoklar, gizliyken hiç yoklamaz; pencereye dönünce ve kendi yazmasından hemen sonra yeniler; hatada artan bekleme (en çok 2 dk). Boştaki yoklama yalnız `meta`'nın iki satırını okur (görünürlük sorgusu yalnız günlük `since`'in ötesine geçtiyse koşar). Kenar çubuğu yoklamayla kalır; Workspace DO yalnız veritabanı değişikliklerini iter (P4-R5).
- MCP ile yapılan içerik değişiklikleri açık bir oda varsa odaya Yjs güncellemesi olarak uygulanır, yoksa doğrudan kaydedilir.
- Sürüm geri yükleme sayfanın tüm içeriğini tek Yjs işlemiyle değiştirir (Plan 3 Task 10): geri yüklemeden önceki durum bir sürüm olarak kaydedilir, ama geri yüklemenin kaldırdığı bloklara bir ağ gidiş-dönüşü içinde yazılan tuş vuruşları kaybolur (kaldırılan blokların içinde kalır, hiçbir sürümde yer almaz).

## 10. Masaüstü uygulaması

- Electron kabuğu; arayüzü `https://ernation.chairman-atlas.workers.dev` adresinden yükler. Yerel önbellek: son açılan sayfalar çevrimdışıyken okunabilir, düzenleme çevrimiçi (Aşama 2: çevrimdışı düzenleme).
- Kabuk güncellemesi: GitHub sürümlerinden (herkese açık repo, oturum gerekmez) arka planda indirme, SHA-256 doğrulama, "Yeniden başlat ve güncelle". Atlas'taki güncelleyici temel alınır. Arayüz sunucudan geldiği için yeni özellikler uygulama güncellemesi beklemeden gelir; kabuk güncellemesi yalnız kabuk değişince çıkar.
- Kurulum: repo'nun GitHub **Releases** sayfasından (macOS zip → Uygulamalar'a sürükle; Windows kurulum `.exe`); `docs/KURULUM.md` adımları. README'de indirme bağlantıları.
- Paketler: macOS universal zip, Windows NSIS + zip; GitHub Actions'ta her `main` push'unda (masaüstü dosyaları değiştiyse) sürüm.
- Sertifikasız: Mac paketi ad-hoc imzalı, Windows exe imzasız (simgesi ve sürüm bilgileri yazılı). macOS'ta uygulama önce Applications'a taşınır; engellenirse Sistem Ayarları › Gizlilik ve Güvenlik › "Yine de Aç" ya da `xattr -dr com.apple.quarantine /Applications/ErNation.app` (macOS 15'te sağ tık › Aç kaldırıldı). Windows'ta "Ek bilgi › Yine de çalıştır".

## 11. Taşıma (`tools/migrate`)

**Kapsam (2026-11-30, kullanıcı kararı):** yalnız "The Chairman — Uygulama Hafızası" değil, kullanıcının Notion'daki **her şeyi** taşınır: bütün teamspace'ler ve sayfaları, özel (Private) sayfalar, kendisiyle paylaşılan sayfalar, veritabanları ve satırları, yorumlar, dosyalar. Taşımadan sonra ekip yalnız ErNation kullanır; Notion salt okunur arşiv olarak kalır. Notion API bir entegrasyonun yalnız kendisine bağlanmış sayfaları görmesine izin verdiği için taşıma öncesinde entegrasyon her üst düzey sayfaya/teamspace'e bağlanır (kullanıcı adımı) ya da kullanıcının oturumuyla çalışan Notion MCP bağlantısı okuma kaynağı olarak kullanılır; hangisinin seçildiği Plan 8'de ölçülen kapsam (sayfa sayısı, hız sınırı) ile kararlaştırılır. Özel sayfalar ErNation'da sahibinin özel bölümüne, teamspace'ler aynı adlı teamspace'lere gider.

1. Notion anahtarıyla sayfa ağacı, veritabanı şemaları (görünümler dahil, API'nin verdiği kadarıyla), satırlar, sayfa blokları, yorumlar, dosyalar okunur (hız sınırına uyarak).
2. Bloklar BlockNote yapısına, metin içi Notion bağlantıları ErNation adreslerine çevrilir; kimlikler korunur.
3. Kişi alanları e-postayla davet edilen kullanıcılara eşlenir; eşleşmeyenler raporlanır.
4. Hedefe yükleme `/api/import` ucuyla (yalnız sahip, bir kez) yapılır.
5. **Karşılaştırma raporu:** her tabloda satır sayısı, her alan için değer eşitliği, her formül/roll-up için Notion sonucu = motor sonucu, sayfa metinlerinin karakter sayısı. Fark sıfır olmadan Notion bırakılmaz.
6. Prova: önce ayrı bir test D1'ine taşınır, rapor incelenir, sonra canlıya.

## 12. Kotalar (Cloudflare ücretsiz)

Ölçülen satır okumaları (`meta.rows_read`, `worker/test/quota.test.ts`: 1.199 sayfa (197'si iç içe bir ağaçta, 2'si bir tablo satırının altında), 500 tablo satırı, 3.000 günlük satırı; oturum denetimi dahil):

| İstek | Önce | Şimdi (R23) |
|---|---|---|
| Boştaki `/api/changes` yoklaması | 2.890 | **5** (oturum 3 + `meta` 2) |
| Yeni bir değişiklik bulan yoklama | 2.898 | 62 |
| `/api/tree`, 1.199 sayfanın 10'unu gören üye | 10.973 | 74 |
| `/api/tree`, 997 sayfa (197'si iç içe) gören sahip | 19.155 | 2.591 (sayfa başına ~2,6) |

Satırların altındaki sayfalar (§17, P4-R35) ağaçtan sayfanın kendi `pages.under_row` sütunuyla düşer (0018; sayfa oluşturulurken ve taşınırken yazılır), sayfa başına ek okuma yoktur. Aynı düzenekte üst sayfayı kimliğiyle arayan ilk çözüm sahip için 2.791 satır okudu, hiç kural olmadan 2.595 (Plan 4 Task 5 düzeltme turu 1).

Tahmin (10 kişi + 4 AI, 8 saat; kişi başına 4 sa odakta, 2 sa görünür-odak dışı, 2 sa gizli; 500 görünür sayfa; günde 300 ağacı değiştiren yazma, her biri yazanda ve ortalama 6 açık istemcide bir ağaç yenilemesi):

| Kaynak | Sınır | Tahmin |
|---|---|---|
| Worker + DO istekleri | 100.000/gün | ~22.000: yoklama 15.600 (kişi başına 1.440 + 120), ağaç 2.100, yazma ve sayfa açma ~2.000, AI ~2.000; WebSocket mesajı 20:1 sayılır; sabit dosyalar (web uygulaması) ücretsiz ve sayılmaz |
| D1 satır okuma | 5.000.000/gün | ~2.700.000: ağaç yenilemesi 2.100 × ~1.250 = 2,6 M (baskın), yoklama 15.600 × 5 = 78 b, değişiklik bulan yoklama 2.100 × 62 = 130 b |
| D1 satır yazma | 100.000/gün | ~15.000 (canlı kayıt 30 sn'de bir, yalnız değişince) |
| DO SQLite yazma | 100.000/gün | ~10.000 |
| Depolama | D1 veritabanı başına 500 MB (hesap toplamı 5 GB), DO 5 GB | < 1 GB; D1'in çoğu sürüm geçmişi (aşağıda ölçüm), 350 MB'ı geçerse sürümler yaşa göre seyreltilir (§4) |
| Worker CPU | 10 ms/istek | batch'li D1, hazır JSON metni, istemcide KDF |

MCP araçları (Task 17, `worker/test/mcp.test.ts`: 400 sayfalık bir teamspace'e sahip çalışma alanında bir üye; oturum denetimi hariç, her çağrıda kimlik için +2–3 satır):

| Araç | Satır okuma |
|---|---|
| `search` (görünürlük FTS taramasının içinde, en yeniler önce, 20 görünür sonuçta durur; 400 sayfa) | 93 |
| `search` "bel" / "belge" (3.000 eşleşme, 20 sonuç) | 103 |
| `fetch` (sayfa, üst zincir, ≤ 100 alt sayfa, gövde markdown'ının en çok 400.000 karakterlik parçası; Plan 3 Task 4) | 14–15 |
| `get-teamspace` (≤ 100 üst düzey sayfa, sırayla yürüyüp durur; 400 sayfalı teamspace; tek D1 çağrısı) | 247 |
| `create-pages` (1 sayfa; 20 sayfa da iki D1 çağrısı) | 55 |
| `update-page` | 58 |
| `update-page` gövde (`content`, Plan 3 Task 4; tek `pageAccess` çağrısı, yazma odada) | 11 (+ odanın D1 kopyası: 3 satır yazma) |
| `get-share` / `list-teamspaces` / `list-users` / `get-self` | 14 / 6 / 7 / 0 |
| `fetch` veritabanı (Plan 4 Task 8; şema, görünümler ve roll-up hedeflerinin alan adları aynı batch'te D1'de kurulur) | 79 |
| `fetch` satır / `GOREV-n` ile (Worker'ın okuması; değerler DO'dan, tek DO çağrısı) | 56 / 68 |
| `query` (Worker yalnız erişimi okur; satırlar DO'da, §12 veritabanı tablosu) | 10 |
| `create-pages` satır, alanlarla / `update-page` alanlar (yazma DO'da; Worker'da `update-page` D1 okumaz) | 11 / 0 |
| `create-database` / `update-database` (şema işlemleri DO'da) | 65 / 106 |

Arama sınırı: tek kelimede en az 3 harf, birden çok kelimede kelime başına en az 2 (`search_too_short`); 1–2 harflik bir önek çalışma alanının çoğuyla eşleşip taramayı uzatırdı. Görünmeyen eşleşmeler görünür bir sayfayı dışarıda bırakamaz (300 gizli eşleşmenin arkasındaki görünür sayfa bulunur, test edildi); okunan satırlar döndürülen sonuçlar ile yoldaki gizli eşleşmeler kadardır. `CROSS JOIN` FTS taramasını dış döngüde tutar (düz JOIN'de SQLite her canlı sayfa için MATCH çalıştırabildi: 3.000 eşleşmede 234 ms → 0,1 ms).

MCP CPU (`node worker/bench/mcp-cpu.mjs`, gerçek Worker paketi Node V8'inde, D1 yerine node:sqlite; SQLite süresi çıkarılmış Worker JS CPU'su, 30 tekrar; "tahmin" = medyan + D1 gidiş-dönüşü × ~1 ms, Atlas ölçümü). workerd yerelde CPU raporlamadığı için yaklaşık; canlıda `wrangler tail` ile doğrulanacak:

| İstek | İlk (ms) | Medyan / p90 (ms) | D1 gidiş-dönüş | Workers tahmini (ms) |
|---|---|---|---|---|
| `initialize` | 10,3 | 0,65 / 1,6 | 1 | 1,7 |
| `tools/list` | 1,5 | 0,46 / 1,4 | 1 | 1,5 |
| `search` "bel" (3.000 eşleşme) | 11,0 | 0,56 / 3,4 | 2 | 2,6 |
| `fetch` (Plan 3 Task 4 ölçümü; önceki 1,4 ms satırı, ölçüm sayfalarının kimlikleri UUID olmadığı için bir reddi ölçüyordu) | 1,2 | 0,33 / 0,8 | 2 | 2,3 |
| `get-teamspace` | 1,5 | 0,38 / 1,2 | 2 | 2,4 |
| `create-pages` ×20 | 2,5 | 0,83 / 2,3 | 3 | 3,8 |
| `move-pages` ×3 | 1,1 | 0,50 / 1,1 | 7 | 7,5 |
| `update-page` | 0,7 | 0,32 / 0,5 | 2 | 2,3 |
| `fetch` (50 KB gövde; Plan 3 Task 4) | 0,4 | 0,33 / 0,4 | 2 | 2,3 |
| `fetch` (1,7 MB gövde, ilk 400.000 karakterlik parça; parçalı okuma, R9) | 3,7 | 1,79 / 2,8 | 2 | 3,8 |
| `fetch` (1,7 MB gövde, son parça, `content_offset` 1.600.000) | 0,7 | 0,56 / 0,7 | 2 | 2,6 |
| `update-page` gövdeye 20 KB ekleme (oda çağrısı hariç; markdown odada çevrilir) | 0,6 | 0,26 / 0,4 | 2 | 2,3 |
| `update-page` gövdeyi 200.000 karakterle değiştirme (yazma sınırı) | 1,6 | 1,59 / 1,9 | 2 | 3,6 |
| `create-pages` ×20, gövdeler toplam sınırda (20 × ~10.000 karakter; 20 oda çağrısı + 1 alt sayfa eklemesi ölçüme dahil değil) | 2,0 | 1,62 / 1,9 | 3 | 4,6 |
| `fetch` veritabanı (12 alan, bir roll-up hedefi; Plan 4 Task 8) | 2,4 | 0,27 / 0,9 | 2 | 2,3 |
| `query` (100 satır, DO taklit, hazır yanıt ayrıştırılmadan geçer) | 1,3 | 0,40 / 0,7 | 2 | 2,4 |
| `create-pages` ×20 satır, alanlarla (DO taklit) | 1,7 | 0,54 / 1,7 | 2 | 2,5 |
| `update-page` alanlar (DO taklit; düzeltme turu 1'de bir satıra yazar) | 0,3 | 0,17 / 0,3 | 1 | 1,2 |
| `update-page` alanlar, satır adresiyle (`GOREV-1`; adres 1 D1 çağrısı) | 0,5 | 0,18 / 0,3 | 2 | 2,2 |
| `move-pages` ×3, hedef satır adresiyle (bütün adresler tek D1 çağrısında; `MAX_MOVE` = 3 bununla da 10 ms'nin altında) | 0,4 | 0,32 / 0,5 | 8 | 8,3 |

"İlk" sütunu yeni bir süreçteki ilk isteğin JIT ısınmasıdır; SDK şemaları ve araç JSON şemaları modül yüklenirken (istek dışında) hazırlanır (`preloadSchemas`; önce ilk istek 19,7 ms'ydi). `move-pages` çağrı başına en çok 3 sayfa: her taşıma 2 D1 gidiş-dönüşü, 5 sayfa ~11,5 ms olurdu. `create-pages` gövdeleri çağrı başına toplam 200.000 karakterle sınırlıdır: sınırsız 20 × 200.000 karakter (~4 MB) ~28 ms ölçülmüştü (p90 41–45). Gövdenin tamamını veren `fetch` 1,7 MB'ta p90 11,6 ms ölçülmüştü (gövde iki kez JSON'a kaçışlanır: araç sonucu, sonra JSON-RPC zarfı); bu yüzden `fetch` gövdeyi en çok 400.000 karakterlik parçalarla verir (§8).

**Soğuk başlangıç CPU'su (Plan 4 Task 0, R31, P4-R46):** canlıda yeni bir izolatın ilk isteği 7–24 ms CPU harcadı (`GET /api/health` dağıtımdan hemen sonra 24 ms); sıcak istekler 0–1 ms. Cloudflare global kapsam değerlendirmesini isteğin 10 ms CPU'suna değil 1 sn'lik başlangıç sınırına sayar; bu yüzden ilk istekte yapılan her iş global kapsama alınır, MCP bağlayıcısı (zod araç şemaları, `preloadSchemas`) Plan 3'teki gibi izolat başlangıcında yüklü kalır (tembel yükleme maliyeti isteğin CPU'suna taşırdı; denendi ve geri alındı). `node worker/scripts/first-request.mjs` paketi Node V8'inde içe alır ve aynı süreçte `/api/health` ve `/api/tree`'ye art arda istek atar (ms CPU, 3–4 koşu):

| İstek | Önce | Sonra |
|---|---|---|
| `/api/health` ilk | 5,4–5,7 | 1,8–2,2 |
| `/api/health` ikinci / üçüncü | 0,2 / 0,2 | 0,2 / 0,1 |
| `/api/tree` ilk (kimliksiz) | 0,4 | 0,4–0,5 |

İlk isteğin fazlası Hono'nun yönlendirici eşleştiricisini ilk eşleşmede derlemesi (~1,5 ms) ve OAuth sağlayıcısının ilk kurulumu (~0,7 ms) idi; `index.ts` ikisini modül yüklenirken saf hesap olarak yapar (`app.router.match('GET', '/api/health')`, `providerFor` ile bir sağlayıcı kurulumu; 8 yuvadan birini tutar). Kalan ~1,5 ms Node'un undici `Request`/`Response` nesneleridir; workerd'de yerel. Global kapsamda `Response`, `fetch`, rastgelelik ya da zamanlayıcı yasaktır (workerd "Disallowed operation called within global scope" verir; `wrangler dev` ile doğrulandı), bu yüzden tam bir `app.fetch` ısıtması denenip bırakıldı. `node worker/scripts/startup-profile.mjs` üst düzey değerlendirmenin modül dökümünü verir: editör şeması ve dönüştürücü tabloları < 0,3 ms, MCP bağlayıcısı ~25 ms (Worker kodu ~30 ms, Node'un kendi yükleme ve ayrıştırması hariç); bunlar başlangıç sınırına sayılır ve 1 sn'nin çok altındadır. `worker/test/startup-cost.test.ts` ısıtmanın çalıştığını sabitler: içe almadan sonra Hono `SmartRouter.activeRouter` kurulu, sağlayıcı kurulmuş, MCP şemaları bir kez kurulmuş (workerd test havuzunda zamanlayıcı 1 ms çözünürlüklü ve CPU okunamaz). Canlı doğrulama Task 12'de: `wrangler tail` ile yeni izolatta `/api/health` ve `/api/tree` ilk istek ≤ 10 ms.

**Sayfa odası (`PageRoom`, Plan 3 Task 2; `worker/test/room.test.ts`, `meta.rows_written`):** bir D1 kopyası tek `UPDATE` (`content_json/md/text`, `search_body`; FTS tetikleyicisi dahil) **3 satır yazma**dır (sınır 12; bir veritabanı satırının kopyası `rows_version_au` tetikleyicisiyle **6**, ölçüldü Plan 4 Task 6); bir sürüm anlık görüntüsü (`history` satırı ve iki dizini) **+3**; ikisi ayrı D1 çağrılarıdır (başarısız bir kopya sürümleri engellemez). Başarısız bir kopya kendi durumudur (D1'e ulaşılamıyor; "çok büyük" uyarısı gösterilmez): kirli kalır ve alarm onu 30 sn'den başlayıp her hatada ikiye katlanan, en çok 15 dk'lık aralıklarla yazılana kadar yeniden dener (yeni düzenleme gerekmez; ilk hata günlüğe yazılır). Yalnız D1 satırı çok büyük diye reddederse kopya bir sonraki düzenlemeye kadar bırakılır ve "çok büyük" durumu kurulur. Başarısız bir sürüm anlık görüntüsü bir aralık (30 sn) sonra yeniden denenir, üst üste üçüncü hatada bırakılır. Kopya, içerik değiştiyse en çok 30 sn'de bir ve son istemci çıkınca yazılır; `changes` satırı ve `meta.seq` yazılmaz (§17). Oda durumu DO SQLite'ta 1 MiB'lık parçalardır: kayıt başına parça sayısı + 1 (`clock`) satır; ilk açılışta D1'den tohumlanan durum bir kez yazılır; her D1 kopyasından önce oda durumu DO'ya kaydedilir (DO her zaman D1'deki kadarını tutar). D1'deki içerik okunamazsa oda boş bir paragrafla, salt okunur ve "çok büyük" durumunda açılır, D1'e hiç yazmaz ve D1'i yeniden okumaz. Odanın belgesi bellekte en çok 8 MiB (kodlanmış Yjs durumu, `ROOM_MAX_DOC_BYTES`) tutar: bir yazarın onu bu sınırın üstüne çıkaracak güncellemesi uygulanmaz, o bağlantı ömrü boyunca salt okunur olur ve istemciye `too_large` ile `readonly` gider (DO belleği 128 MB; böyle bir sayfa uyanışta yine yüklenir ve sürüm geri yüklemesiyle düzeltilir). Kopyalanan sütunların (`content_json`, `content_md`, `content_text`, `search_body`) UTF-8 toplamı 1.800.000 baytı geçen (D1 satır başına 2.000.000 bayt sınırı) ya da okunamayan (aşırı derin) bir sayfanın D1 kopyası atlanır: D1'de sığan son sürüm kalır, editör "çok büyük" uyarısı gösterir.

**Oda bağlantısı (`GET /api/rooms/:id`, Plan 3 Task 3; `worker/test/rooms.test.ts`):** room upgrade: 2 D1 calls, rows read 10 (oturum 3 + `pageAccess` 7; sayfanın izin satırları ve kişinin teamspace sayısıyla büyür, sayfa sayısıyla büyümez). Açık bir bağlantının erişimi, son denetimden `ROOM_RECHECK_MS` (60 sn) geçtikten sonra yeniden okunur: bağlantının ilk mesajından önce ya da odadan ona içerik veya varlık (presence) gitmeden önce; denetim bitene kadar ona yayın yapılmaz, geçerse bekletilenler gönderilir, geçmezse 4403 ile kapatılır. Aynı anda eskiyen bütün bağlantılar tek D1 çağrısında denetlenir (`checkRoomAccessMany`, kimlik bilgisi başına 7 satır okuma, yazma yok); hiçbir şey değişmeyen boştaki bir oda D1 okumaz.

**Dosyalar (`/api/files`, Plan 3 Task 8; `worker/test/files.test.ts`):** yükleme 3 D1 çağrısı, 24 satır okuma (oturum, `pageAccess`, tek batch'te sınır denetimi + shard seçimi + `files` satırı + `meta.files_bytes` + `file_shards`); indirme 2 çağrı, 13 satır (oturum, `pageAccess` ile aynı batch'te `files` satırı). Baytlar Worker'da tutulmaz: istek gövdesi akış olarak `Files` DO'suna gider, DO 1 MiB'lık parçaları dolar dolmaz yazar (DO SQLite'ta dosya başına MB başına 1 satır yazma; boş dosya 1 boş parça). Worker CPU'su (`node worker/bench/mcp-cpu.mjs` düzeninde, DO çağrısı yerine akışı yalnız tutan bir taklit; akışın DO'ya aktarılması Workers'ta yerel kodda, Worker JS'inin dışında): 20 MB yükleme medyan 0,51 / p90 2,05 ms + 3 D1 gidiş-dönüşü ≈ 3,5 ms; 20 MB indirme medyan 0,09 ms + 2 ≈ 2,1 ms (ilk çağrıda JIT 10 ms). Toplam alan `FILES_TOTAL_BYTES` = 4 GiB, en çok 8 shard'a bölünmüş (F1, migration 0016): ücretsiz planda bir SQLite DO en çok 1 GB tutar (hesap toplamı 5 GB, odalarla ortak), dolu bir nesneye yazma SQLITE_FULL verir. Yükleme dosyayı D1'deki `file_shards.bytes`'a göre 900 MB'ın altında kalan ilk shard'a koyar (`files.shard`; shard 0 eski tek nesnedir, `idFromName('files')`, 0016'dan önce yüklenen her dosya orada kalır; shard n `idFromName('files-n')`); 8 shard da doluysa 4 GiB'a varılmasa da 413 `storage_full`. Bir nesne yine de dolu derse (SQLITE_FULL) yükleme ya da kopya geri alınır, 413 `storage_full` döner ve o shard dolu işaretlenir (`file_shards.full_bytes`, 0017): yüklemeler bir sonrakine gider; işaret kalıcıdır, günlük yeniden sayım onu ancak shard'ın gerçek toplamı dolduğu andakinin 100 MB (`FILES_FULL_MARGIN`) altına inince kaldırır. `POST /api/files/copy` kaynak shard'da yer varsa orada tek SQL ile kopyalar, yoksa baytları Worker'dan akışla yer olan ilk shard'a yazar; indirme, aralıklı indirme ve HEAD satırın shard'ını kullanır. 4 GiB'ın 5 GB'tan kalanı odalarındır; hesap toplamı ölçülmeli (go-live: DO depolama boyutu), dosya başına sınır `max_file_mb` (varsayılan 20, sahip 1–100 arası seçer; Cloudflare istek gövdesi sınırı 100 MB). Çöpten kalıcı silme aynı D1 batch'inde `files` satırlarını siler ve boyutlarını `files_bytes`'tan düşer; parçalar oda boşaltmasıyla birlikte (`drainRoomPurges`, çalıştırma başına kullanılmış her shard için 1 `Files` çağrısı) silinir. Günlük cron `files_bytes`'ı ve her shard'ın `file_shards.bytes`'ını `files` satırlarının `SUM(size)`'ından yeniden sayar (yalnız farklıysa 1 yazma; geri alması başarısız olmuş bir yüklemenin kayması en çok bir gün sürer).

**Kayıt seli (`/register`):** dinamik istemci kaydı oturumsuzdur ve her kayıt 1 KV yazmasıdır; sınırsız olsa biri günlük 1.000 KV yazmasını tüketip herkesin izin, kod değişimi ve yenilemesini o gün bozabilirdi. Önlem: sağlayıcıdan önce D1 sayacı (`register_quota`, UTC günü + anahtar, tek D1 çağrısında upsert): adres başına günde 10, toplam günde 100 kayıt (KV yazmasının en çok %10'u); fazlası `429` + `Retry-After` (gece yarısına kadar). Sınırı aşan adresin denemeleri toplam sayaca yazılmaz; çok adresli bir saldırı en kötü günde yeni bağlantıları durdurur, mevcut bağlantılar ve yenilemeler çalışmaya devam eder. Cron geçmiş günlerin sayaçlarını siler.

OAuth deposu (karar: KV `OAUTH_KV`, kütüphanenin istediği; ücretsiz KV günde 1.000 yazma, 1.000 silme, 1.000 listeleme, 100.000 okuma). Ölçülen (`worker/test/oauth.test.ts`): istemci kaydı 1 yazma; izin sayfası 1; "İzin ver" 1 yazma + 1 silme + 1 listeleme; kod değişimi 2 yazma (+ D1'de 1 `last_used_at` yazması); yenileme 2 yazma (+ D1'de 1); OAuth jetonlu `/mcp` çağrısı 1 okuma, `ern_` anahtarlı çağrı 0. Erişim jetonu 8 saat yaşar (iptal D1'den anında olduğu için kısa tutmaya gerek yok), izin 30 gün kullanılmazsa düşer. Tahmin (10 kişi + 4 AI bağlantısı): günde ~1 yenileme × 14 bağlantı = ~30 yazma, ara sıra yeni bağlantı ~5'er yazma; okuma ≤ AI çağrısı sayısı (~2.000). D1'de ek yazma: bağlantı başına dakikada en çok bir `last_used_at`.

Eski düzen (görünürken 2 sn'de bir yoklama, her yoklamada bütün izin tablosu ve sayfalar) günde ~144.000 istek ve yüz milyonlarca satır okuma demekti; iki sınırı da aşardı. Ağaç yenilemesi sayfa sayısıyla büyür: Notion taşımasından önce ağaç bölünür/sayfalanır (§17). Kenar çubuğu yoklamayla kalır: `Workspace` DO'su yalnız veritabanı değişikliklerini iter (P4-R5).

Aşımda o tür işlemler 03:00'e (TSİ) kadar hata verir; para kesilmez. Ayarlar › Çalışma alanı'nda (yalnız sahip) D1 ve dosya kullanım göstergesi, D1 %70'i geçince uyarı (F3).

**Sürüm anlık görüntüsü boyutu (F3, ölçüldü 2026-11-30; `worker/test/snapshot-size.test.ts`):** bir sürüm sayfanın bütün Yjs durumunun gzip'idir. Tipik sayfa (40 blok, iki kişinin dört oturumda 1–4 karakterlik parçalarla yazdığı ~6.500 karakter, silinip yeniden yazılan kısımlarla): ham durum 18 KB, **sürüm ~5,4 KB**. Büyük sayfa (D1 kopya sınırına yakın, 1,71 MB blok JSON'u): **sürüm ~230 KB**. Tahmin: 10 kişi, kişi başına günde ~6 sürüm, tipik sayfalarla ~0,3 MB/gün (~120 MB/yıl, satır ve dizin payı dahil değil); büyük sayfalarla yoğun çalışan bir ekip günde birkaç MB'a çıkabilir ve 350 MB'a aylar içinde varabilir: bu yüzden seyreltme yaşla değil boyutla tetiklenir. Gerçek değer go-live'da `SELECT SUM(bytes) FROM history` ile günlük izlenir.

**Veritabanı şeması (Plan 4 Task 5; `worker/test/databases.test.ts`, `meta.rows_written`):** bir şema değişikliği `Workspace` DO'sunda 2 D1 çağrısıdır (okuma batch'i + yazma batch'i). Değişen her veritabanı `databases.version`'ı bir kez ilerletir ve bir `schema` günlük satırı yazar. 500 satırlık bir veritabanında `change_type` (metin → sayı) **1.005 satır yazma** (500 satır + her satırın `pages_rows_dbv` dizin girdisi + veritabanı satırı, günlük satırı, `meta.seq`) ve 3.069 satır okumadır. DO toplu yazmada satırın `dbv`'sini aynı ifadede yeni sürüme koyar; `rows_version_au` tetikleyicisi bu yüzden çalışmaz ve sürüm 500 kez değil bir kez ilerler (P4-R19). Toplu güncelleme her JSON girdisi için satırı kimliğiyle bulur. `parent_id` dizinini kullanan plan, her satır için bütün JSON'u yürüyordu ve 251.507 satır okudu. Toplu `props` yazması ifade başına en çok 1,5 MB JSON'dur. DO'yu atlayan yazmalar tetikleyiciyi çalıştırır ve çalışan her tetikleyici 3 satır yazma ekler (`databases` satırı, satırın `dbv`'si, `pages_rows_dbv` girdisi). Ölçülen: bir satır gövdesinin D1 kopyası 6 (sayfanınki 3); 501 satırlı bir veritabanını çöpe atmak 3.513, geri yüklemek 3.514 satır yazma (satır başına ~7: `trashed_at` ve dizinleri, satır başına bir günlük satırı (satırlar için `row`), tetikleyici). DO'nun kendi eklediği satırlar `dbv`'yi kendisi koyar (`new.dbv = 0` koşulu), tetikleyiciyi çalıştırmaz; Plan 4 Task 6'dan beri `POST /api/pages` ile açılan tablo satırları da DO'dan geçer (Worker 0 satır yazar, sürüm bir kez ilerler).

**Veritabanı satırları (Plan 4 Task 6; `worker/test/quota.test.ts`, 500 satırlık fikstür, `meta.rows_read/rows_written` DO içinde ölçüldü):** satır yazmaları `Workspace` DO'sunda 2 D1 çağrısıdır (okuma batch'i: arayanın satırdaki seviyesi, başvurulan sayfalar, önbelleğin yetişmesi; yazma batch'i), DO'nun önbelleğinde olmayan bir veritabanı gerekirse 3. Yazma batch'inin ilk ifadesi izin kuralını taşır ve bir işaret (`databases.synced` içinde nonce) koyar; sonraki ifadeler yalnız işareti denetler.
- **Bir değer yazması** (sıcak önbellek): **66 satır okuma, 9 satır yazma**, 2 D1 çağrısı. Okumanın çoğu izin kuralıdır; iki kez değerlendirilir (okuma ve yazmanın koruması; üç teamspace'te üye bir sahip için ~16'şar satır), günlük satırı 13. Yazılanlar: satır ve `pages_rows_dbv` girdisi (4), veritabanı satırı, günlük satırı (dizini ve `sqlite_sequence` ile 3), `meta.seq`. Soğuk önbellekte (500 satır DO'ya okunur) 568 okuma, 3 çağrı. Planın hedefi 40 okumaydı; yazmanın izni SQL'de yeniden denetlemesi (kod tabanının kuralı) bunu aşar.
- **20 satır açmak** (`POST /api/databases/:id/rows`): Worker'da 2 D1 çağrısı (oturum, `pageAccess`) ve 1 DO çağrısı; DO'da 2 D1 çağrısı. Benzersiz kimlikler `next_unique_id`'den, beklenen değerle korunan aynı batch'te verilir; 20 eşzamanlı satır 1..20 alır.
- **Bir roll-up zinciri 500 satıra** (P4-R20): 520 satırda **532 satır yazma**, ~2.165 okuma, 2 D1 çağrısı. Yalnız hesaplanan değeri değişen her satır 1 satır yazmadır: `dbv` değişmez (DO önbelleğini kendisi günceller; `computed` tetikleyici sütunu değildir), böylece `pages_rows_dbv` girdisi yeniden yazılmaz. Sabit pay 12: yazılan satır ve dizin girdisi (4), iki veritabanının sürümü (2), `row` ve `computed` günlük satırları (dizin ve `sqlite_sequence` ile 5), `meta.seq`. Planın sınırı "≤ 500 + 5" idi; değişikliklerin dizini ve `sqlite_sequence` bunu 12'ye çıkarır. Yalnız hesaplanan sonuçlar veritabanı başına tek bir `computed` günlük satırı yazar.
- **500 satırlık bir veritabanını çöpe atmak** (DO'yu atlar, tetikleyici çalışır): **3.506 satır yazma**; **bir satır gövdesinin D1 kopyası 6**.
- **DO önbelleği belleği:** satır başına tahmin (`rowBytes`) `worker/bench/db-cache-memory.mjs` ile V8 yığınına göre ayarlandı (tipik bir görev satırı ~2.040 bayt; tahmin/yığın 1,00). Önbellek tahmini `MAX_CACHE_BYTES` (48 MB, ~24.500 böyle satır) aşınca o çağrının kullanmadığı, en uzun süredir kullanılmayan veritabanları çıkarılır; çıkarılan veritabanı gerektiğinde baştan okunur. DO'nun 128 MB'ının geri kalanı düzenli ifade önbelleği (en çok 6,5 MB), derlenmiş formüller, `touched` kümeleri (tahmine dahil değil) ve isteklerin işidir.

**Veritabanı motoru (Plan 4 Task 7; `worker/test/quota.test.ts`, aynı 500 satırlık fikstür, `meta.rows_read` DO içinde ölçüldü):** satır değerlerinin her okuması `Workspace` DO'sundan geçer; Worker erişimi denetler ve DO'nun JSON metnini ayrıştırmadan geçirir.
- **Sorgu** (`POST /api/databases/:id/query`, 100 satırlık sayfa): DO'da **soğuk 513 satır okuma** (500 satır, veritabanı, ilişki kenarları, hesap adları; 1 D1 çağrısı), **sıcak 5** (sürüm satırı ve veritabanı sayfası; değişen satır yoksa başka okuma yok; 1 çağrı); yazma yok. Worker'da 2 D1 çağrısı, 14 satır (oturum 3 + `pageAccess` 11) ve 1 DO çağrısı. Satırların kendi izni (veritabanınınkinden başka bir ACL) ya da ilişkili satırların izinleri varsa, o ACL'ler için okuyucunun seviyesi aynı batch'te `myAclsSql` ile bir kez okunur (bu fikstürde hiç yok). Boştaki `/api/changes` yoklaması sorgulardan sonra da **5** satırdır.
- **Satırın alanları** (`GET /api/pages/:id/properties`): Worker'da yalnız oturum; DO tek batch'te satırı kimliğiyle, önbelleğin yetişmesini ve satırın (ve ilişkili satırların) ACL'lerindeki seviyeyi okur. **`/api/resolve/:ref`**: 1 D1 çağrısı (önek dizini, sonra satırın numarası ve izin kuralı).
- **Canlı bildirimler:** her soket açılışı 1 Worker + 1 DO isteğidir (`pageAccess` ile 2 D1 çağrısı); bildirimler veri taşımaz, D1 okumaz; WebSocket iletileri 20:1 sayılır. Soketler en geç 1 saatte kapanır (`DB_LIVE_MAX_MS`), yeniden bağlanma bir sorgu daha demektir (≤ 100 satır).
- **Gizlenen değerler:** okuyucunun göremediği satırlar ne döner ne sayılır; ilişki değerleri yalnız görünen satırları ve `{ hidden: n }` taşır; göremediği bir satırı okuyan formül ya da roll-up o okuyucuya `restricted` döner. Bunun için DO her formül ve roll-up değerinin okuduğu satırları (`touched`) yalnız bellekte tutar; bu küme geçişlidir: başka bir satırın formülünü okuyan değer onun kümesini de taşır. Önbelleğe yeni okunan bir veritabanının satırları bir kez değerlendirilir, her değerin okuduğu satırlar ve hesaplanan değerler kaydedilir ve kümeler bunların geçişli birleşimi olarak kurulur (satırların okunma sırasından bağımsız; yalnız CPU, D1'e yazmaz). Bir yazmada değeri aynı kalıp kümesi değişen değer de değişmiş sayılır: onu okuyan satırlar yeniden değerlendirilir (P4-R62).
- **Yazmaların yanıtı** aynı kurala göre maskelenir. Gereken ACL seviyeleri yazmanın okuma batch'inde okunur (önbellekte bilinen ilişkiler ve okunan satırlar, yazmanın başvurduğu sayfaların kendi seviyeleri): sıcak önbellekte değer yazması **2 D1 çağrısı** kalır. Başka ACL'li satırlara bağlı bir satırda okuma `myAclsSql` kadar artar (ölçülen: 69 satır; aynı ACL'de 66). Önbellekte olmayan bir veritabanına dokunan soğuk yazmada en çok bir çağrı daha olabilir (soğuk yazma zaten 3 çağrıdır). Sıcak bir yazma da, nadiren, 3 çağrı olabilir: yazma bir formülü yazmadan önceki `touched` kümesinin göstermediği satırlara geçirirse (ör. bir dalın değişmesiyle iki ilişki uzaktaki başka ACL'li bir satırı okumaya başlarsa) bu satırların ACL'leri önceden bilinemez ve maskeleme onları bir çağrıyla daha okur; yanıt yine doğru maskelenir (Task 7 yeniden inceleme N1).
- **Okumanın yetişme yazmaları** (DO'yu atlayan bir yazmanın ardından sorguda hesaplanan değerler) günlüğe okuyanın değil `system`'in adıyla yazılır.
- **Yalnız satırı gören okuyucu** (`GET /api/pages/:id/properties`) veritabanının adını (`title: null`) ve göremediği veritabanlarına giden ilişkilerin hedefini ve karşı alanını (`target`, `partner`: null) almaz.

DO CPU'su (`node worker/bench/db-cpu.mjs`, `mcp-cpu.mjs` düzeni: gerçek paket Node V8'inde, D1 yerine node:sqlite, SQLite süresi çıkarılmış; `Workspace` sahte bir `ctx` ile doğrudan çağrılır; 3.000 satırlık "Görevler": durum, sayı, tarih, seçim, bir projeye ilişki, projenin bütçesinin roll-up'ı ve bir formül; 10 tekrar). DO bir istekte 22 sn CPU'ya kadar ölçüldü (§17), Worker'ın sınırı 10 ms:

| İstek | İlk (ms) | Medyan / p90 (ms) | D1 gidiş-dönüş | Hedef |
|---|---|---|---|---|
| DO: ilk yükleme (3.000 satırın formül ve roll-up'ı hesaplanıp yazılır) | 77,7 | — | 2 | — |
| DO: soğuk sorgu (filtre + 2 sıralama + durum gruplaması; satırlar okunur, `touched` kümeleri değerlendirilir) | 42,6 | 31,8 / 42,6 | 1 | — |
| DO: sıcak sorgu (aynı) | 17,8 | 6,9 / 17,8 | 1 | medyan ≤ 100 |
| DO: 3.000 satıra yayılan roll-up (projenin bütçesi yazılır) | 18,8 | 15,7 / 23,4 | 2 | — |
| DO: formül değişikliği, 3.000 satır yeniden hesaplanır | 12,0 | 14,6 / 18,2 | 4 | ≤ 2 sn |
| Worker: `POST …/query` (DO taklit, 100 satırlık hazır yanıt) | 2,3 | 0,7 / 1,8 | 2 | tahmin 2,7 ≤ 10 |

Zinciri ölçüm her koşuda doğrular: roll-up ve formül değişikliği 3.000 satırın 3.000'ine ulaşır. `touched` kümelerinin geçişli kuruluşundan sonra (P4-R62) yeniden ölçüldü, değişiklik gürültü içinde: soğuk sorgu medyanı 29,9 ms, sıcak 8,5, 3.000 satıra yayılan roll-up 14,1, formül değişikliği 11,8; Worker tahmini 2,1 ms. "SQLite" süresi (DO'da 0,1–7,7 ms) burada çıkarılmıştır; canlıda D1'de çalışır.

**Günlük cron'un alt istekleri (F5):** ücretsiz planda bir çağrı en çok 50 alt istek yapar ve D1 çağrıları da sayılır; bütün cron işleri tek çağrıyı paylaşır. Diğer işlerin D1 çağrıları en çok 10 (`CRON_D1_CALLS`; `worker/test/cron.test.ts` bir çalıştırmanın toplamını buna bağlar), oda boşaltmanın kendisi 2; oda boşaltma diğerlerinden sonra çalışır ve kalanı alır: kullanılan her `Files` shard'ı için 1 çağrı, gerisi oda başına 1 çağrı (tek shard'la 37 oda, 8 shard'la 30). Kalan kuyruk sonraki günlere kalır.

## 13. Yedek ve kurtarma

- D1 Time Travel: son 7 günün herhangi bir anına dönüş (ücretsiz).
- Gecelik dışa aktarma (JSON + markdown + dosyalar), sahibin indirebileceği bir arşiv; son 7 gece.
- Çöp kutusu 30 gün; sayfa geçmişi süresiz (§4).

## 14. Hata durumları

- WebSocket koparsa editör "yeniden bağlanıyor" gösterir, Yjs yerelde biriktirir ve bağlanınca birleştirir.
- Kota aşımı: üstte açık uyarı, salt okuma moduna geçiş; veri kaybı yok.
- MCP çakışması: `if_unchanged_since` ile açık hata ve güncel değer.
- Taşıma yarıda kalırsa kaldığı yerden devam eder (idempotent).

## 15. Test

- Birim: formül motoru (Notion sonuçlarıyla birebir), roll-up, filtre/sıralama, ilişki eşleme, yetkiler, MCP araçları, blok ↔ markdown.
- Uçtan uca: Playwright ile yerel `wrangler dev` (yerel D1/DO) üzerinde gerçek tıklamalar; iki tarayıcıyla birlikte düzenleme; Atlas UI kontrolünün benzeri (çakışma, konsol hatası, tıklanmayan öğe).
- Uygulama çapı arayüz taraması (Plan 1 Task 18): her ekran × açık/koyu × tr/en × üç pencere boyu; konsol hatası, kesilen/taşan metin, tıklanamayan düğme, kontrast (axe). Her plan kendi ekranlarını ekler.
- Chairman/Atlas birebir uyumluluk paketi: özel `chairman-atlas` reposunda; Atlas'ın ve `/chairman-memory`'nin kullandığı 6 veritabanı, alan/seçenek adları, ilişkiler, formül/roll-up sonuçları, görünümler ve değişiklik akışı ErNation'da aynen karşılanır. Plan 2'den itibaren her plan bunu geçer; Chairman şeması herkese açık ErNation reposuna girmez.
- Taşıma provası ve karşılaştırma raporu.
- Canlıda kota ve işlemci ölçümü (`wrangler tail`).

## 16. Aşamalar

- **Aşama 0 — denemeler:** (a) DO işlemci payı ücretsiz planda, (b) `y-partyserver` uyku + kalıcılık, (c) tarayıcıda PBKDF2 + sunucuda doğrulama işlemcisi, (d) BlockNote ↔ markdown gidiş-dönüş. Sonuçlar bu spec'i günceller.
- **Aşama 1 — Notion'u bırakma sürümü:** ekibin Notion'da kullandığı her şey ve Notion'un çekirdeği: giriş/davet, roller, teamspace'ler, özel sayfalar, Paylaş menüsü ve izin seviyeleri, misafirler, Notion görünümlü kenar çubuğu ve sekmeler, canlı editör (sütunlar dahil), sürüm geçmişi ve geri yükleme, tablo/pano/liste/grafik/form ve bağlı görünümler, bütün alan türleri, Formüller 2.0, bütün roll-up fonksiyonları, ilişkiler, alt öğeler, şablonlar, yorum/bahsetme/Gelen Kutusu, arama, geri bağlantılar, Markdown/CSV içe-dışa aktarma, MCP, Atlas bağlantısı, masaüstü + güncelleyici, yedek, taşıma + rapor. Plan 1–9.
- **Plan sırası (2026-11-30 güncellemesi):** 1 Temel (bitti) → 2 Erişim ve masaüstü (kayıt + onay, gizlilik/koşullar sayfaları ve Google'ın yayına alınması, uygulama ikonu, Mac/Windows uygulaması + güncelleyici + GitHub Releases) → 3 Editör ve birlikte düzenleme (sayfa içeriği, bloklar, sütunlar, sürüm geçmişi) → 4 Veritabanı motoru (alan türleri, ilişkiler, roll-up, Formüller 2.0) → 5 Görünümler (tablo, pano, liste, grafik, form, bağlı görünümler) → 6 Yorumlar, bahsetme, Gelen Kutusu, arama, geri bağlantılar, şablonlar, içe-dışa aktarma → 7 Atlas + `/chairman-memory` → 8 Notion'dan taşıma → 9 Yedek. Editör veritabanından önce gelir: ekip en çok sayfa yazar, satır sayfaları da aynı editörü kullanır.
- **Aşama 2 — Notion'un geri kalanı (AI ve üçüncü taraf hizmetler hariç):** takvim, zaman çizelgesi (bağımlılıklarla), galeri, harita, akış ve pano görünümleri; senkron bloklar; butonlar ve veritabanı otomasyonları; tekrarlayan şablonlar; web'de yayınlama; çevrimdışı düzenleme; sayfa analitiği; izin grupları; önerilen düzenlemeler; hatırlatıcılar; geniş gömme desteği; HTML/PDF dışa aktarma. Plan 10 ve sonrası; ayrıntı özellik listesinde.

## 17. Açık riskler

- Durable Object işlemci payı (ölçüldü, 2026-11-29): ücretsiz planda SQLite destekli DO bir istekte 22 sn işlemciye kadar `ok` döndü, 32,5 sn'de `exceededCpu` ("Durable Object exceeded its CPU time limit and was reset."). 500 ms ve 5 sn üç kez `ok`. Karar: formül ve roll-up sonuçları sunucuda Durable Object'te hesaplanır; yedek plan (istemcide sayfa sayfa hesap) gerekmez. Ayrıntı: `spikes/do-cpu/README.md`.
- BlockNote'un Notion'a "benzerliği" birebir değildir; Notion'un ölçüleri ve paletiyle kendi temamız yazılır, eksik bloklar (sütun dışında) özel blok olarak eklenir. Yazı, renk paleti ve kabuk ölçüleri gerçek bir Notion sayfasında ölçüldü (özellik listesi §3); görünüm ayrıntıları (tablo, pano, menüler) ilgili planda aynı yolla ölçülür.
- Kenar çubuğu ağacı tek yanıt (`/api/tree`): görünen her sayfa her yenilemede yeniden okunur ve gönderilir. D1 tek bir değeri ~2 MB ile sınırlar (D1'in kurduğu JSON metni de tek değerdir), bu da birkaç bin sayfa demektir. Notion taşımasından (Plan 8) önce ağaç bölünür ya da sayfalanır (ör. teamspace başına, açılan dallar sonradan) ve istemci değişikliklerde yalnız değişen sayfaları alır. Tablo satırları (`kind = 'row'`) ağaçta değildir (Plan 1); Satırların alt sayfaları kenar çubuğunda görünmez (satırlar gibi); satırın sayfasından açılır, yol satırdan geçer (Plan 4, P4-R35). Plan 3'te sayfa içeriği kaydı ağacı değiştiren bir günlük satırı yazmaz (ağaç yenilemesini tetiklemez); yalnız başlık, simge, konum, izin gibi ağaçta görünen alanlar tetikler.
- Notion'daki formül ifadeleri API ile okunamayabilir; taşımada elle aktarılır, sonuçlar karşılaştırma raporuyla doğrulanır.
- İmzasız masaüstü uygulaması ilk açılışta işletim sistemi uyarısı verir.
