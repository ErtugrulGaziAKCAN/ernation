# ErNation kurulumu (canlı yayın)

Bu rehber ErNation'ı Cloudflare'in ücretsiz planında `https://ernation.chairman-atlas.workers.dev` adresinde yayına alır ve `main` dalına her push'ta kendiliğinden dağıtır (Plan 1 Task 14). Hiçbir adımda kart girilmez.

Repo herkese açıktır: aşağıdaki gizli değerler (Google istemci sırrı, kurulum anahtarı, Cloudflare anahtarları) yalnız sizin terminalinize ve Cloudflare/Google panellerine yazılır; sohbete, repoya, commit'e ya da bir dosyaya yazılmaz.

## 0. Ön koşullar

- Node 22 (`.nvmrc`), repo kökünde `npm ci`.
- Cloudflare hesabı (`chairman-atlas`), bir kez `npx wrangler login`.
- Google Cloud projesi (Google ile giriş için).
- GitHub CLI (`gh auth login`), dal koruması için.

## 1. D1 veritabanı

```sh
npx wrangler d1 create ernation
```

Çıktıdaki `database_id` değerini `worker/wrangler.jsonc` içindeki `d1_databases[0].database_id` alanına yazın (gizli değildir, commit'lenir). Sonra göçleri uygulayın:

```sh
npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc
```

**Göç sırası (P7-R113):** göçler numaralıdır ama canlıya planların çıkış sırasıyla girer. Plan 7 (0028–0032, 0037, 0038) Plan 8'den (0033–0035) önce çıkar, bu yüzden canlı D1 0033–0035'i 0037 ve 0038'den **sonra** uygular; yeni bir veritabanı (CI, testler, `wrangler dev`) ise numara sırasıyla. Bu güvenlidir: `d1 migrations apply`, `d1_migrations` tablosunda kaydı olmayan dosyaları ada göre sıralayıp uygular, aradaki boşluğa ya da daha yüksek numaralı bir dosyanın önceden uygulanmış olmasına bakmaz. 0033–0035 yalnız yeni tablolar (`import_runs`, `import_keys`, `import_items`, `import_files`), `users`'a sütunlar ve `pages.import_run` ekler; 0037–0038 yalnız `databases`'e sütunlar (`description`, `parent_block`), `databases_unplaced` dizinini ve bir `meta` satırını (`workspace_id`). İki küme birbirinin oluşturduğu hiçbir şeyi okumaz ya da değiştirmez, dolayısıyla iki sırada da aynı şema çıkar. Kural: bir göç, kendinden yüksek numaralı bir kardeşine dayanamaz (`AGENTS.md`, `worker/migrations` satırı); dayanması gerekirse yeni ve en yüksek numarayı alır.

## 1b. OAuth deposu (AI bağlayıcısı)

AI uygulamalarının "İzin ver" ile bağlanması (docs/AI-KULLANIM.md) OAuth kayıtlarını ücretsiz bir KV deposunda tutar:

```sh
npx wrangler kv namespace create OAUTH_KV --config worker/wrangler.jsonc
```

Çıktıdaki `id` değerini `worker/wrangler.jsonc` içindeki `kv_namespaces[0].id` alanına yazın (gizli değildir, commit'lenir).

## 2. Google ile giriş

Google Cloud Console › APIs & Services:

1. **OAuth consent screen** (izin ekranı): User type **External**, uygulama adı `ErNation`, destek e-postası sizin adresiniz. Kapsamlar yalnız `openid`, `email`, `profile`: bunlar hassas değildir, Google doğrulaması gerekmez.
2. İzin ekranını **yayınlayın** ("Publish app", durum "In production"). Yayınlamazsanız ekran "Testing" durumunda kalır ve yalnız **Test users** listesine eklenen hesaplar giriş yapabilir; o durumda her ekip üyesini oraya ekleyin. İzin ekranının açık olması kimseye erişim vermez: davetsiz biri ErNation'da yalnız onay bekleyen bir katılma isteği açabilir.
3. **Credentials › Create credentials › OAuth client ID**: tür **Web application**, Authorized redirect URI:
   `https://ernation.chairman-atlas.workers.dev/auth/google/callback`

**Hedef durum: yayınlanmış izin ekranı.** Canlıya geçişte proje sahibi izin ekranını yayınlar ("Publish app", durum "In production"); o zamana kadar ekran "Testing"dedir. Adımlar: izin ekranının **Branding** sayfasına aşağıdaki alanları girin, kaydedin, sonra **Audience › Publish app** deyin. Ana sayfa JavaScript'siz de gizlilik ve koşullar bağlantılarını gösterir (Google'ın ana sayfa denetimi). Alanlar:

| Alan | Değer |
|---|---|
| Uygulama ana sayfası | `https://ernation.chairman-atlas.workers.dev` |
| Gizlilik politikası | `https://ernation.chairman-atlas.workers.dev/gizlilik` |
| Hizmet koşulları | `https://ernation.chairman-atlas.workers.dev/kosullar` |
| Authorized domains | `chairman-atlas.workers.dev` |

**Kayıt ve onay:** yeni biri Google ile ya da e-posta + parolayla kayıt olur; hesap **bekleyen** durumda açılır ve çalışma alanını göremez. Sahip ya da üyelik yöneticisi **Ayarlar › Kişiler › Katılma istekleri** bölümünden isteği rolüyle (üye ya da misafir; sahip rolünü yalnız sahip verir) onaylar ya da reddeder. Sahip kayıtları **Ayarlar › Çalışma alanı** bölümünden kapatabilir; kapalıyken yalnız davetliler girer. Bir IP adresinden günde en çok 5 kayıt yapılabilir, en çok 50 istek aynı anda beklemede olur, 30 gün onaylanmayan istek silinir. Daveti olan biri Google ile girerse davet uygulanır; şifreyle katılacaksa davet bağlantısını kullanır (kayıt formu onu oraya yönlendirir). İlk sahip kurulum davetini kullanana kadar kayıt kapalıdır.

## 3. Gizli değerler (Worker secrets)

Değerleri komut sorduğunda kendi terminalinize yapıştırın:

```sh
npx wrangler secret put GOOGLE_CLIENT_ID --config worker/wrangler.jsonc
npx wrangler secret put GOOGLE_CLIENT_SECRET --config worker/wrangler.jsonc
npx wrangler secret put BOOTSTRAP_SECRET --config worker/wrangler.jsonc   # uzun, rastgele bir değer; yalnız ilk sahip daveti için
npx wrangler secret put FILE_URL_SECRET --config worker/wrangler.jsonc    # en az 32 karakter, rastgele; imzalı dosya adreslerinin anahtarı
```

`FILE_URL_SECRET`, AI araçlarının ve `/v1`'in verdiği bir saatlik imzalı dosya adreslerini (`/api/files/…?exp=…&sig=…`, kimliksiz indirilebilir) imzalar. **Plan 7'yi canlıya almadan önce tanımlayın** ve `npx wrangler secret list --config worker/wrangler.jsonc` ile denetleyin. Tanımlı değilken (ya da 32 karakterden kısayken) üretim adresi imzalı adres vermez ve hiçbirini kabul etmez: `get-file-download-urls` ve `create-attachment` 503 `file_urls_unavailable` döner; `/v1` yanıtları yine gelir ama her dosya nesnesi `{"type": "file", "file": null, "ernation_error": "file_urls_unavailable"}` olur, MCP SQL kipi dosya adreslerini imzasız verir (günlükte `FILE_URL_SECRET_MISSING`). Yalnız geliştirme adresleri (`localhost`, `*.localhost`, `*.test`) depodaki geliştirme anahtarını kullanır. Değeri değiştirmek verilmiş bütün imzalı adresleri hemen geçersiz kılar.

## 4. İlk dağıtım ve çalışma alanı sahibi

```sh
npx wrangler deploy --config worker/wrangler.sql.jsonc   # önce: ernation-sql (MCP SQL kipinin SqlRunner'ı)
npx wrangler deploy --config worker/wrangler.jsonc       # sonra: ernation
```

Bu iki komut ilk kurulumda (ya da elle dağıtımda) kendi terminalinizde çalışır; sonraki dağıtımları iki ayrı Workers Builds projesi yapar (§5).

**Sıra önemlidir:** MCP `query` kipinin `sql`'i ayrı bir Worker'da, `ernation-sql`'de çalışır (`worker/wrangler.sql.jsonc`, `worker/src/sql/`; P7-R110: sql.js'in belleği ve işlemcisi `Workspace` DO'suyla aynı yalıtıma hiç düşmez). Ana Worker onu `SQL_RUNNER` adıyla `script_name: "ernation-sql"` üzerinden bağlar; var olmayan bir betiğin sınıfına bağlama reddedileceği için önce `ernation-sql`, sonra `ernation` dağıtılır (`npm run deploy` ikisini bu sırayla yapar). `ernation-sql`'in genel adresi yoktur (`workers_dev` ve önizlemeler kapalı); kendi Durable Object göçü vardır (`worker/wrangler.sql.jsonc` › `migrations`, etiket `v1`: `SqlRunner`, SQLite tabanlı, depoya hiç yazmaz) ve sırrı yoktur. Yerelde ikisi birlikte: `npm run dev` (`wrangler dev -c worker/wrangler.jsonc -c worker/wrangler.sql.jsonc`). SQL kipinin dosyaları (`worker/src/sql/metered.wasm`, `glue.js`, `progress.wasm`, `function.wasm`) sabitlenmiş sql.js'ten `node worker/scripts/sql-meter.mjs` ile üretilir ve depoya işlenir; derleme adımı gerekmez.

Dağıtım Durable Object göçlerini (`worker/wrangler.jsonc` › `migrations`; etiket `v1`: `PageRoom` sayfa odaları ve `Files` dosya deposu; etiket `v2`: `Workspace` veritabanı nesnesi; hepsi SQLite tabanlı) kendisi uygular; ayrı bir komut gerekmez. **Geri alma:** bir DO göç etiketi uygulandıktan sonra o etiketten önceki bir Worker sürümüne dönülemez (Cloudflare izin vermez). Sorunlu bir dağıtımı düzeltmenin yolu, `v2` girdisini koruyan düzeltilmiş bir sürümü yeniden dağıtmaktır. D1 verisi için son çare D1 Time Travel'dır (`npx wrangler d1 time-travel restore ernation --timestamp …`); o andan sonraki bütün yazmalar kaybolur, bu yüzden yalnız veri bozulmasında kullanılır. **Her D1 geri yüklemesinden hemen sonra değişiklik günlüğünün dönemini değiştirin** (P7-R108): istemciler (web kenar çubuğu, Atlas'ın aynası) imleçlerini günlük sırasıyla tutar ve geri sarılan bir günlükte aynı numaralar başka değişikliklere verilir; dönem değişince hepsi baştan okur:

```sh
npx wrangler d1 execute ernation --remote --command "UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'epoch'"
```

(`/api/changes` her yanıtta `top`'u da verir: geri sarılan günlükte `top`, istemcinin gördüğü sıranın altına iner; dönem değişikliği yine de zorunludur.) D1 göçleri (`worker/migrations`) ise `d1 migrations apply` ile uygulanır (§1; otomatik dağıtımda dağıtım komutu bunu önce yapar, §5).

İlk sahip davetini kendi terminalinizde oluşturun (`$BOOTSTRAP_SECRET` sizin kabuğunuzda tanımlı olsun; değer ekrana ya da bir dosyaya yazılmaz):

```sh
curl -X POST https://ernation.chairman-atlas.workers.dev/auth/invite \
  -H "content-type: application/json" -H "X-Bootstrap: $BOOTSTRAP_SECRET" \
  -d '{"email":"sizin-adresiniz@ornek.com"}'
```

Yanıttaki bağlantıyı açın, adınızı ve şifrenizi yazın. İlk kullanıcı oluştuktan sonra kurulum anahtarı artık işe yaramaz; silin:

```sh
npx wrangler secret delete BOOTSTRAP_SECRET --config worker/wrangler.jsonc
```

## 5. Otomatik dağıtım (Workers Builds)

İki Worker, iki Builds projesi: `ernation` (ana Worker, D1 göçleriyle) ve `ernation-sql` (MCP SQL kipinin `SqlRunner`'ı, §4). İkisi aynı depoya bağlıdır ve `main`'e her push'ta ikisi de kendi betiğini dağıtır. **Tek proje iki betiği dağıtamaz** (P7-R113, son inceleme F1): Workers Builds bağlı Worker'ın adını ve etiketini wrangler'a verir (`WRANGLER_CI_OVERRIDE_NAME`, `WRANGLER_CI_MATCH_TAG`); `ernation` projesinde çalışan `wrangler deploy --config worker/wrangler.sql.jsonc` ya `ernation-sql`'i reddeder ya da en kötü durumda `ernation` betiğinin yerine SQL runner'ı yükler. Bu yüzden `ernation` projesinin komutu yalnız göçleri ve ana Worker'ı dağıtır.

**`ernation` projesi** — Cloudflare › Workers & Pages › **ernation** › Settings › **Build**:

| Ayar | Değer |
|---|---|
| Git deposu | `ErtugrulGaziAKCAN/ernation` |
| Production branch | `main` |
| Root directory | `/` |
| Build command | boş (wrangler'ın `build.command`'ı `web/`'i derler) |
| Deploy command | `npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc && npx wrangler deploy --config worker/wrangler.jsonc` |
| Non-production branch builds | kapalı |

Bu, Plan 7'den önceki komutun aynısıdır: Plan 7 için değiştirilmez. (Bir ara `ernation-sql`'i de dağıtan uzun komut önerildiyse ve ayara yazıldıysa, yukarıdakine geri alın.) Komut önce yeni göçleri canlı D1'e uygular, sonra `ernation`'ı yayınlar; göç adımı başarısız olursa dağıtım olmaz.

**`ernation-sql` projesi** — `ernation-sql` Worker'ı ilk kez elle dağıtıldıktan sonra (aşağıdaki sıra, adım 2) Cloudflare panelinde:

1. Workers & Pages › **ernation-sql** › Settings › **Build** › **Connect** (Git deposu bağla).
2. GitHub hesabını ve `ErtugrulGaziAKCAN/ernation` deposunu seçin.
3. Ayarlar:

| Ayar | Değer |
|---|---|
| Production branch | `main` |
| Root directory | `/` |
| Build command | boş |
| Deploy command | `npx wrangler deploy --config worker/wrangler.sql.jsonc` |
| Non-production branch builds | kapalı |
| Build watch paths (isteğe bağlı) | boş bırakın: her push'ta dağıtır (betik küçük; yalnız `worker/src/sql/**` ve `worker/wrangler.sql.jsonc` yazılırsa runner'ın kullandığı `shared/` değişikliği kaçabilir) |

4. **Save / Connect**. Yeni gizli değer gerekmez (`ernation-sql`'in sırrı yok). Builds'in API anahtarı aynı hesabın Workers Scripts yetkisini kullanır; Worker adı yapılandırmadaki adla (`ernation-sql`) aynı olduğu için Builds'in ad denetimi geçer.

**İlk dağıtımın sırası (Plan 7'nin canlıya çıkışı):** ana Worker `SQL_RUNNER`'ı `script_name: "ernation-sql"` ile bağlar; var olmayan bir betiğe bağlanan dağıtım reddedilir. Plan 7 `main`'e girdiği push'ta iki proje aynı anda çalışır ve hangisinin önce bittiği belli değildir, bu yüzden `ernation-sql` **önceden** var olmalıdır:

1. `FILE_URL_SECRET` tanımlı (§3; `npx wrangler secret list --config worker/wrangler.jsonc`).
2. Plan 7'nin dalı (`plan-07-api`) çekilmiş bir kopyada, kendi terminalinizde: `npm ci && npx wrangler deploy --config worker/wrangler.sql.jsonc` (`npm run deploy:sql`). Bu `ernation-sql`'i ve `SqlRunner` DO'sunu oluşturur; ana Worker onu bağlamadan önce zararsızdır. Denetim: `npx wrangler deployments list --config worker/wrangler.sql.jsonc`.
3. Yukarıdaki gibi `ernation-sql` projesini bağlayın; `ernation` projesinin komutunun yukarıdaki iki adımlı komut olduğunu denetleyin.
4. Plan 7'yi `main`'e birleştirin. `ernation-sql` projesi aynı betiği yeniden dağıtır (zararsız), `ernation` projesi 0028–0032, 0037 ve 0038'i uygular ve ana Worker'ı dağıtır.
5. Denetim: iki projenin de Builds günlüğü başarılı; `npx wrangler deployments list --config worker/wrangler.jsonc` ve `… --config worker/wrangler.sql.jsonc`; MCP `query` `sql` kipinde bir sorgu yanıt verir (çapraz betik bağlantısı).

Sonraki push'larda sıra önemsizdir: iki betik arasındaki çağrı sürümlüdür (`SQL_RPC_VERSION`); yeni runner bir süre eski ana Worker'la (ya da yeni ana Worker eski runner'la) konuşabilir ve önceki çağrı biçimini kabul eder; uyuşmazlıkta SQL kipi `sql_unavailable` (503) verir, öteki her şey çalışır. `ernation-sql` yeni bir betik ve kendi DO göçü olduğu için `wrangler versions upload` onu oluşturamaz: ilk denetimi adım 2'deki `wrangler deploy`'dur, hesabın boyutunu ve `SqlRunner` sınıfını kabul ettiğini o gösterir. İşlemci ölçümünde (`wrangler tail`) `SqlRunner`'ın satırları ana Worker'da değil `ernation-sql`'dedir: `npx wrangler tail ernation-sql --format json --config worker/wrangler.sql.jsonc`. CI (`.github/workflows/ci.yml`) iki betiği de `wrangler deploy --dry-run` ile derler; Cloudflare'e bir şey göndermez (kuru çalıştırma Builds'in ad ve etiket denetimlerini de atlar, bu yüzden yukarıdaki sorunu yakalayamaz).

**API anahtarı:** Builds'in kullandığı anahtarda Workers Scripts yetkisinin yanında **Account › D1 › Edit** de olmalı. Cloudflare › My Profile › API Tokens'ta Builds için oluşturulan anahtarı düzenleyip bu yetkiyi ekleyin (ya da bu yetkilerle yeni bir anahtar oluşturup Build ayarlarında onu seçin). Yetki yoksa göç adımı hata verir ve dağıtım olmaz.

Deneme: `main`'e küçük bir README değişikliği push'layın, sonra:

```sh
npx wrangler deployments list --config worker/wrangler.jsonc          # yeni dağıtım görünür
npx wrangler d1 migrations list ernation --remote --config worker/wrangler.jsonc   # bekleyen göç yok
```

## 6. Dal koruması (`main`)

`main`'e yapılan her push canlıya gider; bu yüzden `main` yalnız CI'sı geçmiş pull request'lerle değişir. GitHub › Settings › Branches › **Add branch protection rule**: Branch name `main`, "Require status checks to pass before merging", "Require branches to be up to date before merging", gerekli denetimler `test`, `e2e`, `sweep`, `secrets` (`sweep` her push'ta koşan küçültülmüş arayüz taramasıdır: her ekran × açık/koyu × tr/en, tek boyut; üç boyutlu tam tarama her gece koşar ve birleştirmeyi engellemez). Ya da terminalden:

```sh
gh api -X PUT repos/ErtugrulGaziAKCAN/ernation/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["test", "e2e", "sweep", "secrets"] },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null
}
JSON
```

Sonra `plan-01-foundation` dalı bir pull request ile `main`'e alınır.

## 7. Canlı duman testi ve işlemci ölçümü

Uçtan uca test takımı canlıda koşmaz (hesaplar açar, ayarları değiştirir). Canlı için ayrı, çoğunlukla salt okunur bir betik var: `scripts/smoke-prod.mjs`. Yerel hiçbir dosyayı ya da gizli değeri okumaz; tek girdisi sizin bu test için oluşturduğunuz tek kullanımlık davet bağlantısıdır. Betiği **bir dağıtımdan hemen sonra** çalıştırın: ilk MCP isteği o zaman yeni açılan bir Worker örneğine düşer ve en pahalı durum (soğuk başlangıç) ölçülür.

1. Uygulamada Ayarlar › Kişiler › **Davet et**: rol Üye, atılabilir bir adres (ör. `smoke@example.com`); bağlantıyı kopyalayın.
2. İkinci bir terminalde işlemci ölçümünü başlatın:
   ```sh
   npx wrangler tail ernation --format json --config worker/wrangler.jsonc
   ```
3. Betiği çalıştırın:
   ```sh
   node scripts/smoke-prod.mjs --invite '<davet bağlantısı>'
   ```
   Betik sağlığı, oturumsuz isteklerin 401'ini, bilinmeyen ucun JSON 404'ünü, giriş sayfasını ve güvenlik başlıklarını, süresi dolmuş Google akışının girişe dönmesini, AI bağlayıcısının OAuth keşif belgelerini (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`) ve oturumsuz `/mcp`'nin 401'ini denetler; sonra deneme üyesi davetle katılır, çıkıp şifresiyle yeniden girer, ağacı ve boştaki `/api/changes`'i okur. Ardından üye kendi oturumuyla bir erişim anahtarı oluşturur (Ayarlar › Erişim anahtarları'nın kullandığı uç; anahtar ekrana yazılmaz) ve MCP'yi dener: `initialize`, `tools/list`, kendi özel bölümünde `create-pages`, `search`, `fetch`, `trash-page`; sonunda anahtarı geri alır ve `/mcp`'nin artık 401 verdiğini denetler. Geri alamazsa uyarır (üyeyi devre dışı bırakmak anahtarı da kapatır). Her isteğin süresi ve en sonda yol başına en yüksek süre yazılır.
4. Betik sorduğunda deneme üyesini Ayarlar › Kişiler'den **devre dışı bırakın**; betik üyenin oturumunun ve girişinin artık 401 aldığını denetler ve sonucu yazar. 10 dakika içinde devre dışı bırakılmazsa betik bunu açıkça yazar: üyeyi o zaman elle devre dışı bırakın, yoksa açık bir hesap olarak kalır.
5. `wrangler tail` çıktısında her isteğin `cpuTime` değeri 10 ms'yi geçmemeli (giriş ve MCP istekleri dahil; ilk `/mcp` isteği, yani yeni örnekteki `initialize`, ayrı satırda). Yol başına en yüksek değeri aşağıya yazın. MCP isteklerinin hepsi `POST /mcp` olarak görünür; hangisinin hangi araç olduğunu betiğin yazdığı sıra söyler.
6. **Claude uygulamasıyla bir bağlantı (siz):** `docs/AI-KULLANIM.md` §1'deki adımlarla Claude'a özel bağlayıcıyı ekleyip **Bağlan** deyin; izin sayfasında **İzin ver**'e basın. Bir sohbette "ErNation'da kim olduğumu söyle" deyin (`get-self`); Ayarlar › Bağlantılar'da bağlantının göründüğünü denetleyin. Bu sırada `wrangler tail`'de `/register`, `/authorize`, `/token` ve `/mcp` satırlarının `cpuTime`'ı da 10 ms'nin altında olmalı. İsterseniz bağlantıyı sonra oradan kaldırın.

| Yol | En yüksek cpuTime (ms) |
|---|---|
| `GET /api/health` | |
| `POST /auth/join` | |
| `POST /auth/login` | |
| `GET /auth/me` | |
| `GET /api/tree` | |
| `GET /api/changes` | |
| `GET /auth/google/callback` | |
| `GET /.well-known/oauth-authorization-server` | |
| `POST /mcp` — ilk istek (yeni örnek, `initialize`) | |
| `POST /mcp` — `tools/list` | |
| `POST /mcp` — `search` / `fetch` | |
| `POST /mcp` — `create-pages` / `trash-page` | |
| `POST /register` (Claude uygulaması) | |
| `GET /authorize` / `POST /authorize` | |
| `POST /token` (kod değişimi) | |

## 8. Kotalar

Ücretsiz plan sınırları ve ölçülen satır okumaları tasarım belgesinin §12 bölümündedir (`docs/superpowers/specs/2026-11-29-ernation-design.md`). Kenar çubuğu, pencere odaktayken 10 sn'de, görünür ama odak dışındayken 60 sn'de bir değişiklik sorar, gizliyken hiç sormaz; boştaki bir soru 5 satır okur. Günlük zamanlanmış görev (03:17 UTC) 30 günü geçen çöpü, süresi dolmuş oturumları, bir günden eski giriş denemesi kayıtlarını, geçmiş günlerin istemci kaydı sayaçlarını (`register_quota`) ve 30 günden önce kaldırılmış ya da 60 gündür kullanılmayan AI bağlantısı kayıtlarını (`oauth_grants`) siler; çöpten kalıcı silinen sayfaların oda depolamasını da (en çok 40 oda, kalanlar ertesi gün) boşaltır. Her temizlik ayrı çalışır: biri hata verirse diğerleri yine yapılır, hata Worker günlüğüne yazılır ve görev başarısız görünür.

## 9. Masaüstü uygulaması

Mac ve Windows uygulaması canlı siteyi (`https://ernation.chairman-atlas.workers.dev`) saran ince bir Electron kabuğudur; veri yine Cloudflare'dedir.

**Kurulum.** <https://github.com/ErtugrulGaziAKCAN/ernation/releases/latest> sayfasından indirin.

- macOS: `ErNation-<sürüm>-mac-universal.zip` dosyasını açın, `ErNation.app`'i **açmadan önce** Applications'a taşıyın. İndirilenler klasöründen açılan karantinalı bir uygulamayı macOS geçici, salt okunur bir kopyadan çalıştırır (App Translocation); o durumda kendi kendini güncelleyemez.
- Windows: `ErNation-<sürüm>-win-x64.exe` kurulum dosyasını çalıştırın (kurulumsuz kullanım için `ErNation-<sürüm>-win-x64.zip`).

**İmzasız uyarıları.** Uygulama Apple ya da Microsoft sertifikasıyla imzalı değildir (ücretli geliştirici hesabı gerekmez); Mac paketi yalnız yerel (ad-hoc) imzalıdır. macOS ilk açılışta "açılamıyor" diyebilir. macOS 15 ve sonrasında sağ tık › **Open** yolu kaldırıldı; şunlardan birini yapın:

1. Uyarıyı kapatın, **System Settings › Privacy & Security** sayfasının altındaki ErNation satırında **Open Anyway** deyin, parolanızı girip yeniden **Open** deyin.
2. Ya da Terminal'de karantina işaretini kaldırın: `xattr -dr com.apple.quarantine /Applications/ErNation.app`

Windows SmartScreen "Windows protected your PC" derse **More info › Run anyway**.

**Giriş.** Google ile girişte uygulama sistem tarayıcısını açar; Google'ın kuralı gereği giriş gömülü pencerede yapılmaz. Giriş bitince tarayıcı sizi uygulamaya geri getirir (`ernation://` bağlantısı). E-posta + parola girişi doğrudan uygulama içinde çalışır.

**Güncelleme.** Uygulama GitHub Releases'te yeni bir sürüm bulursa paketi indirir, GitHub'ın verdiği SHA-256 özetiyle doğrular ve üstte bir güncelleme çubuğu gösterir; **Yeniden başlat ve güncelle** ile yenilenir.

**Sürüm yayınlama.** `main`'e `desktop/` altında bir değişiklik push'layınca `.github/workflows/desktop-release.yml` çalışır. Dört iş vardır: `version` (Ubuntu) testleri koşar, `desktop/scripts/release-check.sh` ile sıradaki sürümü bulur (`package.json` sürümü; etiketi alınmışsa ya da daha yüksek etiket varsa en yüksek etiketin yaması + 1) ve denetler (commit `main`'in ucu mu, release/etiket zaten var mı); `mac` (macos-latest) ad-hoc imzalı evrensel zip'i, `win` (windows-latest) kurulum dosyasıyla zip'i derler (`release-build.sh mac|win`; exe'nin simgesi ve sürüm bilgileri yazılır, sertifika olmadığı için imzalanmaz); `release` ikisinin dosyalarını indirip tam bu üç dosyayla `v<sürüm>` etiketli GitHub release'i açar (`release-publish.sh`). Mevcut bir release ya da etiket asla silinmez ya da ezilmez. Minor/major artırmak için `desktop/package.json` sürümünü elle yükseltin. Elle yayınlamak (CI çalışmazsa, bir Mac'te): `main`'in ucundayken `sh desktop/scripts/release.sh`; aynı üç adımı sırayla çalıştırır (`--dry-run` yalnız sürümü ve dosya adlarını yazar; başka bir argüman reddedilir). Yerelde geliştirme: `npm ci --prefix desktop`, `npm test --prefix desktop`, `npm start --prefix desktop`.

## 10. Yedek kurulumu

Gece yedeği, bu depodaki `tools/backup` aracıyla özel bir GitHub deposunda (`<yedek-deposu>`) koşar; hiçbir şey herkese açık depoya yazılmaz. Veri `age` ile şifrelenir. Adım adım:

1. **(sahip)** Özel depoyu açın (`<yedek-deposu>`; gerçek adı bu depoya yazılmaz). İki `age` kimliği üretin (`age-keygen -o <dosya>`): biri günlük, biri kurtarma; **özel anahtarları** yazdırıp güvenli, ayrı yerlerde saklayın.
2. **(sahip)** `<yedek-deposu>` ayarlarında **değişkenler**: `AGE_RECIPIENTS` (iki **genel** anahtar, her satıra bir tane) ve `ERNATION_REF` (bu deponun gözden geçirilmiş bir commit'inin 40 karakterlik SHA'sı; dal adı değil).
3. **Yedek anahtarı:** `tools/backup/scripts/new-backup-key.sh <yedek-deposu>` anahtarı üretir; Worker'a yalnız SHA-256'sını (`BACKUP_KEY_SHA256`, Worker secret'ı), `<yedek-deposu>`'na anahtarın kendisini (`ERNATION_BACKUP_KEY`, Actions secret'ı) koyar. Anahtar ekranda, dosyada ya da komut satırında görünmez.
4. **İş akışı kopyaları:** `tools/backup/workflows/yedek.yml` (gece yedeği) ve `izle.yml` (sabah bekçisi) `<yedek-deposu>`'nun `.github/workflows/` klasörüne kopyalanır; eylemler commit SHA'sıyla sabitlidir.
5. **Her gözden geçirilmiş sürümden sonra `ERNATION_REF` ilerletilir:** yedek aracı yalnız gözden geçirdiğiniz commit'le çalışır. Yeni bir göç eklendiyse `ERNATION_REF` ondan sonraki bir commit olmalıdır, yoksa gece yedeği `migration_unknown` ile durur.
6. İlk gece sonrası Ayarlar › Yedekler "Son gece yedeği"ni gösterir. Geri yükleme, deneme ve geri sarma: docs/YEDEK.md.
