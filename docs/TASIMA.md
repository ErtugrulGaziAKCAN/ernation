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
3. **(kullanıcı) MCP'nin gösteremediği kararlar:** her Notion teamspace'inin hedefi (var olan bir ErNation teamspace'i ya da yeni, F26); başkasına ait kökün yeri ve sizin erişim seviyeniz (F27; "Noyan Fixes&Features"); GDD kataloğunun yeri (`space_override` ile teamspace'e taşımak ya da özel bırakmak, F28); paylaşım seviyeleri MCP'de görünmüyorsa her paylaşımın seviyesi; tam genişlik sayfalar.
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

2. Yerel sahip: docs/KURULUM.md §4'teki davet, `http://localhost:8787` ile ve kurulum anahtarı bu dosyadan (`set -a; . "$RUN/prova/.dev.vars"; set +a`); Ayarlar › Notion'dan taşıma › Taşımayı başlat; anahtar anahtar zincirine (`-U` var olanın üstüne yazar):

   ```sh
   security add-generic-password -U -s ernation-migrate-import -a ernation -w
   ```

   Ekip arkadaşları yerelde yoktur: provada `people.json` `placeholders` her kişiyi listeler (yalnız `prova` klasöründe).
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

   Her ifadenin okuduğu satır, alt ağacı ve sınırı (12 × max(alt ağaç, 200)) yazılır; sınırı aşan ifade adıyla listelenir ve komut 1 ile çıkar. Her tuzak canlı yüklemeden önce yeni bir görevde `+` ipucuyla düzeltilir, birleştirilir ve dağıtılır.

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
   - Eşzamanlı yazma gecikmesi (F29): bir parça yüklenirken taşınmamış bir veritabanında aynı hücreye ~50 yazma (staging'de oluşturulan bir erişim anahtarıyla `PATCH /api/pages/<satır>/properties`, `curl -w '%{time_total}'`); p95 < 300 ms.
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
   { "targets": { "production": "https://ernation.chairman-atlas.workers.dev" }, "measuredRowsPerPage": 17, "batchWriteReserve": 600, "otherWritesPerDay": null }
   ```

   (ölçülen değerler staging'den; `uidPrefixes` provadaki gibi).
3. **(kullanıcı)** Ayarlar › Notion'dan taşıma › Taşımayı başlat (canlı, sahibin web oturumu); anahtar: `security add-generic-password -U -s ernation-migrate-import -a ernation -w`. Bundan sonra taşınan sayfalar "Taşınıyor" işaretiyle salt okunurdur; ErNation'ın geri kalanı kullanılmaya devam eder (P8-R2). Ekip taşınan içeriği geçişe dek Notion'da düzenlemeyi sürdürür.
4. Okuma ve denetim (`preflight` bütün denetimlerden geçmeden yükleme yapılmaz):

   ```sh
   $M extract --run canli
   $M preflight --run canli --target production
   ```

5. **Her yükleme gününden önce (kullanıcı):** Cloudflare paneli › Storage & databases › D1 › her veritabanının Metrics sekmesi: son 3 günün "Rows written" değerleri (ErNation ve Atlas'ın D1'i, staging duruyorsa o da). Denetleyici en yüksek günün, içe aktarmanın kendi yazmaları çıkarılmış toplamını `otherWritesPerDay`'e yazar (F30); bütçe `min(70.000, 100.000 − otherWritesPerDay − 10.000)` olur.
6. Her gün, bitene dek (bütçe dolunca 75 koduyla durur; 03:00 TSİ'den sonra aynı komut kaldığı yerden sürer; hesaplama 00:00–07:00 penceresinde kendiliğinden):

   ```sh
   $M load --run canli --target production
   ```

   Sonra `$M verify --run canli --accept "$RUN/canli/accepted.json"`.
7. Her sabah: `GET /api/import/status` (Ayarlar'daki sayılar) "Salt okunur sayfa"nın büyüdüğünü, Worker günlüklerinde `import_locked`'ın yalnız taşınan kimliklerde olduğunu gösterir (`npx wrangler tail ernation --format json --config worker/wrangler.jsonc`); sıradan bir yazma reddedilmez.

## 5. Geçiş günü

1. **(kullanıcı)** saati seçer ve ekibe duyurur; ekip o saatten kapatmanın sonuna dek Notion'da da ErNation'da da düzenleme yapmaz (düzenleme dondurması: kapatma oda dönemini değiştirir, dönemin üstünden açık kalan sekmenin gönderilmemiş düzenlemesi kaybolur, P8-R84). Açık bütün sekmeler ve masaüstü pencereleri kapatılır ya da yenilenir.
2. **(kullanıcı)** Notion'u dondurur: her üst düzey sayfa ve veritabanında ••• › Kilitle; teamspace'in varsayılan erişimi "Görüntüleyebilir".
3. Son fark (her sayfanın yorumları yeniden okunur) ve sıfır farkla doğrulama:

   ```sh
   $M delta --run canli --target production --comments-sweep
   $M verify --run canli --accept "$RUN/canli/accepted.json"
   ```

   **(kullanıcı)** desteklenmeyenler listesini (`api_unavailable`, `phase2`) adıyla `accepted.json`'da kabul eder (P8-R4, F32).
4. Bütçe denetimi: günün kalan bütçesi kapatmayı (taşınan sayfa başına ~2 satır), taşınan her veritabanının taban sürümünü ve Atlas'ın baştan dolumunu karşılamalı; karşılamıyorsa kapatma ertesi güne kalır.
5. **(kullanıcı)** Ayarlar › Notion'dan taşıma › Taşımayı bitir. Kapatma işareti D1'den, DO önbelleğinden ve odalardan kaldırır, taban sürümleri yazar, değişiklik günlüğünün dönemini ve oda dönemini değiştirir (bunlar kapatmanın kendi adımlarıdır; elle komut gerekmez). Yarıda kalırsa "Taşımayı bitir" yeniden basılır, kalan adımlar tamamlanır.
6. **Kapatma yanıtı:** Ayarlar'da "Kapatma yanıtı" bölümü düşürülen ilişkileri gösterir; **(kullanıcı)** "JSON'u kopyala" ile kopyalayıp `$RUN/canli/close-answer.json` olarak kaydeder, sonra:

   ```sh
   $M close-report --run canli --answer "$RUN/canli/close-answer.json"
   ```

7. Denetim: taşınan bir veritabanında hücre yazması ve taşınan bir sayfanın açık odasında düzenleme bir `ROOM_RECHECK_MS` içinde olur (F8).
8. **"/chairman-memory komutu" sayfası** (artık ErNation'da) ErNation'ı anlatacak biçimde güncellenir: becerinin ErNation MCP'sini kullandığı, satır kimliklerinin (`PREFIX-n`) ve kilit adımlarının aynı kaldığı.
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

**Kural: yorumlar (ya da ErNation'da yazılan başka içerik) oluştuktan sonra geri alınmaz, ileri düzeltilir.** D1 Time Travel o andan sonraki bütün yazmaları siler; ekip ErNation'da çalışmaya başladıysa sorun bir düzeltme dağıtımıyla giderilir.

Her geri dönüş yolu iki dönem değişikliğiyle biter. **Değişiklik günlüğünün dönemi** — her D1 Time Travel geri yüklemesinden hemen sonra (istemciler ve Web Atlas ağacı baştan okur, P7-R108):

```sh
npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'epoch'"
```

**Oda dönemi** (cihazlardaki eski kopyalar ve açık sayfalar odaya yazamaz, F24; kapatma bunu kendisi yapar, elle komut yalnız geri dönüşte):

```sh
npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rooms_epoch'"
```

1. **Kapatmadan önce** (Notion hâlâ kaynak):
   - Tercih edilen: taşınan içerik çöpe gönderilir (`pages.import_run` = çalıştırma; kökler çöpe gidince altları da gider) ve oda dönemi değiştirilir. Sıradan ErNation düzenlemeleri korunur. Çöpten kalıcı silinen bir öğe yeniden içe aktarılamaz: kimliği başına `import_target_purged` ile reddedilir.
   - Son çare: D1 Time Travel ile çalıştırmanın açılışından öncesine (`npx wrangler d1 time-travel restore ernation --timestamp <ISO zaman> --config worker/wrangler.jsonc`), sonra iki dönem değişikliği. O andan sonraki sıradan ErNation düzenlemeleri de kaybolur.
2. **Kapatmadan sonra** (yalnız 7 gün içinde ve yukarıdaki kurala göre içerik oluşmadan): D1 Time Travel ile kapatmanın öncesine, iki dönem değişikliği, **(kullanıcı)** Notion'daki kilitleri ve teamspace erişimini geri açar; Atlas ve beceri `SYNC_SOURCE: "notion"`'a döner.
