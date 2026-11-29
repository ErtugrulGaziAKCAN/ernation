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

## 1b. OAuth deposu (AI bağlayıcısı)

AI uygulamalarının "İzin ver" ile bağlanması (docs/AI-KULLANIM.md) OAuth kayıtlarını ücretsiz bir KV deposunda tutar:

```sh
npx wrangler kv namespace create OAUTH_KV --config worker/wrangler.jsonc
```

Çıktıdaki `id` değerini `worker/wrangler.jsonc` içindeki `kv_namespaces[0].id` alanına yazın (gizli değildir, commit'lenir).

## 2. Google ile giriş

Google Cloud Console › APIs & Services:

1. **OAuth consent screen** (izin ekranı): User type **External**, uygulama adı `ErNation`, destek e-postası sizin adresiniz. Kapsamlar yalnız `openid`, `email`, `profile`: bunlar hassas değildir, Google doğrulaması gerekmez.
2. İzin ekranını **yayınlayın** ("Publish app", durum "In production"). Yayınlamazsanız ekran "Testing" durumunda kalır ve yalnız **Test users** listesine eklenen hesaplar giriş yapabilir; o durumda her ekip üyesini oraya ekleyin. ErNation yine yalnız daveti olan e-postaları içeri alır; izin ekranının açık olması kimseye hesap açmaz.
3. **Credentials › Create credentials › OAuth client ID**: tür **Web application**, Authorized redirect URI:
   `https://ernation.chairman-atlas.workers.dev/auth/google/callback`

**Yayınlanmış izin ekranı (bugünkü ayar):** izin ekranı yayında ("In production"). Alanlar:

| Alan | Değer |
|---|---|
| Uygulama ana sayfası | `https://ernation.chairman-atlas.workers.dev` |
| Gizlilik politikası | `https://ernation.chairman-atlas.workers.dev/gizlilik` |
| Hizmet koşulları | `https://ernation.chairman-atlas.workers.dev/kosullar` |
| Authorized domains | `chairman-atlas.workers.dev` |

**Kayıt ve onay:** yeni biri Google ile ya da e-posta + parolayla kayıt olur; hesap **bekleyen** durumda açılır ve çalışma alanını göremez. Sahip ya da üyelik yöneticisi **Ayarlar › Kişiler › Katılma istekleri** bölümünden isteği rolüyle (üye ya da misafir; sahip rolünü yalnız sahip verir) onaylar ya da reddeder. Sahip kayıtları **Ayarlar › Çalışma alanı** bölümünden kapatabilir; kapalıyken yalnız davetliler girer. Bir adres günde 5 kayıt yapabilir, en çok 50 istek aynı anda beklemede olur, 30 gün onaylanmayan istek silinir.

## 3. Gizli değerler (Worker secrets)

Değerleri komut sorduğunda kendi terminalinize yapıştırın:

```sh
npx wrangler secret put GOOGLE_CLIENT_ID --config worker/wrangler.jsonc
npx wrangler secret put GOOGLE_CLIENT_SECRET --config worker/wrangler.jsonc
npx wrangler secret put BOOTSTRAP_SECRET --config worker/wrangler.jsonc   # uzun, rastgele bir değer; yalnız ilk sahip daveti için
```

## 4. İlk dağıtım ve çalışma alanı sahibi

```sh
npx wrangler deploy --config worker/wrangler.jsonc
```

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

Cloudflare › Workers & Pages › **ernation** › Settings › **Build**:

| Ayar | Değer |
|---|---|
| Git deposu | `ErtugrulGaziAKCAN/ernation` |
| Production branch | `main` |
| Root directory | `/` |
| Build command | boş (wrangler'ın `build.command`'ı `web/`'i derler) |
| Deploy command | `npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc && npx wrangler deploy --config worker/wrangler.jsonc` |
| Non-production branch builds | kapalı |

Bağlantı kuruldu: `ernation` Worker'ı GitHub deposuna bağlı; `main`'e her push yukarıdaki dağıtım komutuyla yayınlanır, elle dağıtım gerekmez.

Dağıtım komutu önce yeni göçleri canlı D1'e uygular, sonra Worker'ı yayınlar; göç başarısız olursa yeni kod yayınlanmaz.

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

Ücretsiz plan sınırları ve ölçülen satır okumaları tasarım belgesinin §12 bölümündedir (`docs/superpowers/specs/2026-11-29-ernation-design.md`). Kenar çubuğu, pencere odaktayken 10 sn'de, görünür ama odak dışındayken 60 sn'de bir değişiklik sorar, gizliyken hiç sormaz; boştaki bir soru 5 satır okur. Günlük zamanlanmış görev (03:17 UTC) 30 günü geçen çöpü, süresi dolmuş oturumları, bir günden eski giriş denemesi kayıtlarını, geçmiş günlerin istemci kaydı sayaçlarını (`register_quota`) ve 30 günden önce kaldırılmış ya da 60 gündür kullanılmayan AI bağlantısı kayıtlarını (`oauth_grants`) siler. Her temizlik ayrı çalışır: biri hata verirse diğerleri yine yapılır, hata Worker günlüğüne yazılır ve görev başarısız görünür.

## 9. Masaüstü uygulaması

Mac ve Windows uygulaması canlı siteyi (`https://ernation.chairman-atlas.workers.dev`) saran ince bir Electron kabuğudur; veri yine Cloudflare'dedir.

**Kurulum.** <https://github.com/ErtugrulGaziAKCAN/ernation/releases/latest> sayfasından indirin.

- macOS: `ErNation-<sürüm>-mac-universal.zip` dosyasını açın, `ErNation.app`'i Applications'a taşıyın.
- Windows: `ErNation-<sürüm>-win-x64.exe` kurulum dosyasını çalıştırın (kurulumsuz kullanım için `ErNation-<sürüm>-win-x64.zip`).

**İmzasız uyarıları.** Uygulama imzalı değildir (ücretli geliştirici hesabı gerekmez). macOS ilk açılışta engelleyebilir: `ErNation.app`'e sağ tıklayıp **Open** deyin, uyarıda yine **Open**. Windows SmartScreen "Windows protected your PC" derse **More info › Run anyway**.

**Giriş.** Google ile girişte uygulama sistem tarayıcısını açar; Google'ın kuralı gereği giriş gömülü pencerede yapılmaz. Giriş bitince tarayıcı sizi uygulamaya geri getirir (`ernation://` bağlantısı). E-posta + parola girişi doğrudan uygulama içinde çalışır.

**Güncelleme.** Uygulama GitHub Releases'te yeni bir sürüm bulursa paketi indirir, GitHub'ın verdiği SHA-256 özetiyle doğrular ve üstte bir güncelleme çubuğu gösterir; **Yeniden başlat ve güncelle** ile yenilenir.

**Sürüm yayınlama.** `main`'e `desktop/` altında bir değişiklik push'layınca `.github/workflows/desktop-release.yml` çalışır: testleri koşar, `desktop/scripts/release.sh` sıradaki sürümü bulur (`package.json` sürümü; etiketi alınmışsa ya da daha yüksek etiket varsa en yüksek etiketin yaması + 1), Mac ve Windows paketlerini derler ve `v<sürüm>` etiketli bir GitHub release açar. Mevcut bir release ya da etiket asla silinmez ya da ezilmez. Minor/major artırmak için `desktop/package.json` sürümünü elle yükseltin. Elle yayınlamak: `main`'in ucundayken `sh desktop/scripts/release.sh` (`--dry-run` yalnız sürümü ve dosya adlarını yazar). Yerelde geliştirme: `npm ci --prefix desktop`, `npm test --prefix desktop`, `npm start --prefix desktop`.
