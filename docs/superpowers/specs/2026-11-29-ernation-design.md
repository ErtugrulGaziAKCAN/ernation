# ErNation — tasarım (spec)

Tarih: 2026-11-29 · Durum: onay bekliyor · Sahip: Ertuğrul Gazi

## 1. Amaç

ErNation, ekibin Notion yerine kullanacağı **ücretsiz, yalnız ekibe açık, ticari olmayan** bir çalışma alanıdır. Notion'un ekibin kullandığı her şeyini Notion'a benzeyen bir arayüzle sunar: sayfa ağacı, blok editörü, alan türleriyle tablolar, ilişkiler, formüller, görünümler, aynı anda birlikte düzenleme, yorumlar ve bahsetmeler, sekmeler. Web'de ve Mac/Windows uygulaması olarak çalışır; uygulama repo güncellendikçe kendini günceller.

Neden: Notion'un ücretsiz takım planı mevcut içerik boyutunu (~4.900 tablo satırı + sayfalar) taşımıyor, ekip Pro'ya mecbur kalıyor.

### Başarı ölçütleri

1. Ekip ve AI ajanları Notion'u tamamen bırakır; Notion aboneliği kapatılır.
2. Notion'daki bütün içerik kimlikleri korunarak taşınır; karşılaştırma raporu fark göstermez (satır sayıları, alan değerleri, formül sonuçları).
3. Chairman Atlas veriyi ErNation'dan okur; `/chairman-memory` aynı akışla ErNation MCP'si üzerinden çalışır.
4. Aylık maliyet 0; hiçbir hizmete kart girilmez.
5. 10 kişi + 3–4 AI ajanı tam gün çalışırken Cloudflare ücretsiz plan kotalarının en fazla ~%30'u kullanılır.

### Kapsam dışı

AI sohbeti; herkese açık sayfa yayınlama; entegrasyon mağazası; e-posta bildirimleri (domain gerektirir); kod imzalama (ücretli); birden çok çalışma alanı.

## 2. Kararlar ve gerekçeleri

| Karar | Gerekçe |
|---|---|
| Kendi uygulamamız, Cloudflare Workers ücretsiz planında | Atlas'ta kanıtlanmış altyapı; kotası ölçülü, aşımda para kesmez, 30 gün durdurmaz. Hazır açık kaynak (AFFiNE) sürekli açık sunucu ister (Oracle, kart); Supabase ücretsizde 5 GB/ay çıkış sınırı ve 1 hafta hareketsizlikte duraklatma var. |
| Kendi girişimiz (Google OAuth + davetli e-posta/şifre) | Cloudflare Access ücretsiz olsa da kart istiyor ve Worker düzeyindeki Access WebSocket'leri engelliyor (birlikte düzenleme bozulur). E-posta doğrulaması yok: domain ve e-posta servisi gerekmesin. |
| Dosyalar Durable Object depolamasında | R2 kart istiyor. DO SQLite depolaması hesap başına 5 GB, nesne başına 1 GB. |
| Editör: BlockNote çekirdeği (MPL-2.0) | Notion tarzı blok editörü; Yjs birlikte düzenleme ve yorumlar çekirdekte. GPL/ticari "XL" paketleri (çoklu sütun, PDF) kullanılmaz. |
| Birlikte düzenleme: Yjs + `y-partyserver` (Cloudflare) | DO üzerinde uyku destekli Yjs sunucusu; Cloudflare'in kendi deposunda bakılıyor. |
| MCP: `agents` paketinin `createMcpHandler`'ı (Streamable HTTP, durumsuz) | Resmî yol; DO gerektirmez. Claude Code, Codex ve Cursor başlıkla (Bearer) bağlanabiliyor. |
| Repo herkese açık (`ErtugrulGaziAKCAN/ernation`) | Veri ve anahtar repoda yok. GitHub Actions sınırsız/ücretsiz (macOS dahil), uygulama güncellemesi GitHub oturumu istemez. |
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
                 │ DO "Files": görseller ve ekler (1 MB parçalar)               │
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

- `users(id, email UNIQUE, name, avatar, role: owner|member|guest, google_sub, pw_salt, pw_hash, created_at, disabled_at)`
- `invites(token_hash, email, role, created_by, expires_at, used_at)`
- `sessions(token_hash, user_id, created_at, expires_at, last_seen_at, client: web|desktop)`
- `api_tokens(token_hash, user_id, label, created_at, last_used_at, revoked_at)` — AI ajanları ve araçlar için
- `pages(id UUID, parent_id, parent_kind: workspace|page|database, kind: page|database|row, title, icon, cover, position (kesirli sıra), props JSON (yalnız satırlar), computed JSON (formül/roll-up sonuçları), content_md, content_text, created_by, created_at, edited_by, edited_at, trashed_at, seq)`
- `databases(page_id, schema JSON, views JSON, next_unique_id)`
  - Alan türleri: title, rich_text, number, select, multi_select, status (gruplarıyla), checkbox, date (aralık ve saat), url, email, phone, people, files, relation (iki yönlü, eş alan kimliği), rollup, formula, unique_id (önek + sayaç), created_time, created_by, last_edited_time, last_edited_by.
  - Görünüm: `{ id, name, type: table|board|list, filter, sorts, group_by, hidden, widths, order }`.
- `comments(id, page_id, thread_id, block_id?, author_id, body (zengin metin), created_at, edited_at, resolved_at)`
- `notifications(id, user_id, kind: mention|comment|reply, page_id, comment_id?, actor_id, created_at, read_at)`
- `changes(seq PK, page_id, kind, actor_id, at)` — Atlas ve açık istemciler için değişiklik günlüğü (Atlas'taki `/api/changes` düzeninin aynısı)
- `history(page_id, at, actor_id, snapshot)` — 30 gün; sayfa başına en fazla 10 dakikada bir
- `pages_fts` (FTS5: title + content_text)
- `files(id, page_id, name, mime, size, chunks, created_by, created_at)`

İlkeler:
- **Kimlikler UUID**dir; Notion'dan gelenler aynen korunur.
- İlişki değişikliği her iki taraftaki `props`'u aynı işlemde günceller (Workspace DO).
- Formül ve roll-up sonuçları yazma anında `computed`'a yazılır; bağımlı satırlar (ilişki üzerinden) yeniden hesaplanır. Saate bağlı formüller (`now()`) istemcide okuma anında da hesaplanır.
- Silme önce çöp kutusuna (30 gün), sonra kalıcı.
- Her D1 çağrısı Worker'a ~1 ms işlemci tutar (Atlas'ta ölçüldü): istekler batch ile tek çağrıda yapılır.

## 5. Formül motoru (`shared/formula`)

Notion formül dilinin ekipte kullanılan alt kümesi; formül metinleri Notion'dan aynen kopyalanır.

- Sözdizimi: sabitler, `prop("…")`, `let(...)`, `if`, `and/or/not`, `== != < <= > >=`, `+ - * /`, metot zinciri (`.filter(current…)`, `.length()`, `.map`, `.includes`, `.join`).
- Fonksiyonlar: `round, floor, ceil, abs, min, max, format, toNumber, repeat, concat, length, contains, replace, empty, now, dateBetween, dateAdd, formatDate, style` (renk ve kalın/italik çıktısı).
- Roll-up fonksiyonları: count, count_values, checked, unchecked, percent_checked, sum, average, min, max, show_original.
- Bilinmeyen fonksiyon hatası hücrede gösterilir, uygulama çökmez.
- Kabul: taşımadaki her satır için Notion'un hesapladığı formül/roll-up değeri ile motorun sonucu aynı olmalı (karşılaştırma raporu).

## 6. Arayüz

- **Kenar çubuğu:** arama (⌘K), Gelen Kutusu, Ayarlar, Favoriler, sayfa ağacı (sürükle-bırak, "+" alt sayfa, sağ tık menüsü), Çöp kutusu; genişlik ayarı, daraltma.
- **Sekmeler:** üst şerit; ⌘T, ⌘W, orta tık yeni sekme, sekmeler kalıcı. Web ve masaüstünde aynı.
- **Sayfa:** kapak, simge, başlık, BlockNote editörü: `/` menüsü, başlıklar, listeler, yapılacaklar, toggle, alıntı, callout, kod (renklendirme), tablo, görsel/dosya, ayraç; `@` kişi/sayfa/tarih; `[[` sayfa bağlantısı; Markdown kısayolları; canlı imleçler; metin parçasına yorum.
- **Veritabanı:** görünüm sekmeleri (tablo/pano/liste), filtre, sıralama, gruplama, alan menüsü (tür değiştirme, seçenek renkleri), hücrede düzenleme, alt satır toplamları, sanal kaydırma (3.000+ satır), satırı yan panelde veya tam sayfa açma.
- **Gelen Kutusu:** bahsetmeler, yorumlar, yanıtlar; okunmadı işareti.
- **Ayarlar:** profil, tema (açık/koyu/sistem), erişim anahtarları (oluştur/iptal), üyeler ve davetler (yalnız sahip), dışa aktarma.
- Türkçe arayüz; metinler tek dosyada (ileride İngilizce).

## 7. Giriş ve yetki

- Davet: sahip e-posta ve rol girer, tek kullanımlık davet bağlantısı oluşur (7 gün).
- **Google ile giriş:** Google OAuth istemcisi (ücretsiz, kart yok); e-posta davetle eşleşmeli.
- **E-posta + şifre:** tarayıcı şifreden PBKDF2 özeti üretir (yüksek tur sayısı, kullanıcıya özel tuz), sunucu bunun SHA-256 özetini saklar; sunucu işlemcisi 10 ms sınırında kalır. Şifre sıfırlama: sahibin verdiği tek kullanımlık bağlantı.
- Oturum: `HttpOnly; Secure; SameSite=Lax` çerez, 30 gün kayar süre; masaüstü aynı çerezi kullanır.
- Roller: sahip (her şey), üye (okur/yazar), misafir (yalnız okur). Sayfa bazında izin Aşama 2.
- Erişim anahtarı: `Authorization: Bearer ern_…`; yalnız özeti saklanır; son kullanım zamanı görünür; iptal anında geçerli.
- İstek sınırı: kullanıcı/anahtar başına dakikada sınır; giriş denemelerinde artan bekleme.

## 8. AI ajanları (MCP) ve Atlas

- `/mcp` araçları (Notion MCP karşılıkları): `search`, `fetch` (sayfa veya veritabanı → markdown + alanlar), `query` (filtre/sıralama/sayfalama), `create-pages`, `update-page` (alanlar; içerik değiştir/ekle), `move-pages`, `create-comment`, `get-comments`, `list-users`, `get-self`.
- `update-page` isteğe bağlı `if_unchanged_since` alır; çakışmada güncel hâli ve hata döner (kayıp güncelleme olmaz).
- Değişiklik kaydında yapanın adı ve anahtar etiketi görünür ("Claude @ Ertuğrul'un Mac'i").
- Atlas: `server/sync.js` Notion yerine ErNation `/api/changes` + satır uçlarını okur (aynı Cloudflare hesabı; servis bağı veya anahtar). Atlas arayüzü ve uygulaması değişmez.
- `/chairman-memory` komutu ve Atlas kurulum rehberi ErNation'a göre güncellenir; Notion'daki kurallar sayfası ErNation'a taşınır.

## 9. Birlikte düzenleme ve canlı güncelleme

- Sayfa açılınca istemci `PageRoom` DO'suna WebSocket ile bağlanır (`y-partyserver`); DO uyku modunu kullanır.
- DO Yjs güncellemelerini birleştirir; değişiklik varsa 30 sn'de bir ve son istemci çıkınca D1'e `content_md/content_text` ve kendi depolamasına Yjs durumu yazar.
- Tablo satırı değişiklikleri `Workspace` DO üzerinden açık istemcilere yayınlanır; bağlantı koparsa istemci `/api/changes?since=N` ile açığı kapatır.
- MCP ile yapılan içerik değişiklikleri açık bir oda varsa odaya Yjs güncellemesi olarak uygulanır, yoksa doğrudan kaydedilir.

## 10. Masaüstü uygulaması

- Electron kabuğu; arayüzü `https://ernation.chairman-atlas.workers.dev` adresinden yükler. Yerel önbellek: son açılan sayfalar çevrimdışıyken okunabilir, düzenleme çevrimiçi (Aşama 2: çevrimdışı düzenleme).
- Kabuk güncellemesi: GitHub sürümlerinden (herkese açık repo, oturum gerekmez) arka planda indirme, SHA-256 doğrulama, "Yeniden başlat ve güncelle". Atlas'taki güncelleyici temel alınır.
- Paketler: macOS universal zip, Windows NSIS + zip; GitHub Actions'ta her `main` push'unda (masaüstü dosyaları değiştiyse) sürüm.
- İmzasız: ilk açılışta macOS "sağ tık › Aç", Windows "Yine de çalıştır".

## 11. Taşıma (`tools/migrate`)

1. Notion anahtarıyla sayfa ağacı, veritabanı şemaları (görünümler dahil, API'nin verdiği kadarıyla), satırlar, sayfa blokları, yorumlar, dosyalar okunur (hız sınırına uyarak).
2. Bloklar BlockNote yapısına, metin içi Notion bağlantıları ErNation adreslerine çevrilir; kimlikler korunur.
3. Kişi alanları e-postayla davet edilen kullanıcılara eşlenir; eşleşmeyenler raporlanır.
4. Hedefe yükleme `/api/import` ucuyla (yalnız sahip, bir kez) yapılır.
5. **Karşılaştırma raporu:** her tabloda satır sayısı, her alan için değer eşitliği, her formül/roll-up için Notion sonucu = motor sonucu, sayfa metinlerinin karakter sayısı. Fark sıfır olmadan Notion bırakılmaz.
6. Prova: önce ayrı bir test D1'ine taşınır, rapor incelenir, sonra canlıya.

## 12. Kotalar (Cloudflare ücretsiz)

| Kaynak | Sınır | Tahmin (10 kişi + 4 AI, 8 saat) |
|---|---|---|
| Worker + DO istekleri | 100.000/gün | ~25.000 (WebSocket mesajı 20:1 sayılır) |
| D1 satır okuma | 5.000.000/gün | ~300.000 |
| D1 satır yazma | 100.000/gün | ~15.000 (canlı kayıt 30 sn'de bir, yalnız değişince) |
| DO SQLite yazma | 100.000/gün | ~10.000 |
| Depolama | D1 5 GB, DO 5 GB | < 1 GB |
| Worker CPU | 10 ms/istek | batch'li D1, hazır JSON metni, istemcide KDF |

Aşımda o tür işlemler 03:00'e (TSİ) kadar hata verir; para kesilmez. Ayarlar'da kullanım göstergesi, %70'te uyarı.

## 13. Yedek ve kurtarma

- D1 Time Travel: son 7 günün herhangi bir anına dönüş (ücretsiz).
- Gecelik dışa aktarma (JSON + markdown + dosyalar), sahibin indirebileceği bir arşiv; son 7 gece.
- Çöp kutusu 30 gün, sayfa geçmişi 30 gün.

## 14. Hata durumları

- WebSocket koparsa editör "yeniden bağlanıyor" gösterir, Yjs yerelde biriktirir ve bağlanınca birleştirir.
- Kota aşımı: üstte açık uyarı, salt okuma moduna geçiş; veri kaybı yok.
- MCP çakışması: `if_unchanged_since` ile açık hata ve güncel değer.
- Taşıma yarıda kalırsa kaldığı yerden devam eder (idempotent).

## 15. Test

- Birim: formül motoru (Notion sonuçlarıyla birebir), roll-up, filtre/sıralama, ilişki eşleme, yetkiler, MCP araçları, blok ↔ markdown.
- Uçtan uca: Playwright ile yerel `wrangler dev` (yerel D1/DO) üzerinde gerçek tıklamalar; iki tarayıcıyla birlikte düzenleme; Atlas UI kontrolünün benzeri (çakışma, konsol hatası, tıklanmayan öğe).
- Taşıma provası ve karşılaştırma raporu.
- Canlıda kota ve işlemci ölçümü (`wrangler tail`).

## 16. Aşamalar

- **Aşama 0 — denemeler:** (a) DO işlemci payı ücretsiz planda, (b) `y-partyserver` uyku + kalıcılık, (c) tarayıcıda PBKDF2 + sunucuda doğrulama işlemcisi, (d) BlockNote ↔ markdown gidiş-dönüş. Sonuçlar bu spec'i günceller.
- **Aşama 1 — Notion'u bırakma sürümü:** giriş/davet, kenar çubuğu, sayfa ağacı, sekmeler, canlı editör, tablo/pano/liste, bütün alan türleri, formüller, roll-up, ilişkiler, yorum/bahsetme/Gelen Kutusu, arama, MCP, Atlas bağlantısı, masaüstü + güncelleyici, yedek, taşıma + rapor.
- **Aşama 2:** sayfa içine gömülü tablo görünümleri, takvim ve galeri, sayfa bazında izin, geçmiş geri alma arayüzü, çevrimdışı düzenleme, sütunlu düzen.

## 17. Açık riskler

- Durable Object'lerin ücretsiz planda 30 sn işlemci payı belgelerde kesin değil. Yoksa formül sonuçları sunucuda saklanmaz; istemcide ve MCP sorgularında sayfa sayfa hesaplanır (Aşama 0a karar verir).
- BlockNote'un Notion'a "benzerliği" birebir değildir; görsel olarak Notion'a yakın bir tema yazılır.
- İmzasız masaüstü uygulaması ilk açılışta işletim sistemi uyarısı verir.
