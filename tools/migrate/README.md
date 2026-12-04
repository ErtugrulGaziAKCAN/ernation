# tools/migrate

Notion çalışma alanını ErNation'a bir kez taşıyan yerel komut satırı aracı (Plan 8). Kullanıcının Mac'inde çalışır; Notion'u **yalnız okur**.

```sh
npm run migrate -w tools/migrate -- <komut> --run <ad> [--target local|staging|production]
```

Komutlar: `preflight`, `extract`, `load`, `verify`, `delta`, `rehearse-sql`, `clean`. Bilinmeyen komut ya da eksik `--run` kullanım metnini yazar ve 64 koduyla çıkar. `extract`, `load`, `delta`, `verify` ve `clean` çalışır; `preflight` ve `rehearse-sql` Plan 8'in sonraki görevinde gelir (şimdilik 69 koduyla çıkarlar).

## Yükleme (`load`) ve fark (`delta`)

`load`, okunan çalışma alanını hedefin (`--target`, adresi `migrate.config.json` içindeki `targets`) `/api/import/*` uçlarına sırayla ve parça parça gönderir: önce kişiler (`/api/import/users`; `people.json` eşlemeleri dahil), sonra teamspace'ler → veritabanları ve sayfalar (üstler önce) → şemalar (ilişkili veritabanları birlikte) → bağlı görünümler → satırlar → yorumlar → favoriler. Paylaşımlar kök kayıtlarla gider; ikinci bir paylaşım turu yoktur. Dosyalar sayfası ErNation'da oluştuktan sonra, onu tutan her sayfa için bir kez yüklenir (`map/files.json`; dosya adı isteğin gövdesinde gider, adreste değil); dosyası olan sayfa önce dosyasız, sonra dosyalarıyla bir kez daha gönderilir. Birden çok veri kaynağı olan bir Notion veritabanı, aynı üstün altında her veri kaynağı için ayrı bir ErNation veritabanı olur ("<veritabanı> — <veri kaynağı>"). Satırlar Notion'un sırasıyla gelir; araya eklenen bir satır yalnız kendisi gönderilir (`map/positions.json`). 1,8 MB sınırını aşan bir sayfa gövdesi son sığan bloktan kesilir ve sonuna uyarı eklenir (`content:cut`).

- **Eksik okuma:** bitmemiş ya da hatası kalmış bir okumayla `load` ve `delta` çalışmaz (çıkış 2); önce `extract` yeniden çalıştırılır.
- **Hiçbir şey sessizce düşmez:** reddedilen kayıt, yerleşemeyen dosya, gönderilmemiş paylaşım, atlanan favori ve durunca gönderilmemiş kalanlar `report/load-pending.json`'da listelenir; reddedilen ya da dosyası bekleyen kayıt varken çıkış 2'dir.
- **Kaldığı yerden devam:** her parçanın sonucu yanıt geldikten sonra `ledger.jsonl`'a yazılır; aynı özetle (hash) yüklenmiş kayıt yeniden gönderilmez, yarıda kalan parça yeniden gönderilir ve ErNation onu "aynı" diye yanıtlar.
- **Ertelenen kayıtlar** bekledikleri kayıttan sonra yeniden gönderilir; beklediği her şey yerindeyken 3 kez ertelenen kayıt raporlanır. Reddedilen kayıt Notion kimliği ve koduyla `report/load-failures.json`'a ve günlüğe yazılır; yükleme sürer, aynı komut onu yeniden dener (çıkış 2).
- **Günlük bütçe:** her parçadan önce bugünün (UTC) yazılan satırları + `batchWriteReserve` bütçeyi aşacaksa yükleme 75 koduyla durur: "Günlük D1 yazma bütçesi doldu (n); 03:00'ten (TSİ) sonra aynı komutla devam edin."
- **Hesaplama (settle):** bütün satırlardan sonra, yalnız 00:00–07:00 (TSİ) penceresinde; dışında komut 0 ile biter ve pencereyi söyler. `--settle-now` beklemeden çalıştırır.
- **ErNation yanıt vermezse** (429/503): 30 sn bekleyip 5 kez dener, sonra 69 ile durur. Anahtar geçersizse (401) "Anahtarı yenileyin (Ayarlar › Notion'dan taşıma)" yazar (77). Eşleşmeyen kişi varsa listeyi yazıp 65 ile durur.

`delta`, son bitmiş okumadan bu yana değişenleri okur, yalnız değişen kayıtları gönderir (taşınan sayfa ve başka veri kaynağına geçen satır taşınır), paylaşımı değişen kök için `share` kaydı yollar, Notion'da artık olmayan satırları ve çöpe atılan, silinen ya da köklerin dışına taşınan sayfa ve veritabanlarını çöpe gönderir (`report/delta-gone.json`); köklerin dışında değişen sayfaları `report/delta-unreached.json`'a yazar. Notion'da geri getirilen bir öğe ve Notion'da artık olmayan bir yorum dizisi raporlanır (`item:restored`, `thread:gone`; içe aktarma bunları geri alamaz). Geçiş günü `--comments-sweep` her sayfanın yorumlarını yeniden okur.

Yükleme `report/load-items.jsonl` (yüklemenin kestikleri ve düşürdükleri), `report/load-failures.json`, `report/load-pending.json`, `map/users.json`, `map/grants.json`, `map/positions.json`, `map/threads.json` ve `map/settle.json` yazar; içlerinde yalnız kimlikler vardır.

## Doğrulama (`verify`)

`verify`, okunanı ErNation'ın içe aktarma anahtarıyla verdiği okumalarla (`/api/import/manifest`, `/api/import/values/:db`) karşılaştırır ve `report/report.md` (Türkçe) ile `report/report.json` yazar. Veritabanı başına satır sayısı; satır ve özellik başına değer (zengin metin yazı ve biçimiyle, çoklu seçim küme olarak, tarihler an olarak, kişiler ve ilişkiler kimlik kümesi olarak, seçenekler seçenek eşlemesiyle); satır başına benzersiz numara, yazar ve zamanlar; her formül ve toplama (Notion'un okunan değeri ile ErNation'ın hesapladığı); sayfa başına gövde uzunluğu (ErNation'ın sakladığı arama metni), açık yorum dizileri ve yorumlar, dosya sayısı ve baytı karşılaştırılır.

- `now()` okuyan formül, satırın okunduğu anda yeniden hesaplanır (`values?at=`); yine uyuşmazsa (10 dakika payla) *Zamana bağlı formüller* altına yazılır.
- `round`, `not`/`^` ya da karşılaştırma kullanan formülün farkı kendi kuralının altına yazılır; ErNation'da hücre hatası veren formül her zaman farktır.
- Notion'un sayfa nesnesinde 25'te kesilmiş bir listeyi okuyan ve özellik öğesi çekilmemiş değer *Notion'da kesilmiş* listesine girer (yeniden çekilir).
- Raporun anahtarları sınıflarıyla okunur: `mapped` bilgidir; `dropped` farktır (hedefi Notion'da çöpte ya da yoksa değil: Notion'a yalnız okumak için sorulur); `api_unavailable` ve `phase2` öğeleri sahibin yazdığı `accepted.json`'da (ya da `--accept <dosya>`) adıyla kabul edilmelidir. `mapped` ya da `dropped` bir anahtarı kabul eden dosya reddedilir.
- Çıkış 0 yalnız fark ve eşitlik kuralına duyarlı fark yokken ve her desteklenmeyen öğe kabul edilmişken; yoksa 3. `--strict` zamana bağlı ve kesilmiş değerlerde de 3 verir.
- Rapor yalnız kimlik, anahtar ve sayı içerir; değer, başlık ya da metin içermez.

`npm run test:e2e -w tools/migrate` aynı akışı yerel bir Worker'a karşı çalıştırır (`e2e/serve.mjs`'in `startLocalWorker`'ı; `E2E_PORT`, `E2E_STATE`).

## Anahtarlar

Anahtarlar macOS anahtar zincirinde durur; komut satırına, dosyaya ya da repoya yazılmaz, araç onları hiçbir çıktıda göstermez.

```sh
security add-generic-password -s ernation-migrate-notion -a ernation -w   # Notion entegrasyon anahtarı (salt okunur entegrasyon)
security add-generic-password -s ernation-migrate-import -a ernation -w   # ErNation içe aktarma anahtarı
```

`-w` en sonda olunca `security` değeri sorar; değer kabuk geçmişine girmez. Kayıt yoksa araç `secret_missing` hatasıyla bu komutu gösterir.

Notion entegrasyonu yalnız şu yetkilerle oluşturulur: *Read content*, *Read comments*, *Read user information including email addresses*. Araç da Notion'a yalnız `GET`, `POST /v1/search` ve `POST /v1/data_sources/:id/query` gönderir; başka her istek gönderilmeden `notion_write_refused` ile reddedilir. İstekler saniyede `rps` (varsayılan 2,5) ile sınırlıdır; 429'da bütün istekler `Retry-After` kadar bekler; 408, 500, 502–504, 520–524, bağlantı hataları ve yanıt okunurken kopan bağlantılar 1, 2, 4, 8, 16 sn arayla 6 kez denenir, sonra `notion_unavailable`. Devamı olduğu söylenip imleci verilmeyen bir liste `notion_bad_response` ile durur; hiçbir liste sessizce yarıda kalmaz.

## Çalıştırma klasörü

Her çalıştırmanın verisi repo dışında, yalnız sizin okuyabileceğiniz (0700) bir klasörde durur:

```text
~/Library/Application Support/ErNation/migrate/<ad>/
  migrate.config.json   ayarlar (isteğe bağlı; yoksa varsayılanlar)
  ledger.jsonl          kaldığı yerden devam için günlük (yalnız eklenir)
  extract/              Notion'dan okunan ham JSON
  files/                dosya kopyaları
  map/                  kimlik eşlemeleri
  report/               karşılaştırma raporu
```

Klasör repo içinde olamaz (`run_base_in_repo`). Bir çalıştırmayı aynı anda yalnız bir süreç kullanır: `run.lock` canlı bir süreçteyse komut `run_locked` ile durur.

`extract` başlarken diğer çalıştırmaların `extract/` ve `files/` klasörlerini siler ve silinenleri listeler (raporlar, eşlemeler ve günlükler kalır; ham okuma Notion'dan yeniden yapılabilir). Elle temizlik: `npm run migrate -w tools/migrate -- clean [--run <korunacak>] [--older-than-days <n>]`.

## `migrate.config.json`

Her anahtar isteğe bağlıdır; bilinmeyen anahtar ya da geçersiz değer `config_invalid` ile reddedilir.

| Anahtar | Varsayılan | Anlamı |
|---|---|---|
| `targets` | `local`: `http://localhost:8787`, `staging` ve `production` boş | Hedeflerin kök adresleri; `https:` olmalı (`http:` yalnız localhost, 127.0.0.1, [::1]) |
| `rps` | 2,5 | Notion'a saniyedeki istek (≤ 3) |
| `d1WriteBudget` | boş = hesaplanır | Günlük D1 yazma bütçesi |
| `otherWritesPerDay` | boş (30.000 varsayılır) | Hesabın son 3 gündeki en yüksek diğer günlük D1 yazması (Cloudflare panelinden) |
| `batchWriteReserve` | 600 | Bir batch'in yazabileceği satır (staging ölçene kadar) |
| `measuredRowsPerPage` | boş | Sayfa başına yazılan D1 satırı (staging'de ölçülür) |
| `blockComments` | `auto` | Satırlardaki blok yorumları: `auto`, `all`, `none` |
| `blockCommentCallCap` | 30.000 | `auto`'da blok yorumu çağrısı üst sınırı |
| `maxFileMb` | 20 | Kopyalanan en büyük dosya (≤ 100 MB) |

Bütçe: `d1WriteBudget` verilmemişse `min(70.000, 100.000 − otherWritesPerDay − 10.000)`. Yazılan satırlar UTC gününe göre `ledger.jsonl`'da sayılır. Hesaplamalar (settle) 00:00–07:00 (Europe/Istanbul) penceresinde çalışır.

## Geliştirme

```sh
npm test -w tools/migrate        # birim testleri: Notion, anahtar zinciri ve ağ hep sahte
npm run typecheck -w tools/migrate
```

Testler gerçek Notion'a, `security`'ye ya da ağa hiç gitmez; çalıştırma klasörlerini `tools/migrate/.runs/` altında açıp kapatırlar (git'e girmez).
