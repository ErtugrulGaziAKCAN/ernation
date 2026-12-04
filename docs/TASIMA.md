# Notion'dan ErNation'a taşıma (canlıya alma rehberi)

Notion çalışma alanının ErNation'a bir kez taşınmasının adımları (Plan 8; Task 13 bu rehberi izler). Her numaralı madde bir denetim noktasıdır: yapılınca SDD günlüğüne (`.superpowers/sdd/2026-12-02-ernation-08-notion-import/progress.md`) yazılır. **(kullanıcı)** işaretli adımları sahip kendisi yapar; geri kalanını denetleyici (controller) yapar ve kullanıcı adımlarını sabah özetine koyar (P8-R7).

Kurallar:

- Notion yalnız okunur. Araç Notion'a yalnız `GET`, `POST /v1/search` ve `POST /v1/data_sources/:id/query` gönderir; Notion MCP ile de yalnız okuma araçları kullanılır, `query-data-sources` hiç kullanılmaz.
- Gizli değerler (Notion anahtarı, içe aktarma anahtarı, Worker sırları) yalnız macOS anahtar zincirine ve sahibin kendi terminaline yazılır; sohbete, dosyaya, commit'e, komut satırı geçmişine yazılmaz. Bir değeri ekrana basan komut kullanılmaz.
- Notion verisi yalnız çalışma klasöründe durur: `~/Library/Application Support/ErNation/migrate/<çalıştırma>/` (0700). Repoya hiçbir Notion verisi, kişi adı, e-posta ya da kök adı girmez.
- Cloudflare'de kaynak oluşturmak, silmek ya da bir ayarı (Workers Builds dağıtım komutu dahil) değiştirmek sahibin onayıyla yapılır.

Aşağıda `RUN` çalıştırma klasörünü, `M` aracı gösterir:

```sh
M="npm run migrate -w tools/migrate --"
RUN="$HOME/Library/Application Support/ErNation/migrate"
```

Üç çalıştırma kullanılır, her biri kendi klasörü, günlüğü ve hedefiyle (günlük yüklenenleri hedefe göre ayırmaz; bir çalıştırma tek hedefe yüklenir):

| Çalıştırma | Hedef | Ne için |
|---|---|---|
| `prova` (mevcut `prova-1` klasörü yeniden kullanılabilir) | `local` | Bütün çalışma alanı yerel Worker'a, fark sıfır olana dek; planlayıcı denetimi |
| `staging-ornek` | `staging` | Bir kök sayfa ağacı ve veritabanları: işlemci, gecikme, sayfa başına satır ölçümü |
| `canli` | `production` | Canlı yükleme, delta ve kapatma |

## 0. Ön koşullar

1. Plan 5, 6, 7 ve 8 `main`'e birleşmiş ve dağıtılmış; Plan 8'in göçleri (0033–0035) canlı D1'de uygulanmış. Denetim: `npx wrangler d1 migrations list ernation --remote --config worker/wrangler.jsonc` bekleyen göç göstermez.
2. **Her dağıtımdan önce (kullanıcı):** açık bütün ErNation sekmeleri ve masaüstü pencereleri kapatılır ya da yenilenir. Eski sürümün JavaScript'i yeni oda dönemini bilmez; açık kalan sekmenin gönderilmemiş düzenlemeleri kaybolabilir (P8-R84).
3. **Dağıtım sırası:** önce `ernation-sql`, sonra D1 göçleri, en son `ernation`. Elle:

   ```sh
   npx wrangler deploy --config worker/wrangler.sql.jsonc
   npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc
   npx wrangler deploy --config worker/wrangler.jsonc
   ```

   Workers Builds aynı sırayı dağıtım komutuyla yapar (docs/KURULUM.md §5). Plan 8 `wrangler.jsonc`'e `env.staging` ekledi; bu yüzden ortam vermeyen `wrangler deploy` "Multiple environments are defined…" uyarısı yazar ve üst düzey (canlı) ayarla dağıtır: uyarı dağıtımı durdurmaz. Builds'in dağıtım komutunu değiştirmek (örneğin `--env=""` eklemek) bir Cloudflare ayar değişikliğidir: yalnız canlıya alma sırasında, sahibin onayıyla yapılır.
4. **(kullanıcı) `FILE_URL_SECRET`** (imzalı dosya adresleri; tanımlı değilken taşınan dosyaların AI ve `/v1` adresleri 503 verir). Kendi terminalinizde, değer ekrana basılmadan:

   ```sh
   openssl rand -base64 48 | npx wrangler secret put FILE_URL_SECRET --config worker/wrangler.jsonc
   ```

5. Notion entegrasyonu: "ErNation taşıma" (Dev's Space; yalnız *Read content*, *Read comments*, *Read user information including email addresses*) hazır ve anahtarı anahtar zincirinde (`ernation-migrate-notion`, hesap `ernation`). Yoksa **(kullanıcı)**: `security add-generic-password -s ernation-migrate-notion -a ernation -w`.

## 1. Envanter

REST API bir sayfanın hangi teamspace'te olduğunu, teamspace üyelerini, paylaşımları, favorileri, şablonlu veritabanlarını ve tam genişlik sayfaları vermez. Envanter (`$RUN/<çalıştırma>/inventory.json`) bunları taşır.

1. **Taslak:** `inventory.json` yokken preflight Notion'un okuyabildiklerinden bir taslak yazar ve durur (soru sormaz; boşlukları sahip ya da denetleyici doldurur):

   ```sh
   $M preflight --run prova
   ```

   `inventory.draft.json`: entegrasyonun okuduğu her üst düzey sayfa ve veritabanı (`roots`, sahibi Notion'daki oluşturanı), `space` alanı "DOLDURUN" metniyle; `teamspaces`, `favorites`, `templates`, `overrides`, `full_width` boş. `inventory.draft-notes.json`: köklerin başlıkları ve kişilerin adları (yalnız çalışma klasöründe).
2. **Doldurma (denetleyici, Notion MCP, salt okuma):** `get-teams` (teamspace'ler ve üyeleri), `search` `teamspace_id` ile (hangi kök hangi teamspace'te), `list-private-pages`, `list-shared-pages` (paylaşılan sayfalar ve sahipleri), `list-favorite-pages`, bağlı görünüm ya da `unknown` blok taşıyan sayfaların `fetch`'i (`overrides`), şablonlu veritabanları (`templates`), tarih biçimleri (`date_formats`) ve — preflight'ın görünüm denetimi REST görünüm ucu bulamazsa — her veritabanının ve bağlı görünümün `fetch`'i (`views`).
3. **(kullanıcı) MCP'nin gösteremediği kararlar:** her Notion teamspace'inin hedefi (var olan bir ErNation teamspace'i ya da yeni, F26); başkasına ait kökün yeri ve sizin erişim seviyeniz (F27; "Noyan Fixes&Features"); GDD kataloğunun yeri (`space_override` ile teamspace'e taşımak ya da özel bırakmak, F28); paylaşım seviyeleri MCP'de görünmüyorsa her paylaşımın seviyesi; tam genişlik sayfalar. **66 `drive` bloğu** (P8-R98): API adreslerini vermez, rapor `block:unsupported` (`api_unavailable`) yazar; boş şablon yer tutucularına benziyorlar. Ya `accepted.json`'da adıyla kabul edilir, ya da gerçek bağlantılar ErNation'da elle yer imi olarak yeniden eklenir.
4. Taslak doldurulup `inventory.json` olarak kaydedilir; preflight onu doğrular (`inventory_invalid` hangi alanın eksik olduğunu söyler).
5. **(kullanıcı) Bağlantılar:** her kökte ••• › Bağlantılar › "ErNation taşıma". Preflight okuyamadığı kökü "Bu sayfayı entegrasyona bağlayın: ••• › Bağlantılar › ErNation taşıma" diye listeler; bağlı ama envanterde olmayan bir üst düzey sayfa yalnız uyarıdır ("bağlı ama envanterde yok"): ya envantere eklenir ya bilerek dışarıda kalır.
6. **Kişiler (`people.json`, isteğe bağlı):** ErNation e-postası Notion'unkinden farklı bir ekip arkadaşı `map` ile eşlenir; bot, ayrılmış kişi ve kabul ettiğiniz kişi `placeholders`'ta yer tutucu olur:

   ```json
   { "map": { "<Notion kullanıcı kimliği>": "<ErNation kullanıcı kimliği>" }, "placeholders": ["<Notion kullanıcı kimliği>"] }
   ```

7. **Benzersiz kimlik önekleri:** preflight ErNation'ın kabul etmediği (`^[A-Z](?:[A-Z0-9-]{0,8}[A-Z0-9])?$` dışı) ya da iki veritabanında aynı olan önekleri listeler; **(kullanıcı)** yenisini seçer, `migrate.config.json`'a yazılır ve Atlas ile `/chairman-memory` becerisinin yeni öneki bildiği denetlenir:

   ```json
   { "uidPrefixes": { "<Notion veritabanı kimliği>": "GRV2" } }
   ```

## 2. Yerel prova

Bütün çalışma alanı bu makinedeki bir Worker'a taşınır; spec §11.6'nın "ayrı test D1'i" budur. Yerel D1 çalışma klasöründe durur (repoda değil).

1. Yerel Worker (ayrı bir terminalde açık kalır). `$RUN/prova/.dev.vars` yalnız bu prova için uydurulmuş bir kurulum anahtarı tutar (e2e/serve.mjs'in yaptığı gibi):

   ```sh
   printf 'BOOTSTRAP_SECRET=prova-%s\n' "$(openssl rand -hex 18)" > "$RUN/prova/.dev.vars" && chmod 600 "$RUN/prova/.dev.vars"
   npx wrangler d1 migrations apply DB --local --persist-to "$RUN/prova/local-state" --config worker/wrangler.jsonc
   npm run build -w web
   npx wrangler dev --config worker/wrangler.jsonc --config worker/wrangler.sql.jsonc --persist-to "$RUN/prova/local-state" --env-file "$RUN/prova/.dev.vars" --port 8787
   ```

2. **(kullanıcı)** Yerel sahip: docs/KURULUM.md §4'teki davet, `http://localhost:8787` ile ve kurulum anahtarı bu dosyadan (`set -a; . "$RUN/prova/.dev.vars"; set +a`); Ayarlar › Notion'dan taşıma › Taşımayı başlat; anahtar anahtar zincirine (`-U` var olanın üstüne yazar):

   ```sh
   security add-generic-password -U -s ernation-migrate-import -a ernation -w
   ```

   Sahibin web oturumu ve anahtarın anahtar zincirine yazılması sahibindir (denetleyici anahtarı görmez). Ekip arkadaşları yerelde yoktur: provada `people.json` `placeholders` her kişiyi listeler (yalnız `prova` klasöründe).
3. Okuma (gece boyu; ~25.000 Notion çağrısı ve blok yorumu tahmini), denetim, yükleme, karşılaştırma:

   ```sh
   $M extract --run prova
   $M preflight --run prova --target local
   $M load --run prova --target local --settle-now
   $M verify --run prova --accept "$RUN/prova/accepted.json"
   ```

   Her fark kodda (yeni görev) düzeltilir ya da — yalnız `api_unavailable`/`phase2` sınıfı için — **(kullanıcı)** `accepted.json`'da adıyla kabul edilir. Eşitlik kuralına duyarlı formül farkları (`round`, `not`/`^`, zincirli karşılaştırma) Notion'un değerleriyle karara bağlanır (F14). Kaydedilir: sayfa ve satır sayısı, dosya baytları, yorum sayısı, desteklenmeyenlerin sayıları ve D1 dosyasının boyutu:

   ```sh
   ls -l "$RUN/prova/local-state/v3/d1/miniflare-D1DatabaseObject/"
   ```

4. **Planlayıcı tuzağı denetimi (F23):** yerel provanın D1'i tablo tablo `$RUN/prova/rehearsal-d1/`'e kopyalanır ve `worker/test/planner-audit.test.ts` onunla çalışır:

   ```sh
   $M rehearse-sql --run prova
   ```

   Her ifadenin okuduğu satır, alt ağacı ve sınırı (16 × max(alt ağaç, 200); her yolun toplamı 80 × max(alt ağaç, 200)) yazılır; sınırı aşan ifade adıyla listelenir ve komut 1 ile çıkar. Her tuzak canlı yüklemeden önce yeni bir görevde `+` ipucuyla düzeltilir, birleştirilir ve dağıtılır; doğru bir yol sınırı aşarsa ipucundan önce sayfa başına maliyeti incelenir.

   **Canlıya almadan önce zorunlu:** `rehearse-sql` gerçek yerel provanın D1'iyle (yukarıdaki `--persist-to "$RUN/prova/local-state"`) en az bir kez çalışmış ve 0 ile bitmiş olmalı. Bugüne dek yalnız uydurma fikstürle ve bir e2e D1'iyle çalıştı; `prova-1` yerel durum tutmadan yüklendi. Bu çalışma ayrıca tam D1'in test bağlamasına sığdığını gösterir (sığmazsa gövde sütunları dışarıda bırakılır: okunan satırları değiştirmezler).

## 3. Staging kontrolü

Yalnız **(kullanıcı)** staging D1'ini ve KV'sini oluşturmayı onayladıktan sonra. Staging kendi Worker'ı (`ernation-staging`), D1'i (`ernation-staging`), OAuth KV'si ve SqlRunner Worker'ıyla (`ernation-sql-staging`) çalışır; canlı veriye dokunmaz, cron'u yoktur, Workers Builds onu dağıtmaz.

1. **Kaynaklar (denetleyici, onaydan sonra):**

   ```sh
   npx wrangler d1 create ernation-staging
   npx wrangler kv namespace create OAUTH_KV --env staging --config worker/wrangler.jsonc
   ```

   Çıktılardaki kimlikler `worker/wrangler.jsonc` › `env.staging`'deki `TASK13_STAGING_D1_ID` ve `TASK13_STAGING_KV_ID` yerine yazılır ve commit'lenir (gizli değildir). Denetim: `npx wrangler deploy --dry-run --config worker/wrangler.jsonc --env staging` `ernation-staging` adını ve D1 `ernation-staging`'i gösterir.
2. **(kullanıcı) Staging sırları**, kendi terminalinizde (kurulum anahtarı kabukta kalır, ekrana basılmaz):

   ```sh
   read -rs BOOTSTRAP_SECRET && export BOOTSTRAP_SECRET
   printf %s "$BOOTSTRAP_SECRET" | npx wrangler secret put BOOTSTRAP_SECRET --env staging --config worker/wrangler.jsonc
   openssl rand -base64 48 | npx wrangler secret put FILE_URL_SECRET --env staging --config worker/wrangler.jsonc
   ```

3. **Dağıtım (elle, sırayla):**

   ```sh
   npx wrangler deploy --config worker/wrangler.sql.jsonc --env staging
   npx wrangler d1 migrations apply ernation-staging --remote --config worker/wrangler.jsonc --env staging
   npx wrangler deploy --config worker/wrangler.jsonc --env staging
   ```

   **(kullanıcı)** staging'in ilk sahibini docs/KURULUM.md §4'teki davetle `https://ernation-staging.chairman-atlas.workers.dev` üzerinde oluşturur, taşımayı başlatır ve anahtarı `security add-generic-password -U -s ernation-migrate-import -a ernation -w` ile kaydeder.
4. **Örnek:** `staging-ornek` çalıştırmasının `inventory.json`'ı tek bir kök sayfa ağacını (veritabanlarıyla) içerir; hangi kök olduğu yalnız o klasörde yazılır, repoda adlandırılmaz. `migrate.config.json`: `{ "targets": { "staging": "https://ernation-staging.chairman-atlas.workers.dev" } }`; `people.json` provadaki gibi.

   ```sh
   $M extract --run staging-ornek
   $M preflight --run staging-ornek --target staging
   $M load --run staging-ornek --target staging --settle-now
   $M verify --run staging-ornek --accept "$RUN/staging-ornek/accepted.json"
   ```

   Özel satır düzenli ya da şablonlu veritabanları Notion'la gözle karşılaştırılır ve elle denetlenecekler olarak not edilir.
5. **Ölçümler:**
   - Worker işlemcisi, yükleme sürerken: `npx wrangler tail ernation-staging --format json --config worker/wrangler.jsonc --env staging`; her `/api/import/*` çağrısında `cpuTime` < 10 ms (Worker yalnız anahtarı denetler, gövdeyi DO'ya geçirir). DO'nun işlemcisi kaydedilir.
   - **(kullanıcı)** Eşzamanlı yazma gecikmesi (F29): bir parça yüklenirken taşınmamış bir veritabanında aynı hücreye ~50 yazma. Sahip staging'de bir erişim anahtarı oluşturup anahtar zincirine kaydeder (`security add-generic-password -U -s ernation-staging-token -a ernation -w`) ve ölçümü kendi terminalinde çalıştırır; anahtar komut satırına ya da sohbete yazılmaz:

     ```sh
     ROW=<taşınmamış bir satırın kimliği>; PROP=<bir sayı alanının kimliği>
     for i in $(seq 1 50); do
       curl -s -o /dev/null -w '%{time_total}\n' -X PATCH "https://ernation-staging.chairman-atlas.workers.dev/api/pages/$ROW/properties" \
         -H "authorization: Bearer $(security find-generic-password -s ernation-staging-token -w)" -H 'content-type: application/json' \
         -d "{\"values\":{\"$PROP\":$i}}"
     done | sort -n | sed -n '48p'   # 50 ölçümün p95'i (saniye) < 0,3
     ```

   - Sayfa başına yazılan satır: yüklemenin son satırındaki "yazılan satır" ÷ yüklenen sayfa ve satır → `migrate.config.json` `measuredRowsPerPage`. En büyük parça × 1,5 → `batchWriteReserve`:

     ```sh
     grep '"t":"rows"' "$RUN/staging-ornek/ledger.jsonl" | node -e 'let m=0;for(const l of require("fs").readFileSync(0,"utf8").trim().split("\n"))m=Math.max(m,JSON.parse(l).n);console.log(Math.ceil(m*1.5))'
     ```

   Bu iki değer `canli`'nin ayarına yazılır ve tahmin (`$M preflight --run canli`) yenilenir.
6. **Temizlik ((kullanıcı) onayıyla, kalıcı silme):** staging'in verisi silinir: `npx wrangler d1 delete ernation-staging`, `npx wrangler kv namespace delete --namespace-id <kimlik>`, `npx wrangler delete --name ernation-staging`, `npx wrangler delete --name ernation-sql-staging`; `env.staging`'deki kimlikler yeniden `TASK13_*` yer tutucularına döner.

## 4. Canlı yükleme

1. **(kullanıcı)** Ekip arkadaşları aynı e-postayla kaydolur (ya da davetle katılır) ve sahip her hesabı onaylar; e-postası farklı olan `people.json` `map` ile eşlenir (F4, F47).
2. `canli` klasörü: provanın `inventory.json`'ı, gerçek `people.json` (yer tutucular yalnız bot, ayrılan ve kabul ettiğiniz kişiler), `migrate.config.json`:

   ```json
   { "targets": { "production": "https://ernation.chairman-atlas.workers.dev" }, "blockComments": "all", "measuredRowsPerPage": 17, "batchWriteReserve": 600, "otherWritesPerDay": null }
   ```

   (ölçülen değerler staging'den; `uidPrefixes` provadaki gibi). `"blockComments": "all"` satırların blok yorumlarını da okur (varsayılan `auto` çağrı sınırını aşınca okumaz, `comment:block_unscanned`).
3. **(kullanıcı)** Ayarlar › Notion'dan taşıma › Taşımayı başlat (canlı, sahibin web oturumu); anahtar: `security add-generic-password -U -s ernation-migrate-import -a ernation -w`. Bundan sonra taşınan sayfalar "Taşınıyor" işaretiyle salt okunurdur; ErNation'ın geri kalanı kullanılmaya devam eder (P8-R2). Ekip taşınan içeriği geçişe dek Notion'da düzenlemeyi sürdürür.
4. Okuma ve denetim (`preflight` bütün denetimlerden geçmeden yükleme yapılmaz):

   ```sh
   $M extract --run canli
   $M preflight --run canli --target production
   ```

   **Paylaşılacak sayfalar** (Task 11c'den, P8-R106): preflight okumanın dışında kalan ilişki değerlerini, sayfa ve veritabanı bahsetmelerini ve sayfa bağlantılarını `report/preflight-share.json`'a yalnız kimlikleriyle yazar ("shares" denetimi; uyarıdır, durdurmaz). **(kullanıcı)** bu sayfaları Notion'da "ErNation taşıma" bağlantısıyla paylaşır ve `extract` yeniden çalıştırılır, ya da bu bağlantıların düşmesini kabul eder (verify onları fark olarak listeler).

5. **(kullanıcı) Her yükleme gününden ve kapatmadan önce Time Travel yer imi:** geri dönüşün (§7) hangi ana döneceği hafızaya bırakılmaz. Çıktıdaki yer imini (bookmark) ve saati `$RUN/canli/bookmarks.txt`'e ekleyin:

   ```sh
   npx wrangler d1 time-travel info ernation --config worker/wrangler.jsonc | tee -a "$RUN/canli/bookmarks.txt"
   ```

   İlk yer imi taşımayı başlatmadan hemen önce (§4.3'ten önce) alınır.
6. **Her yükleme gününden önce (kullanıcı):** Cloudflare paneli › Storage & databases › D1 › her veritabanının Metrics sekmesi: son 3 günün "Rows written" değerleri (ErNation ve Atlas'ın D1'i, staging duruyorsa o da). Denetleyici en yüksek günün, içe aktarmanın kendi yazmaları çıkarılmış toplamını `otherWritesPerDay`'e yazar (F30); bütçe `min(70.000, 100.000 − otherWritesPerDay − 10.000)` olur.
7. **Yükleme takvimi (P8-R106).** D1'in günlük yazma sınırı 00:00 UTC'de, yani **03:00 TSİ**'de sıfırlanır; günlük, satırları UTC gününe göre sayar. Yükleme bir UTC gününün akşamı (~20:00 TSİ) başlatılır: önce o günün kalan bütçesini kullanır, bütçe dolunca çıkmaz, 03:05 TSİ'yi (00:00 UTC + 5 dk pay) bekler ve ertesi günün bütçesiyle kendiliğinden sürer. ~112.000 satırlık yükleme böylece iki UTC gününün bütçesiyle tek bir gecede biter. Mac güç adaptörüne takılı, kapağı açık; `caffeinate -dims` ekranı, diski ve sistemi uyutmaz:

   ```sh
   caffeinate -dims $M load --run canli --target production
   ```

   Hesaplama 00:00–07:00 TSİ penceresinde kendiliğinden çalışır (03:00'ten sonra yeni günün bütçesiyle). Durdurulursa (Ctrl-C) aynı komut kaldığı yerden sürer. `--no-wait` eski davranıştır: bütçe dolunca 75 koduyla çıkar, 03:00 TSİ'den sonra aynı komut kaldığı yerden sürer.

   Sonra `$M verify --run canli --accept "$RUN/canli/accepted.json"`.
8. Her sabah: `GET /api/import/status` (Ayarlar'daki sayılar) "Salt okunur sayfa"nın büyüdüğünü, Worker günlüklerinde `import_locked`'ın yalnız taşınan kimliklerde olduğunu gösterir (`npx wrangler tail ernation --format json --config worker/wrangler.jsonc`); sıradan bir yazma reddedilmez.

## 5. Geçiş (bir gece)

`blockComments: all` (§4.2, P8-R98) satırlardaki her blok yorumunu okur: son farkın yorum taraması ~60.000 Notion çağrısıdır, 2,5 istek/sn ile **~6 sa 40 dk** (Task 11c'nin ölçümü). Bu taramayı Task 11c'nin `delta --comments-sweep`'i yapar (P8-R99: her sayfanın ve her satır bloğunun yorumları baştan okunur); bu dalın `delta`'sı yalnız sayfa düzeyindeki yorumları yeniden okur, geçişten önce Task 11c birleşmiş olmalı. Geçiş bu yüzden bir gece sürer: akşam dondurulur, gece okunur ve yüklenir, sabah doğrulanıp kapatılır. Beklenen süreler:

| Adım | Ne zaman | Süre |
|---|---|---|
| Duyuru | bir gün önce | — |
| Notion ve ErNation dondurma | akşam ~19:00 | 15 dk |
| Son fark: okuma (her sayfa ve her satır bloğunun yorumları) | 19:15 → ~02:00 | ~6 sa 40 dk |
| Son fark: yükleme ve hesaplama (gece penceresi; bütçe biterse 03:05 TSİ'de yeni günle sürer) | ~02:00 → ~03:30 | ≤ 1,5 sa |
| Doğrulama | sabah ~08:00 | 15–30 dk |
| Kapatma ve kapatma yanıtı | ~08:30 | 5–10 dk |
| ErNation'ı açma | ~09:00 | — |

1. **(kullanıcı)** geçiş gecesini seçer ve ekibe bir gün önce duyurur: akşam 19:00'dan sabah ErNation açılana dek Notion'da da ErNation'da da düzenleme yapılmaz (kapatma oda dönemini değiştirir, dönemin üstünden açık kalan sekmenin gönderilmemiş düzenlemesi kaybolur, P8-R84).
2. **(kullanıcı)** akşam dondurma, **`migrate freeze` ile başlar** (Task 11c): dondurmanın başladığı an çalıştırmaya yazılır (`map/freeze.json`); yorum taraması yalnız bundan sonra başlamış yarım bir geçişi sürdürür, önceki bir taramanın yarısını değil:

   ```sh
   $M freeze --run canli
   ```

   Sonra Notion'da her üst düzey sayfa ve veritabanında ••• › Kilitle, teamspace'in varsayılan erişimi "Görüntüleyebilir"; ErNation'ın açık bütün sekmeleri ve masaüstü pencereleri kapatılır. Kilitle yorumları durdurmaz: yorum dondurması duyuruya ve görüntüleme erişimine dayanır. Kapatmadan önceki son yer imi alınır (§4.5).
3. **(kullanıcı)** Gece: son fark, her sayfanın ve satır bloğunun yorumlarıyla (Task 11c'nin tam taraması). Mac'in güç adaptörü takılı, kapağı açık kalır; `caffeinate -dims` ekranı, diski ve sistemi uyutmaz (kapak kapanınca `-i` Mac'i uyanık tutmaz):

   ```sh
   caffeinate -dims npm run migrate -w tools/migrate -- delta --run canli --target production --comments-sweep --settle-now
   ```

   Durursa aynı komut kaldığı yerden sürer.
4. Sabah: sıfır farkla doğrulama; **(kullanıcı)** desteklenmeyenler listesini (`api_unavailable`, `phase2`; `drive` blokları dahil, §1.3) adıyla `accepted.json`'da kabul eder (P8-R4, F32):

   ```sh
   $M verify --run canli --accept "$RUN/canli/accepted.json"
   ```

   Bütçe denetimi: günün kalan bütçesi kapatmayı (taşınan sayfa başına ~2 satır), taşınan her veritabanının taban sürümünü ve Atlas'ın baştan dolumunu karşılamalı; karşılamıyorsa kapatma ertesi sabaha kalır (dondurma sürer).
5. **(kullanıcı)** Ayarlar › Notion'dan taşıma › Taşımayı bitir. Kapatma işareti D1'den, DO önbelleğinden ve odalardan kaldırır, taban sürümleri yazar, değişiklik günlüğünün dönemini ve oda dönemini değiştirir (bunlar kapatmanın kendi adımlarıdır; elle komut gerekmez). Yarıda kalırsa "Taşımayı bitir" yeniden basılır, kalan adımlar tamamlanır.
6. **Kapatma yanıtı:** Ayarlar'da "Kapatma yanıtı" bölümü düşürülen ilişkileri gösterir; **(kullanıcı)** "JSON'u kopyala" ile kopyalayıp `$RUN/canli/close-answer.json` olarak kaydeder, sonra:

   ```sh
   $M close-report --run canli --answer "$RUN/canli/close-answer.json"
   ```

   Yanıt başka bir taşımanınsa (örneğin staging'in) komut onu reddeder.
7. **(kullanıcı)** ErNation'ı açar: ekibe duyurur. Denetim: taşınan bir veritabanında hücre yazması ve taşınan bir sayfanın açık odasında düzenleme bir `ROOM_RECHECK_MS` içinde olur (F8).
8. **(kullanıcı) Notion döneminin talimatları:** sahip denetleyicinin ErNation MCP bağlantısını (OAuth ya da erişim anahtarı) onaylar; denetleyici kapatmadan sonra bu bağlantıyla yazar. Taşınan dört sayfa artık Notion'u anlatmamalı. Kimlikleri yalnız denetleyicinin özel günlüğünde durur, repoya yazılmaz:
   - `/chairman-memory` komutunu anlatan sayfa: kod bloğu `ernation-skill` dalındaki beceri metniyle değiştirilir (becerinin ErNation MCP'sini kullandığı; satır kimlikleri `PREFIX-n` ve kilit adımları aynı);
   - iki protokol sayfası (AI mekaniği ve UI geliştirici protokolleri): `formulaResult` notları çıkarılır (ErNation formül sonucunu değer olarak verir);
   - Notion çalışma kurallarını anlatan sayfa: adı "Çalışma Kuralları" olur, Notion'a özgü anlatımı ErNation'a göre güncellenir.
   Taşınan satırların alan saati (`properties_edited_at`) Notion'un son düzenleme zamanıdır, hiçbiri boş değildir: becerinin kilidi (`properties_if_unchanged_since`) taşınan satırlarda da çalışır (`worker/test/import-batch.test.ts`).
9. **Atlas ve beceri** (Plan 7'nin günlük adımları, P7-R5): **(kullanıcı)** ErNation'da Atlas için yalnız `read_content` yetenekli bir erişim anahtarı oluşturur (GDD kararının gösterdiği hesaptan, F28) ve chairman-atlas'ta `npx wrangler secret put NOTION_TOKEN` ile kaydeder; Atlas ayarında `SYNC_SOURCE: "ernation"` ve `NOTION_API: "https://ernation.chairman-atlas.workers.dev/v1"`. Uyumluluk takımı ve CI yeşilken `ernation-sync` ve `ernation-skill` dalları Atlas `main`'e birleştirilir (kullanıcı kararı 2026-12-02: yeşilken birleştirilir, sonra raporlanır; Kutay'a haber verilir). Dolum (~20 çalışma) ve bir günün istek sayıları izlenir (ErNation + Atlas < 100.000'in %30'u). `/chairman-memory` uçtan uca bir Chairman satırında denetlenir (kilit, güncelleme, günlük satırı, kilidi açma) ve bir "PREFIX-n" araması (F11).
10. **İlk canlı gün ölçümleri:**
    - D1 okumaları yeniden ölçülür (P7-R107): panelde günün "Rows read" toplamı ve soğuk Workspace DO'nun `since` sorgusu; 5 M'nin %60'ını geçerse izleme işi açılır.
    - `ernation-sql` (P7-R90, P7-R109): başlangıç işlemcisi `npx wrangler versions upload --config worker/wrangler.sql.jsonc` ile; bellek, yerel workerd'de SQL kipinin zorlayıcı sorgularıyla (`npm test -w worker -- sql`, bellek sınırı testleri) ve canlıda `npx wrangler tail ernation-sql --format json --config worker/wrangler.sql.jsonc` çıktısında `exceededMemory` sonucu olmadığıyla. Aşılırsa SQL kipi `sql_unavailable` verir ve yeni bir görev açılır.
11. Ekip: masaüstü indirme bağlantısı ve `docs/AI-KULLANIM.md` paylaşılır; herkes AI'ını ErNation MCP'sine bağlar. **(kullanıcı)** dönen bir yer tutucu kişiyi davet eder (üstlenince geçmişi onun olur).

## 6. 30 gün

1. Notion salt okunur kalır. **(kullanıcı)** geçiş günü Notion › Ayarlar › Dışa aktar › tüm çalışma alanı, HTML, "Her şey", yorumlar dahil; ZIP repoya girmez, sahibin arşivinde durur.
2. Açık sorun kalmadan 30 gün geçince **(kullanıcı)** "ErNation taşıma" entegrasyonunu kaldırır, iki anahtar zinciri kaydını siler (`security delete-generic-password -s ernation-migrate-notion -a ernation`, aynısı `ernation-migrate-import` için) ve Notion aboneliğini kapatır.
3. `$M clean` çalıştırmaların `extract/` ve `files/` klasörlerini siler (raporlar kalır).

## 7. Geri dönüş

(Şimdilik geri sarmanın tek rehberi §7.2'dir; Plan 9 genel bir geri yükleme rehberi getirince §7.2 ona işaret edecek.)

**Kural: yorumlar (ya da ErNation'da yazılan başka içerik) oluştuktan sonra geri alınmaz, ileri düzeltilir.** D1 Time Travel o andan sonraki bütün yazmaları siler; ekip ErNation'da çalışmaya başladıysa sorun bir düzeltme dağıtımıyla giderilir. Her adım Cloudflare'de ya da ErNation'da durum değiştirir: **(kullanıcı)** onaylar.

### 7.1 Kapatmadan önce: taşımayı atma (tercih edilen)

Notion hâlâ kaynaktır; sıradan ErNation düzenlemeleri korunur.

1. **Önce yükleme durur:** çalışan `load` ya da `delta` bitirilir ya da durdurulur (Ctrl-C; günlüğü kaldığı yeri tutar) ve yeniden başlatılmaz. Atma anahtarları iptal eder; süren bir yükleme 401 alır.
2. **(kullanıcı)** Ayarlar › Notion'dan taşıma › **Taşımayı at**. Onay penceresi silinecek öğe sayısını söyler. Taşımanın getirdiği her sayfa, veritabanı ve satır, dosyaları, yorumları ve odalarıyla kalıcı olarak silinir ("Kalıcı olarak sil"in yoluyla, `POST /api/import/runs/:id/discard`; sahibin web oturumu ister, içe aktarma anahtarı ve erişim anahtarları reddedilir). Pencere çağrıları bitene dek sürdürür; üç çağrı üst üste ilerlemezse durur ve hatayı söyler, yeniden basınca kaldığı yerden sürer. Odalar sıfırlanarak boşaltılır, Workspace DO taşımanın veritabanlarını unutur. Bitince değişiklik günlüğünün ve oda döneminin ikisi de değişir, taşıma "atıldı" olur ve bir daha açılmaz.
3. **D1 maliyeti ve günler** (ölçülen, `worker/test/import-discard-cost.test.ts`, P8-R105): provanın boyunda, içerikli bir taşıma (20 veritabanında 6.000 satır, 50 sayfa; her nesnenin içe aktarma kaydı, ~200 dosya ve kayıtları, 4.400 gövde kabı, 6.000 sayfa bağlantısı, sürümler, 24 yorum dizisi ve 48 yorum, aranabilir metin): **149 çağrı, ~754.000 satır okuma, ~54.000 satır yazma** (sayfa başına ~9). Atma günde en çok **60.000 satır yazar, 2,5 M satır okur** (D1'in ücretsiz planı 100.000 / 5 M; bir çağrı en çok ~20.000 yazar, ekibe en az 20.000 kalır). Sınıra gelince pencere "Bugünün D1 payı doldu" der ve durur, hiçbir şey baştan başlamaz; **03:00 TSİ'den (00:00 UTC) sonra** yeniden "Taşımayı at"a basılır, kaldığı yerden sürer. Beklenen süre tam boy bir taşıma için **bir gün** (~54.000 yazma); gövdeleri daha ağır bir taşımada iki gün. Yükleme gününde atılacaksa o günün yüklemesi yapılmaz (ikisi aynı bütçeyi paylaşır).
4. Notion kaynak olarak kalır; istenirse sonra yeni bir taşıma başlatılır (§4.3): Notion kimlikleri yeni taşıma için yenidir.
5. Taşımanın oluşturduğu teamspace'ler boşalır ama kalır; **(kullanıcı)** Ayarlar'dan arşivler. Yer tutucu kişiler kalır (listelenmez).

### 7.2 Kapatmadan sonra: D1 Time Travel (yalnız 7 gün içinde, kurala göre)

Sıra değişmez (P8-R101): **bakım açık → D1 geri yükleme → oda sıfırlama (sonunda oda dönemi) → dosya parçaları → bakım kapalı.** Bakım açıkken her yazma (uygulama, AI'lar, `/v1`, MCP, taşıma aracı) 503 `maintenance` ile bekler, okumak serbesttir (`/v1`'in POST okumaları dahil: veri kaynağı sorgusu, arama); odalar bağlantı almaz (1013), açık bağlantılar bir sonraki erişim denetiminde kapanır ve hiçbir oda D1'e gövde yazamaz. Arka planda kendiliğinden yazanlar da bekler (P8-R105): günlük cron'un hiçbir işi çalışmaz, Workspace DO'nun alarmı (veritabanı sürümleri, ilişki temizliği, dolum, yeniden hesaplama) 5 dakikada bir yeniden bakar, odaların otomatik sürümleri, okumayla yazılan `block_index` kayıtları ve yorum kimliği taşımaları reddedilir. Açık sekmeler 1013'te hemen yeniden bağlanmaz: 1 sn'den başlayıp ikiye katlanarak 30 sn'ye kadar bekler ve sayfada "Bakım yapılıyor" yazar. Böylece geri yüklemeden sonra eski belgeyi ya da önbelleği tutan hiçbir şey geri alınmış D1'e yazamaz. Odaları yeniden yükleme ve dosya parçalarını temizleme **yalnız bakım açıkken** çalışır (yoksa 409 `maintenance_required`; Ayarlar'daki düğmeler bakım kapalıyken pasiftir ve nedenini söyler).

0. **(kullanıcı)** Ekibe duyurulur; açık bütün ErNation sekmeleri ve masaüstü pencereleri kapatılır, AI ajanları, `/chairman-memory` becerisi ve Atlas durdurulur.
1. **(kullanıcı) Bakımı aç:** Ayarlar › Notion'dan taşıma › Bakım › **Bakımı aç**. En az bir dakika beklenir (`ROOM_RECHECK_MS`: açık odalar bu sürede kapanır; odaların son kopyaları en çok 30 sn sonra yazılmak istenir ve reddedilir).
2. **(kullanıcı) D1 geri yükleme, ardından hemen bakım bayrağı ve değişiklik günlüğünün dönemi.** Geri yüklenen D1'de bakım bayrağı yoktur (yer imi ondan öncedir): aynı satırda yeniden yazılır, arada geçen birkaç saniye dışında yazmalar bekler. Dönem, istemcileri ve Web Atlas'ı baştan okutur (P7-R108). Yer imi `$RUN/canli/bookmarks.txt`'ten seçilir (kapatmadan önceki son yer imi, §5.2):

   ```sh
   npx wrangler d1 time-travel restore ernation --bookmark=<yer imi> --config worker/wrangler.jsonc \
     && npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "INSERT INTO meta (key, value) VALUES ('maintenance', '1') ON CONFLICT (key) DO UPDATE SET value = '1'; UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'epoch'"
   ```

3. **(kullanıcı) Odaları D1'den yeniden yükle:** Ayarlar › Notion'dan taşıma › Bakım › **Odaları D1'den yeniden yükle** (`POST /api/workspace/rooms/reset`, sahibin web oturumu; yalnız bakım açıkken, P8-R105: bakım kapalıyken geri yüklenen dönemi taşıyan bir cihaz kopyası, son dönem değişmeden sıfırlanmış bir odaya bağlanıp geri alınan düzenlemeleri geri getirebilirdi). Bir oda D1'den yalnız kendi kopyası boşken yüklenir: D1 geri yüklemesi odalara ulaşmaz. İlk çağrı Workspace DO'sunun önbelleğini bırakır (önbellek sürümlerin hep büyüdüğüne güvenir) ve geri sarılan andan sonra öğrendiği geçici durumu da siler (`Workspace.resetAfterRewind`, P9-R63: sürüm anlık görüntüleri, çoğaltma/form/içe aktarma günlükleri, taşıma temizliği, bekleyen yeniden hesaplamalar; ilişki temizliği D1'deki `purged_rows`tan yeniden kurulur, her veritabanının hesaplı değerleri bakım bitince bir kez yeniden hesaplanır); her çağrı sıradaki 40 sayfanın odasını boşaltır, açık bağlantılarını 4410 (`stale`) ile kapatır (cihaz kopyasını bırakıp yeniden yükler, "silindi" demez) ve yerini sunucuda tutar: hata olursa yeniden basınca kaldığı yerden sürer, üç çağrı üst üste ilerlemezse pencere durur ve söyler. **Son çağrı oda dönemini yeni, rastgele bir değere taşır** (`bumpRoomsEpoch`; asla `+1` değil, P9-R57: geri sarılmış bir D1'de `+1`, geri sarılan andan sonra yapılmış cihaz kopyalarının zaten taşıdığı değere düşer ve onların eski düzenlemeleri odaya geri akar). Sıfırlama yarıda kalır ve elle dönem gerekirse:

   ```sh
   npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "UPDATE meta SET value = lower(hex(randomblob(8))) WHERE key = 'rooms_epoch'"
   ```

   Bir oda D1'den yeniden yüklenirken yorum dizileri D1'den kurulur ve metne bağlı yorumların işaretleri (vurgular) alıntılarına yeniden konur (P9-R62); alıntısı artık metinde olmayan dizi odada kalır, vurgusuz (D1'de durur). Her odanın D1'e gönderdiği her toplu yazma ayrıca oda dönemi koruması taşır (P9-R64): oda dönemi odanın bildiğinden farklıysa yazma hiç yapılmaz, oda kendini sıfırlar ve bağlantılarını 4410 ile kapatır. Bu yüzden bir geri sarma sonrasında eski belgeyi tutan bir oda, bakım bayrağı unutulsa bile geri alınmış D1'e yazamaz.
4. **(kullanıcı) Sahipsiz dosya parçaları:** yer iminden sonra yüklenen dosyaların parçaları Files DO'larında kalır, `files` satırları geri yüklemeyle gider; hiçbir temizlik onlara ulaşmaz (D1'de olmayan bir sayfayı hiçbir çöp ya da cron silmez), kendiliğinden hiç gitmezler. Ayarlar › Bakım › **Sahipsiz dosya parçalarını temizle** (`POST /api/workspace/files/reconcile`; yalnız bakım açıkken, sahibin web oturumu, çağrı başına en çok 6.000 dosya kimliği, kaldığı yerden sürer) D1'de satırı olmayan dosyaların parçalarını siler. Sekiz shard'ın hepsini tarar (P8-R105): yer iminden sonra ilk kez kullanılan bir shard geri yüklenen `file_shards`'ta yoktur. Shard sayaçları D1'den gelir, geri yüklemeyle zaten doğrudur.
5. **(kullanıcı) Bakımı kapat:** Ayarlar › Bakım › **Bakımı kapat**. Sonra ekibe duyurulur; AI'lar ve Atlas yeniden başlatılır.
6. Geri yüklenen D1'de taşıma yeniden açıktır (taşınan sayfalar "Taşınıyor"). **(kullanıcı)** Notion'daki kilitleri ve teamspace erişimini geri açar; Atlas ve beceri `SYNC_SOURCE: "notion"`'a döner. Taşınan içerik istenmiyorsa §7.1 ile atılır; istenirse sonra yeniden kapatılır.

D1 Time Travel'ı taşımanın açılışından öncesine götürmek kullanılmaz: taşınan sayfaların kimlikleri D1'den çıkar ama odaları kalır, oda sıfırlama onları bulamaz ve aynı kimliklerle yapılacak bir yeniden taşıma eski oda kopyalarına düşer. Kapatmadan önce geri dönüş §7.1'dir.
