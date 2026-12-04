# Yedek el kitabı

Bu dosya yedek, geri yükleme ve geri sarma adımlarının el kitabıdır. Yedek deposunun adı her yerde `<yedek-deposu>` olarak yazılır; gerçek adı bu depoda geçmez. Her adım Cloudflare'de ya da ErNation'da durum değiştirir: **(sahip)** işaretli adımları siz yaparsınız; bir gizli değer isteyen hiçbir adımı yapay zekâ ya da betik sizin yerinize çalıştırmaz. Hiçbir komutun çıktısına bir hücre değeri, sayfa başlığı ya da dosya adı girmez; yalnız sayılar, tablo adları ve kimlikler.

Bakım, Plan 8'in sahip bayrağıdır (`meta.maintenance`): Ayarlar › Notion'dan taşıma › Bakım › **Bakımı aç / Bakımı kapat**. Açıkken uygulamanın, AI'ların, `/v1`'in ve MCP'nin her yazması 503 `maintenance` ile bekler, okumak serbesttir, odalar bağlantı almaz ve arka plan yazanlar (günlük cron, Workspace DO alarmı) bekler. Yedek anahtarı bakımdan etkilenmez. Geri yükleme için ayrıca `RESTORE_MODE` (Worker secret'ı, değeri `on`) vardır: açıkken çalışma alanı aynı biçimde salt okunurdur ve yalnız yedek anahtarının geri yükleme yolları açılır (§3).

## 0. Ne yedekleniyor, ne yedeklenmiyor

- **Yedeklenen:** D1'in bütün tabloları (kullanıcılar, sayfalar, veritabanları, görünümler, yorumlar, bildirimler, sayfa bağlantıları, blok dizini, Notion içe aktarma kayıtları, geçmiş sürümleri…), değişiklik günlüğü (`changes`), dosya baytları (her dosya kendi shard'ından), D1 kopyası geride kalan odaların tam durumu ve D1 göçlerinin adları ile SHA-256 özetleri. Hepsi `age` ile iki alıcıya şifrelenir; deponun kendisi özel bir GitHub deposudur.
- **Yedeklenmeyen:** `ernation-sql` Worker'ı hiçbir veri tutmaz, yedeklenmez. `/v1/file_uploads` ile yüklenip henüz bir sayfaya eklenmemiş dosyalar (bir saat yaşarlar) yedeklenmez; geri yüklemenin kapanışı bunların `files` satırlarını siler. Oturumlar, giriş denemesi sayaçları, masaüstü devirleri ve OAuth izinleri (KV yedeklenmediği için) yedeklenmez; geri yüklemeden sonra herkes yeniden giriş yapar, AI bağlayıcıları yeniden bağlanır.
- **Türetilen tablolar yedeklenmez, kapanışta yeniden kurulur (P9-R90):** `row_access` (satır erişim izinleri, Plan 5b) ve `relation_refs` (ilişki değerlerinin ters dizini) sayfalardan ve veritabanlarından tetikleyicilerle türer. Geceye girmezler; geri yüklemenin kapanışı `databases.row_access_spec`, `row_access`, `pages.row_granted` ve `relation_refs`'i geri yüklenen sayfalardan kurar, ardından arama dizinini yeniden kurar (dizin `row_granted`'ı okur). Yeni bir tetikleyici tablo eklenirse `worker/test/backup-catalog-classes.test.ts` adlandırılana kadar kırılır.
- **Geri dönüşte kaybolanlar:** cihazlardaki henüz gönderilmemiş düzenlemeler (Plan 8'in bayat bildirimi cihaz kopyasını atar) ve Workspace DO'da bekleyen veritabanı sürümleri (en çok 10 dakika) atılır.
- **D1 Time Travel geri almaz:** `OAUTH_KV`, Files DO parçaları (noktadan sonra yüklenen dosyalar sahipsiz parça olur) ve cihaz kopyaları.
- **Kalıcı olarak silinen sayfalar** şifreli yedeklerde en çok 6 ay kalır; geri yükleme o geceye döner. Bir geri yükleme `purged_rows`'u korur.

## 1. Zaman yolculuğu (son 7 gün; tek geri sarma el kitabı)

Her D1 geri sarması aynı yoldan geçer; yoksa geride kalmış bir oda kendi (daha yeni) gövdesini geri sarılmış satırın üstüne yazardı. Sıra değişmez: **bakım açık → D1 geri yükleme → oda sıfırlama → dönem değişimi → bakım kapalı.** Komutlar repo kökünden çalışır; `<adres>` = `https://ernation.chairman-atlas.workers.dev`.

1. **(sahip)** Ekibe duyurun; açık bütün ErNation sekmelerini ve masaüstü pencerelerini kapatın; AI ajanlarını durdurun. **Bakımı açın:** Ayarlar › Notion'dan taşıma › Bakım › **Bakımı aç**. En az bir dakika bekleyin (açık odalar bu sürede kapanır).
2. **(sahip)** Geri yüklenecek anı seçin ve geri yükleyin. Yazdığı **undo yer imini saklayın**. Geri yüklenen D1'de bakım bayrağı yoktur (yer imi ondan önceydi): aynı satırda yeniden yazın.

   ```sh
   npx wrangler d1 time-travel info ernation --config worker/wrangler.jsonc
   npx wrangler d1 time-travel restore ernation --timestamp=<an> --config worker/wrangler.jsonc \
     && npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "INSERT INTO meta (key, value) VALUES ('maintenance', '1') ON CONFLICT (key) DO UPDATE SET value = '1'"
   ```

   **Birkaç saniyelik boşluk:** geri yükleme bitip `&&` bakım bayrağını yeniden yazana kadar bayrak yoktur. Bu saniyelerde, bakımın daha önce reddettiği kopyasını yeniden deneyen bir oda geri sarılan andan sonraki gövdesini satırın üstüne yazabilir (adım 5 onu odaya geri yükler). Bayrak yazıldıktan hemen sonra denetleyin; `<an-ms>`, geri sarılan an (milisaniye):

   ```sh
   npx wrangler d1 execute ernation --remote --config worker/wrangler.jsonc --command "SELECT COUNT(*) AS n FROM pages WHERE content_edited_at > <an-ms>"
   ```

   `n` 0 değilse adım 2'yi aynı anla bir kez daha çalıştırın (bakım artık açık olduğundan ikinci geri yüklemeden sonra hiçbir oda kopyası inmez) ve denetimi yineleyin.

3. **(sahip)** Yer iminden sonra eklenen göçler geri yüklenen D1'de yoktur; uygulayın:

   ```sh
   npx wrangler d1 migrations apply ernation --remote --config worker/wrangler.jsonc
   ```

4. **(sahip)** Workspace DO'nun önbelleğini ve geri sarılan andan sonra öğrendiği geçici durumu bıraktırın (yedek anahtarıyla; anahtar ortam değişkeninden okunur ve curl'e komut satırıyla değil standart girdiyle verilir). Bu yol ve adım 5'teki oda sıfırlaması yalnız bakım açıkken ya da `RESTORE_MODE` açıkken çalışır; aksi hâlde `409 maintenance_required` der (gecelik yedeğin anahtarı canlı çalışma alanını sıfırlayamaz):

   ```sh
   printf 'Authorization: Bearer %s' "$ERNATION_BACKUP_KEY" | curl -sS -X POST -H @- <adres>/api/backup/workspace/reset
   ```

5. **(sahip)** Odaları D1'den yeniden yükletin: `done` diyene kadar döner, kaldığı yerden sürer (aynı iş, Ayarlar › Notion'dan taşıma › Bakım › **Odaları D1'den yeniden yükle** düğmesiyle de yapılır). Odalar, kendi kopyaları boşken D1'den yüklenir; D1 geri yüklemesi odalara ulaşmaz.

   ```sh
   npx tsx tools/backup/src/cli.ts reset-rooms --target <adres>
   ```

6. **(sahip)** Değişiklik günlüğünün ve oda döneminin ikisini birden yeni, rastgele değerlere taşıyın (asla `+1`: geri sarılmış bir D1'de `+1`, geri sarılan andan sonra yapılmış cihaz kopyalarının taşıdığı değere düşer). Aşağıdaki komut, çıktısını verir; onu çalıştırın:

   ```sh
   npx tsx tools/backup/src/cli.ts rewind-sql
   ```

7. **(sahip)** Dosya baytlarını denetleyin: yer iminden sonra yüklenen dosyaların parçaları sahipsiz kalır (yalnız sayılır, silinmez), yer iminden önce yüklenenlerin baytları yerindedir. Eksik baytlar yedekten yazılır:

   ```sh
   GITHUB_TOKEN=$(gh auth token) AGE_IDENTITY=<kimlik-dosyası> npx tsx tools/backup/src/cli.ts heal --target <adres> --store github:<yedek-deposu>
   ```

8. **(sahip) Bakımı kapatın:** Ayarlar › Notion'dan taşıma › Bakım › **Bakımı kapat**. Ekibe duyurun; AI'lar ve Atlas yeniden başlatılır.

Adım 6'dan sonra cihazlardaki kopyalar Plan 8'in bayat bildirimiyle atılır ve sayfalar sunucudan yüklenir. Ayrıntılı gerekçeler (bakım bayrağının neleri durdurduğu, oda dönemi koruması) tasarım belgesinin §9 ve §13 bölümlerindedir.

## 2. Tek sayfa: geçmiş ve çöp kutusu

Tek bir sayfayı geri getirmek için D1'i geri sarmayın: sayfanın sürüm geçmişinden (Sayfa › Geçmiş) bir sürümü geri yükleyin; çöpteki bir sayfa 30 gün boyunca Çöp kutusu'ndan geri gelir. Kalıcı silinmiş bir sayfa yalnız şifreli yedekte durur (§0): o gecenin geri yüklemesini bir **deneme** çalışma alanına yapıp (§4, `--files-max-bytes` ile) sayfayı oradan kopyalayın.

## 3. Felaket: D1 gitti, yeni bir D1'e geri yükleme

Hiç eski bir commit'e dönmeyin: D1 göçleri kodun önünde koşar, eski kod yeni şemayı tanımaz. `main`'in en yeni halini kullanın. Geri yükleme günlük D1 yazma bütçesiyle (varsayılan 50.000 satır) günlere yayılır; bütçe dolunca komut **75** koduyla çıkar, "Günlük D1 yazma bütçesi doldu ({n}); 03:00'ten (TSİ) sonra aynı komutla devam edin." der ve aynı komutla kaldığı yerden sürer.

1. **(sahip)** `main`'e birleştirmeyi durdurun (Workers Builds dağıtımları duraklatın ya da dal korumasını kapatmadan kimseye birleştirmeyin). Yedek deposunda `yedek` iş akışını da duraklatın (Actions › yedek › **Disable workflow**); unutulsa bile gecelik yedek, hedefte geri yükleme açıkken (`RESTORE_MODE` ya da açık bir geri yükleme) hiçbir şey okumadan, budamadan ve raporlamadan atlanır ve çalışmaya "Yedek atlandı: hedefte açık bir geri yükleme var" uyarısını yazar; sabah izlemesi eksik geceyi her gün bildirir. Bittiğinde (adım 8'den sonra) iş akışını yeniden açın.
2. **(sahip)** Yeni D1'i açın ve kimliğini not edin:

   ```sh
   npx wrangler d1 create ernation-yeni
   ```

3. **(sahip)** Temiz bir `main` checkout'unda `worker/wrangler.jsonc`'in D1 bloğunda `database_name` ve `database_id` değerlerini yenisiyle değiştirin (**henüz commit etmeyin**) ve yedeğin göçlerini uygulayın (göçler yedeğin kümesiyle birebir aynı olmalıdır; aksi hâlde komut "Bu yedeğin göçü {ad} bu depoda yok ya da içeriği farklı." der ve hiçbir şey yazmaz):

   ```sh
   GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts migrate --manifest newest --store github:<yedek-deposu> --upto manifest --remote --d1 ernation-yeni
   ```

4. **(sahip)** Yeni D1 sunulmadan **önce** gizli değerleri yeniden koyun (değerleri komut sorar; kimseye göstermeyin). `RESTORE_MODE` en önce gelir: yeni D1 ilk sunulduğu andan itibaren salt okunur olur; aksi hâlde aradaki ilk giriş ya da ilk-sahip kaydı bir `users` satırı oluşturur ve geri yükleme `restore_target_not_empty` ile reddedilir (D1'i silip yeniden oluşturmak gerekir): `RESTORE_MODE` (değer `on`), `BACKUP_KEY_SHA256` (yedek anahtarının SHA-256'sı) ve `FILE_URL_SECRET` (daha önce verilmiş imzalı adresler çalışmaz olur, sorun değil):

   ```sh
   npx wrangler secret put RESTORE_MODE --config worker/wrangler.jsonc
   ```

5. **(sahip)** İki Worker'ı sırayla dağıtın (önce `ernation-sql`; KURULUM §4–5; bu dağıtımda göç adımı yoktur):

   ```sh
   npx wrangler deploy --config worker/wrangler.sql.jsonc
   npx wrangler deploy --config worker/wrangler.jsonc
   ```

6. **(sahip)** Günlerce, `done` diyene kadar aynı komut (kimlik dosyası yalnız yolla verilir; içeriği hiçbir yere yazılmaz). Açık bir geri yükleme başka bir geceyle sürdürülmez (`restore_manifest_mismatch`). Odalar varsayılan olarak sıfırlanır (yeni oda dönemi, her oda boşaltılır); yalnız bilerek atlamak için `--no-reset-rooms`. Geri yükleme başlarken geceyi yedek deposunda sabitler (`geri-yukleme/<gece>.acik`: budama o geceyi ve parçalarını silmez) ve bitince sabitlemeyi kaldırır; yarıda bırakılan bir geri yüklemenin sabitlemesini elle silin (Releases › `geri-yukleme`). Gece tek bir an değildir: okunurken silinmiş bir üst satırın alt satırları (ör. kalıcı silinmiş bir sayfanın sık kullanılanı) geri yüklenmez, çıktıda "bırakılan satırlar" olarak sayılır ve listesi `reports/<gece>/restore-dropped.json` dosyasındadır:

   ```sh
   GITHUB_TOKEN=$(gh auth token) AGE_IDENTITY=<kimlik-dosyası> npx tsx tools/backup/src/cli.ts restore --target <adres> --store github:<yedek-deposu>
   ```

7. **(sahip)** Doğrulayın; rapor `report.md` olarak çalışma klasörüne yazılır (konumu çıktıda). Geri yüklemenin bıraktığı satırlar fark sayılmaz, "Bırakılan satırlar" başlığında listelenir. Çıkış kodu 0 yalnız fark yokken:

   ```sh
   GITHUB_TOKEN=$(gh auth token) AGE_IDENTITY=<kimlik-dosyası> npx tsx tools/backup/src/cli.ts check --target <adres> --store github:<yedek-deposu>
   ```

8. **(sahip)** Yedekte olmayan sonraki göçleri uygulayın, yeni `database_id`'yi `main`'e commit edin (Workers Builds her zamanki gibi dağıtır) ve geri yükleme modunu kapatın:

   ```sh
   GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts migrate --manifest newest --store github:<yedek-deposu> --upto all --remote --d1 ernation-yeni
   npx wrangler secret delete RESTORE_MODE --config worker/wrangler.jsonc
   ```

9. Herkes yeniden giriş yapar; AI bağlayıcıları yeniden bağlanır. Dosyalar eksik kaldıysa §1 adım 7'deki `heal`.

## 4. Aylık prova ve hazırlık kontrolü

**Yerel prova** (`npm run drill`): en yeni geceyi geçici, yerel bir ErNation'a (iki Worker, `RESTORE_MODE=on`) geri yükler, `check` çalıştırır, sonraki göçleri uygular ("Sonraki göçler sorunsuz uygulandı: {n}"; bir hata fark sayılır), sonucu Ayarlar › Yedekler'e bildirir ve geçici klasörü siler. Üç ayda bir (ya da `--export-crosscheck` ile) üretimin kapı dökümünü Cloudflare'in kendi dışa aktarmasıyla karşılaştırır; dışa aktarma D1'i kısa süre kilitler, gece yapın. Gerekenler: yedek anahtarı (`ERNATION_BACKUP_KEY` ya da Keychain), `AGE_IDENTITY` (kimlik dosyasının yolu), `GITHUB_TOKEN`.

```sh
GITHUB_TOKEN=$(gh auth token) AGE_IDENTITY=<kimlik-dosyası> ERNATION_BACKUP_REPO=<yedek-deposu> npm run drill
```

**Staging kontrolü** (`--env staging`; gerçek bir Worker'da, yerel olmayan bir deneme): staging Worker'ına `RESTORE_MODE` koyun (`npx wrangler secret put RESTORE_MODE --env staging`), şemayı yedeğinkine getirin, dosyaları sınırlayarak geri yükleyin, doğrulayın, sonraki göçleri uygulayın, modu kapatın ve temizleyin:

```sh
GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts migrate --manifest newest --store github:<yedek-deposu> --upto manifest --remote --env staging --d1 ernation-staging
AGE_IDENTITY=<kimlik-dosyası> GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts restore --target <staging-adresi> --store github:<yedek-deposu> --files-max-bytes 200000000
AGE_IDENTITY=<kimlik-dosyası> GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts check --target <staging-adresi> --store github:<yedek-deposu>
GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts migrate --manifest newest --store github:<yedek-deposu> --upto all --remote --env staging --d1 ernation-staging
npx wrangler secret delete RESTORE_MODE --env staging
```

Staging'in D1'i boş olmalıdır (geri yükleme boş olmayan hedefi 409 `restore_target_not_empty` ile reddeder); işiniz bitince staging D1'ini silip yeniden oluşturun.

## 5. Anahtarlar

- **İki `age` kimliği:** biri günlük kullanım, biri kurtarma (basılı ve ayrı bir yerde). Depo değişkeni `AGE_RECIPIENTS` ikisinin de **genel** anahtarlarını tutar; özel anahtarlar hiçbir yere yazılmaz.
- **Yedek anahtarı döndürme:** iki aşamalı betik, bir adımda hata olsa da çalışan bir anahtar kalır: `tools/backup/scripts/new-backup-key.sh <yedek-deposu> [--staging]`.
- **Emekli bir `age` anahtarı**, onunla şifrelenmiş son gece budanana kadar (6 ay) saklanır.

## 6. Yerel kopya

`mirror` komutu depodaki geceleri yerel bir klasöre kopyalar (depoyu asla budamaz; kendi klasörünü aynı hızla budar):

```sh
GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts mirror --store github:<yedek-deposu> --to <klasör>
```

## 7. Sorun giderme

- **Çıkış kodları:** 0 tamam; 1 başarısız (kod çıktıda) ya da `check` fark buldu; 75 günlük D1 yazma bütçesi doldu (`restore` aynı komutla devam eder).
- **`age_decrypt_failed`:** kimlik dosyası bu gecenin alıcısına ait değil; öbür kimliği deneyin. Hiçbir istek atılmadan durur.
- **`restore_schema_mismatch`:** yedeğin bir göçü bu checkout'ta yok ya da içeriği farklı; yedeğin alındığı döneme ait `main`'i alın. Daha yeni göçler olması sorun değildir.
- **`migration_unknown`:** gece yedeği, `main`'de bulunmayan bir göç adı gördü; göçün dosyası `main`'e eklenmeden o gece alınamaz.
- **`prune_limit`, `prune_store_shrank` (budama reddi):** hiçbir şey silinmedi; deponun listesi eksik ya da kısaldı. Elle silinen bir gece için bölümün sonundaki `forget-night`.
- **`restore_target_not_empty`:** hedefte kullanıcı var; geri yükleme yalnız boş bir veritabanına yapılır.
- **`room_not_empty`:** oda boş değil; önce `reset-rooms`.
- **`maintenance_required`** (`/api/backup/rooms/reset`, `/api/backup/workspace/reset`, `reset-rooms`): bu sıfırlamalar yalnız bakım ya da `RESTORE_MODE` açıkken çalışır; §1'de önce bakımı açın.
- **"Yedek atlandı: hedefte açık bir geri yükleme var":** hedefte `RESTORE_MODE` açık ya da kapanmamış bir geri yükleme var; o gece hiçbir şey alınmaz ve budanmaz. Geri yükleme bittiyse `RESTORE_MODE`'u silin (§3 adım 8).
- **"tutarlılık: … satırın üst satırı yok, … eş tutmuyor":** gece okunurken yapılan yazılar yüzünden bazı satırlar ilk okumada tutmadı; ilgili tablolar bir kez daha okundu ve kalanlar gecenin manifest'ine (`consistency`) yazıldı. Gece geçerlidir; geri yükleme üst satırı olmayan satırları bırakır ve listeler (§3 adım 6). Sık görülürse gece yedeğini içe aktarmanın çalıştığı saatlerden uzak tutun.
- **`restore_manifest_mismatch`:** hedefte başka bir gecenin geri yüklemesi açık; o geceyle sürdürün ya da D1'i silip yeniden oluşturun.
- **Şifresi çözülmüş geçici dosyalar:** geri yükleme günlerce sürerken `<çalışma-klasörü>/restore/<gece>` çalışma alanının açık metnini tutar. Tamamlanan geri yükleme bu klasörü kendisi siler; bırakılan ya da yarıda kalan bir geri yüklemeden sonra `<çalışma-klasörü>/restore` klasörünü silin. `check`, `heal` ve `migrate`'in `tools/backup/.tmp` altındaki geçici klasörleri komut bitince, SIGINT/SIGTERM'de ve (SIGKILL sonrası) bir sonraki komutun başında silinir.
- **Elle yedek** (araç çalışmazsa): her `full` tablo için `npx wrangler d1 export ernation --remote --table <tablo> --no-schema --output <dosya>`; şema `worker/migrations`'tandır. Dışa aktarma D1'i kilitler: ekibin uyuduğu saatte yapın.


## 8. Elle silinmiş bir geceyi unutmak (`forget-night`)

Her gece, budamadan önce, saklanan gecelerin listede eksiksiz durduğunu denetler. Bir önceki gecenin kaydındaki (`store_nights`) ve hâlâ saklanması gereken bir gece listede yoksa hiçbir şey silinmez ve gece yedeği `prune_listing_incomplete` uyarısıyla biter. Liste geçici olarak eksik geldiyse ertesi gece kendiliğinden düzelir.

Bir gece GitHub arayüzünden elle silindiyse uyarı, o gece saklama süresinden çıkana kadar (en çok 6 ay) her gece tekrarlanır ve bu sürede budama yapılmaz. Bunu durdurmak için o geceyi unutun:

```sh
GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts forget-night --store github:<yedek-deposu> 2026-11-22
```

Tarih yerine gecenin tam adı da verilebilir (`gece-2026-11-22-2`).

Komutun yaptıkları:

- **Kayıt:** `unutulan` sürümüne `gece-…unutuldu` adında tek bir kayıt yazar. Gece bundan sonra beklenmez.
- **Silme yok:** komut kendisi hiçbir şeyi silmez. O gecenin tek başına tuttuğu parçaları sıradaki gecelerin olağan, adım adım budaması siler. Kaydın kendisi de, en yeni gecenin kaydı o geceyi artık anmadığında budamayla silinir.
- **Çıktı:** yaptığını tek satırla yazar: `unutuldu: gece-… (kayıt: unutulan/….unutuldu; hiçbir şey silinmedi)`.

Komutun reddettiği durumlar (çıkış kodu 1, hiçbir şey yazılmaz):

- **Gece hâlâ depoda:** `unutulamadı: gece-… hâlâ depoda`. Gece gerçekten silinmediyse unutulacak bir şey yoktur.
- **Gece hiçbir kayıtta yok:** `unutulamadı: gece-… hiçbir kayıtta yok`.
- **Daha sonraki saklanan bir gece o gecenin parçalarına dayanıyor:** `unutulamadı: gece-…; şu geceler onun parçalarına dayanıyor: …`. Bu durumda o geceler de geri yüklenemez durumdadır. İzleme (`izle`) eksik parçaları adlarıyla bildirir. Önce o gecelerin durumunu çözün; gerekirse onları da elle silip sırayla, en yeniden başlayarak unutun.
