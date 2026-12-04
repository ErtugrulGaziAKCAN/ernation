# ErNation'ı AI ile kullanma

ErNation, AI uygulamalarına Notion bağlayıcısı gibi bir **bağlayıcı (eklenti)** olarak bağlanır. Bağladıktan sonra AI'a "ErNation'da Pazarlama teamspace'ine 'Kampanya planı' sayfası oluştur", "Toplantı notları sayfasını Ayşe ile paylaş", "Eski taslağı çöpe at" gibi isteklerde bulunabilirsiniz; AI işi **sizin izinlerinizle** yapar. Göremediğiniz sayfayı AI da göremez; yaptığı her değişiklik değişiklik günlüğüne sizin adınız ve bağlantının adıyla ("Claude — OAuth" ya da anahtar adı) kaydedilir (gösterimi sürüm geçmişiyle gelecek).

Bağlayıcı adresi (hepsinde aynı):

```text
https://ernation.chairman-atlas.workers.dev/mcp
```

İki bağlanma yolu vardır:

| Yol | Nerede | Nasıl |
|---|---|---|
| **OAuth** ("İzin ver") | Claude uygulaması (web, masaüstü, mobil), Claude Code | Uygulama ErNation'ın izin sayfasını açar; ErNation'da oturum açıksanız "İzin ver"e basarsınız. Anahtar kopyalamak gerekmez. |
| **Erişim anahtarı** (`ern_…`) | Claude Code, Codex, Cursor ve Bearer başlığı gönderebilen her araç | ErNation › Ayarlar › Bağlantılar › Erişim anahtarları'nda bir anahtar oluşturun; araca `Authorization: Bearer ern_…` olarak verin. |

Bağlantıyı kesmek: **Ayarlar › Bağlantılar**. OAuth ile bağlanan uygulamalar "Bağlı uygulamalar" listesinde, anahtarlar "Erişim anahtarları" listesindedir; "Kaldır" / "İptal et" anında geçerlidir. Hesabı devre dışı bırakılan kişinin bütün bağlantıları da hemen durur.

**Anahtarın yetenekleri** (Notion'daki adlarla): yeni anahtar oluştururken neler yapabileceğini seçersiniz: İçerik okuma, İçerik güncelleme, İçerik ekleme; Yorum okuma, Yorum ekleme; Kullanıcı bilgisi (Yok / E-postasız / E-postalı). Hepsi varsayılan olarak açıktır; yalnız "İçerik okuma" seçili anahtar listede **Salt okunur** görünür (Atlas gibi yalnız okuyan araçlar için önerilir). Yetenek, sizin izinlerinizi yalnız daraltır: anahtar hiçbir zaman sizin göremediğinizi göremez. Eksik yetenekle yapılan çağrı `capability_missing` ile reddedilir. MCP'de okuma araçları "İçerik okuma", sayfa/satır/veritabanı oluşturan araçlar (`duplicate-page` ve `create-attachment` dahil) "İçerik ekleme", düzenleme, taşıma, çöp, geri yükleme, paylaşım, görünüm, sürüme dönme ve favori araçları "İçerik güncelleme", `list-users` ve `search`'ün kişi araması (`query_type: "users"`) "Kullanıcı bilgisi", `get-comments` "Yorum okuma", öteki yorum araçları "Yorum ekleme" ister. E-postalar yalnız "E-postalı" anahtarda görünür: "E-postasız" ya da "Yok" seçili anahtar kişileri (üyeler, paylaşım, davetler, veritabanı kişi alanları) e-postasız, kimlik ve adla okur. "Yorum okuma" olmayan anahtar yorumları hiçbir yoldan (canlı sayfa bağlantısı dahil) almaz. OAuth ile bağlanan uygulamalar bütün yeteneklere sahiptir.

**İstek sınırı:** her erişim anahtarı ve her OAuth bağlantısı dakikada en çok 180 istek yapabilir (`/v1`, `/api`, `/mcp` birlikte); aşılınca 429 `rate_limited` ve `Retry-After: 60` döner. Uygulamadaki (web oturumu) kullanımınız sınırlanmaz.

Bağlayıcı **yapamadıkları**: erişim anahtarı oluşturmak ya da iptal etmek, çalışma alanına kişi davet etmek (hesabı olmayan bir e-postayla paylaşmak dahil), rol, şifre, çalışma alanı ayarlarını değiştirmek, teamspace oluşturmak, ayarlarını ya da üyelerini değiştirmek, arşivlemek. Bunlar uygulamadan, oturum açarak yapılır.

> Anahtar bir şifre gibidir: sohbete, repoya, ekran görüntüsüne ya da paylaşılan bir dosyaya yazmayın. Aşağıdaki örnekler anahtarı bir ortam değişkeninden (`ERNATION_TOKEN`) okur; değişkeni kendi terminalinizde tanımlayın.

## 1. Claude uygulaması (claude.ai, masaüstü, mobil): özel bağlayıcı

1. Claude'da **Ayarlar › Bağlayıcılar** (Settings › Connectors) › **Özel bağlayıcı ekle** (Add custom connector).
2. Ad: `ErNation`. Adres (Remote MCP server URL): `https://ernation.chairman-atlas.workers.dev/mcp`. Gelişmiş ayarlardaki OAuth Client ID / Secret alanlarını **boş bırakın** (ErNation istemciyi kendisi kaydeder).
3. **Ekle**, ardından **Bağlan** (Connect). Tarayıcıda ErNation açılır; oturum açık değilse önce giriş yapın.
4. İzin sayfasında uygulamanın adını ve erişimin gideceği adresi (`claude.ai`) kontrol edip **İzin ver**'e basın.
5. Bir sohbette araçlar menüsünden ErNation'ı açın ve isteğinizi yazın.

Takım planında (Team/Enterprise) bağlayıcıyı önce bir yöneticinin kuruluş ayarlarında eklemesi gerekebilir; sonra herkes kendi hesabıyla **Bağlan** der ve kendi izinleriyle çalışır.

## 2. Claude Code

### a) Eklenti ile (önerilen: bağlayıcı + nasıl çalışılacağını anlatan beceri)

```text
/plugin marketplace add ErtugrulGaziAKCAN/ernation
/plugin install ernation@ernation
```

Sonra `/mcp` yazın, listeden **ernation**'ı seçip **Authenticate** deyin: tarayıcıda ErNation'ın izin sayfası açılır, **İzin ver**'e basın. Eklenti `skills/ernation` becerisini de getirir (önce ara ve aç, sonra değiştir; silmeden ve yeni kişiyle paylaşmadan önce sor).

### b) Yalnız bağlayıcı, OAuth ile

```sh
claude mcp add --transport http ernation https://ernation.chairman-atlas.workers.dev/mcp
```

Sonra Claude Code'da `/mcp` › **ernation** › **Authenticate**.

### c) Erişim anahtarıyla (tarayıcısız makineler, CI)

```sh
claude mcp add --transport http ernation https://ernation.chairman-atlas.workers.dev/mcp \
  --header "Authorization: Bearer $ERNATION_TOKEN"
```

Bu komut anahtarın değerini Claude Code ayarlarına yazar; anahtarı yalnız size ait makinede kullanın ve işiniz bitince `claude mcp remove ernation` ile kaldırıp anahtarı ErNation'da iptal edin. Proje genelinde (`--scope project`, `.mcp.json`) anahtarla eklemeyin: o dosya repoya girer.

## 3. Codex (OpenAI)

`~/.codex/config.toml` dosyasına ekleyin:

```toml
[mcp_servers.ernation]
url = "https://ernation.chairman-atlas.workers.dev/mcp"
bearer_token_env_var = "ERNATION_TOKEN"
```

`ERNATION_TOKEN` değişkenini kabuğunuzda tanımlayın (ör. `~/.zshrc` içinde `export ERNATION_TOKEN=…`; değer dosyada açıkça durur, dosyanın yalnız sizde olduğundan emin olun). Codex anahtarı `Authorization: Bearer` başlığıyla gönderir.

Anahtar yerine OAuth isterseniz `bearer_token_env_var` satırını yazmayın ve şunu çalıştırın:

```sh
codex mcp login ernation
```

(Tarayıcısız terminalde `codex mcp login ernation --no-browser`. Güncel Codex'te ek ayar gerekmez; eski sürümlerde uzak MCP sunucusunda OAuth için `config.toml`'a `experimental_use_rmcp_client = true` (ya da `[features]` altında `rmcp_client = true`) eklemek gerekebilir.)

## 4. Cursor

Kenar çubuğundaki **Customize** sayfasından (eski sürümlerde **Settings › Tools & MCP**) ya da `~/.cursor/mcp.json` dosyasıyla (bütün projeleriniz için, yalnız sizde; proje içindeki `.cursor/mcp.json`'a anahtar koymayın):

```json
{
  "mcpServers": {
    "ernation": {
      "url": "https://ernation.chairman-atlas.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${env:ERNATION_TOKEN}" }
    }
  }
}
```

`headers` satırını yazmazsanız Cursor OAuth'u dener ve ErNation'ın izin sayfasını açar.

## Araçlar

| Araç | Ne yapar |
|---|---|
| `search` | Görebildiğiniz sayfalarda başlık, gövde ve satır değerlerinde arar (Türkçe harfler katlanır: "is agaci" → "İş Ağacı"); en az 3 harf (birden çok kelimede kelime başına 2; Çince, Japonca ya da Korece bir kelimede 2); tırnak içindeki kelimeler tam ifade olarak aranır; en çok 20 sonuç, başlık eşleşmeleri önce, en yeniler önce; gövde eşleşmesinde kelimenin çevresi `snippet` olarak gelir. `title_only: true` yalnız başlıkta arar; `filters` oluşturan kişiye, teamspace'e, bir sayfanın altına ve tarih aralığına göre daraltır; `sort` düzenleme ya da oluşturma zamanına göre sıralar. `query_type: "users"` kişileri adlarının bir kelimesinin başından ("E-postalı" anahtarda e-postanın başından da) bulur, en çok 20 |
| `fetch` | Bir sayfayı açar (kimlik, bağlantı ya da `GOREV-12` gibi satır kimliğiyle): başlık, simge, seviyeniz, yeri, görebildiğiniz üst sayfalar, sıralı alt sayfalar ve sayfanın gövdesi (ErNation markdown, `edited_at` ile; canlı yazımın en çok 30 sn gerisinde olabilir). Veritabanında alanları (ad, tür, seçenekler) ve görünümleri; satırda alan değerlerini adlarıyla ve `properties_edited_at` |
| `query` | Bir veritabanının görebildiğiniz satırlarını alan, seçenek adları ve e-postalarla süzer, sıralar, gruplar; çağrı başına en çok 100 satır, devamı `next_cursor` ile; en çok 1000 grup (fazlası kesilir, yanıt `groups_truncated`, `groups_total` ve bir `note` ile söyler). `mode: "sql"` ile en çok 10 veri kaynağı (`data_sources`: `collection://<kimlik>`) üzerinde tek bir salt okunur SQLite sorgusu (`query`, `?` değerleri `params` ile) çalıştırır: her kaynak, hangi kimlikle verilirse verilsin `fetch`'in gösterdiği veri kaynağı adresiyle (`"collection://<veri kaynağı kimliği>"`) adlanan bir tablodur ve yalnız görebildiğiniz satırları tutar; bir çağrıda en çok 2 MB tablo (UTF-8 bayt); aynı kaynaklar üzerindeki yeni sorgular veriler değişene dek tabloları yeniden kurmaz; sütunlar `url`, `createdTime` ve alan adlarıdır (tarih `date:<Ad>:start/end/is_datetime`, onay kutusu `__YES__`/`__NO__`, çoklu seçim, kişi, ilişki ve dosya JSON dizisi); yanıt `{columns, rows, has_more}`, en çok 100 satır ve 1 MB. Yazan sorgu `sql_read_only`, hatalı sorgu `sql_invalid`, fazla uzun süren ya da çok bellek isteyen sorgu `sql_timeout`, 1 MB'ı geçen değer ya da satır ve 2 MB'ı geçen tablolar `sql_too_large` alır |
| `create-pages` | Teamspace'e, özel bölümünüze ya da bir sayfanın altına en çok 20 sayfa ekler, isteğe bağlı markdown gövdesiyle; bir sayfanın altına eklenen sayfa üst sayfanın gövdesinde alt sayfa bloğu olarak görünür. `parent: {type: "database"}` ile veritabanına satır ekler (`properties` alan adlarıyla; her satır benzersiz kimliğini alır) |
| `update-page` | Başlık, simge, kilit; gövdeye bir çapanın ardına/önüne blok ekler (`insert`), blok içindeki metni yerinde değiştirir (`update`; ikisi de yorumları korur), gövdeyi baştan yazar (`replace`) ya da sona ekler (`append`); satırın alan değerlerini (`properties`) yazar |
| `create-database` / `update-database` | Veritabanı oluşturur (en çok 50 alan, ilişki, toplama ve formül dahil; `description` başlığın altındaki açıklamadır) / açıklamasını değiştirir, alanlarını adlarıyla ekler, yeniden adlandırır, türünü değiştirir (ilişkiyi `two_way` ile iki yönlü ya da tek yönlü yapar; tek yönlü yapmak öteki taraftaki alanı değerleriyle siler; `partner` karşı alanın adıdır, aynı veritabanına ilişkide ikinci bir alan açar: "Önce" ↔ "Sonra"), siler, seçenek ekler (en çok 20 değişiklik); kişi alanına `row_access` (`view`, `comment`, `edit_content`, `edit`, `full` ya da `null`) verilir: hücrede adı geçen herkes yalnız o satırın sayfasında o düzeyi alır (alt sayfaları ve veritabanı kapalı kalır, kişi hücreden çıkınca erişim hemen biter). Ayarlamak ya da değiştirmek veritabanında (`create-database` için üst sayfada ya da teamspace'te) `full` ister (`forbidden`); alanı silmek ya da türünü kişiden başkasına çevirmek `edit` yeter ve bütün izinleri kaldırır. Veritabanı kopyası, onu taşıyan sayfanın kopyası, şablon kullanımı ve geri yüklenen sürüm bu ayarı korur. Tek seferde en çok 2.000 (satır, kişi) izni yazılır (şema değişikliği, sürüm geri yükleme, satır yazma, içe aktarma çağrısı, alt öğeli satır kopyası, şablondan çıkarılan sayfanın taşınması: fazlası `too_many_steps`; kopyalar izin başına 2 satırı saatlik kopya bütçesinden sayar: `duplicate_limited`). İçe aktarma bunu hiç ayarlamaz |
| `move-pages` | En çok 3 sayfayı alt sayfalarıyla taşır; veritabanına taşınan sayfa satır olur, dışarı taşınan satır sayfa olur (alan değerleri ve ona bağlanan ilişkiler kalkar) |
| `duplicate-page` | Sayfayı aynı başlıkla hemen yanına kopyalar: gövdesi, alt sayfaları, alt veritabanları satırlarıyla ve dosyaları; veritabanı veritabanı (başka veritabanlarına iki yönlü ilişkiler tek yönlü olur), satır alt öğeleriyle satır olarak kopyalanır; sayfayı görmek ve yanına sayfa ekleme hakkı gerekir; en çok 700 sayfa ya da satır ve 20 MB gövde, kişi başına saatte 10 kopya ve kopyaların yazdığı en çok 15.000 satır (dolunca `duplicate_limited`); yalnız görebildiğiniz sayfaların dosyaları kopyalanır; bazı gövdeler aslını göstermeye devam ediyorsa yanıt `rewrite_incomplete: true` taşır |
| `trash-page` / `restore-page` | Çöp kutusuna taşır (30 gün) / geri getirir; sayfa için tam erişim, veritabanı satırı için içerik düzenleme yeter (kilitli satırda tam erişim); satır alt öğeleriyle gider ve döner |
| `list-teamspaces` / `get-teamspace` | Teamspace'ler; bir teamspace'in üyeleri, seviyeleri ve üst düzey sayfaları |
| `get-share` / `share-page` / `unshare-page` | Kimin erişimi var; paylaş; erişimi kaldır |
| `list-users` | Görebildiğiniz kişiler |
| `get-self` | Bağlantının kimin adına çalıştığı |
| `get-comments` | Sayfanın yorum tartışmaları: önce açıklar; her biri neye bağlı olduğu (sayfa, blok, seçili metin, satır alanı), çözülüp çözülmediği ve yorumlarıyla (yazar, zaman, markdown, tepkiler); çözülmüşler `include_resolved: true` ile; en çok 200 yorum |
| `create-comment` | Sayfaya yorum ekler: yeni tartışma ya da `discussion` ile cevap (markdown); yorum sizin adınızla ve bu bağlantının adıyla görünür, tartışmadakilere bildirim gider |
| `update-comment` / `delete-comment` | Kendi yorumunuzu değiştirir / bir yorumu siler (kendinizinkini ya da düzenleyebildiğiniz sayfada herhangi birini) |
| `set-discussion-resolved` / `set-comment-reaction` | Tartışmayı çözer ya da yeniden açar / yoruma emoji tepkinizi ekler ya da kaldırır |
| `get-view` / `create-view` / `update-view` | Kayıtlı bir görünümü okur (filtre, sıralama, gruplama alan adlarıyla; diğer iki aracın aldığı biçimde) / veritabanına kayıtlı görünüm (tablo, pano, liste, galeri, takvim, grafik, form) ekler / değiştirir ya da `delete: true` ile siler; filtre, sıralama ve gruplama `query`'deki gibi alan adlarıyla; son görünüm silinemez; göremediğiniz sayfaya giden filtre değeri `{"$hidden": n}` olarak gelir, olduğu gibi geri gönderilince korunur |
| `create-attachment` | Sayfaya dosya ekler (herkese açık `https` adresinden, yönlendirmesiz, en çok 5 MB; ya da `data_base64`, en çok 1 MB; daha büyük dosya REST yüklemesiyle, `POST /v1/file_uploads`) ve gövdeye `update-page` ile koyulacak medya etiketini (`markdown`) verir |
| `get-file-download-urls` | Gövdedeki ya da dosya alanındaki `/api/files/…` adresleri için bir saat geçerli, kimlik istemeyen imzalı indirme adresleri verir (`expiry_time`; süresi dolunca yeniden isteyin); göremediğiniz sayfanın dosyası `unresolved` altında. Sayfalara imzalı adresi değil `/api/files/…` adresini yazın |
| `list-versions` / `get-version` / `restore-version` | Sayfanın sürümleri (yeniden eskiye); bir sürümün salt okunur markdown'ı (göremediğiniz sayfalar "Erişilemeyen sayfa"); bir sürüme dönme (önceki hâl de sürüm olarak kalır; sayfa başına saatte en çok 10). İçerik düzenleme erişimi gerekir (veritabanında düzenleme) |
| `list-favorites` / `update-favorites` | Kenar çubuğundaki Sık Kullanılanlar; sona ekleme ve çıkarma (her biri en çok 20) |

Araçların listeleri (alt sayfalar, teamspace sayfaları) kenar çubuğundaki sırayla gelir. Bağlayıcı yerine REST API'yi okuyan bir araç yazarsanız (ör. Atlas): `GET /api/tree` sayfaları **sırasız** döndürür; kardeşleri `position` alanına göre (düz metin karşılaştırması, eşitlikte `id`) kendiniz sıralayın.

**Sayfa gövdesi:** AI sayfanın içeriğini ErNation markdown'ı olarak okur ve yazar: düz markdown'ın yanında sütunlar (`<columns>`), açılır bloklar (`<details>`), callout, renkler, bahsetmeler (`<mention-user>` …) ve medya etiketleri; AI değiştirmediği etiketleri olduğu gibi bırakır. Sayfa o sırada açıksa değişiklik editörde hemen görünür. AI gövdenin gerisine dokunmayan iki yolu yeğler: `insert` (`after`/`before` ile verilen metinle başlayan tek üst düzey bloğun ardına ya da önüne, çapa yoksa sona yeni bloklar ekler; bulunamazsa `anchor_not_found`, birden çok yerde geçerse `anchor_ambiguous`) ve `update` (`old_str` → `new_str`, tek bir bloğun metni içinde, yerinde; eşleşmeyen değişiklik `warnings` içinde döner, hiçbiri eşleşmezse `match_not_found`, iki bloğa yayılırsa `match_spans_blocks`). İkisi de blokların kimliklerini ve üzerlerindeki yorumları korur; `replace` gövdeyi baştan yazar ve yorum işaretleri gider. AI'ın göremediği sayfalara başvurular gövdede kimliksiz yer tutucu olarak görünür (`<hidden-page>Erişilemeyen sayfa</hidden-page>`, `<page hidden>…</page>` gibi); Yer tutucu yalnız olduğu yerde kalır: AI çevresindeki metni `update` ile değiştirir ya da `insert` ile blok ekler; yer tutucu içeren bir gövde (`replace`, `insert`, `create-pages`) `hidden_placeholder_in_body` ile reddedilir, göremediği bir başvuruyu düşüren `replace` ve göremediği bir sayfaya yeni başvuru `content_reference_changed` alır (güncel gövde `current_markdown` ve `edited_at` ile döner). Bir istekte en çok 50 `update` ve 1.000 değiştirilen yer olur (`too_many_edits`). Uzun gövde parçaları en çok 200.000 karakterdir. Erişim anahtarıyla REST `GET /api/pages/:id/content` ve çakışma yanıtı da aynı biçimde maskelenir; anahtarla markdown okuması da parçalıdır (`start_offset`, yanıtta `next_offset`). Bir sayfa aynı anda ancak belirli miktarda AI düzenlemesi alır: aşılırsa `room_busy` (429, `Retry-After`) döner; sayfayı açık düzenleyen kişiler hiç etkilenmez. Gövdeyi değiştirirken AI, `fetch`'in verdiği `edited_at` değerini `if_unchanged_since` olarak gönderir: o andan sonra biri sayfayı düzenlediyse hiçbir şey yazılmaz, `page_conflict` hatası güncel metni (`current_markdown`) döndürür ve AI değişikliğini onunla birleştirip yeniden dener; böylece kimsenin yazdığı kaybolmaz. Uzun bir gövde `fetch`'te en çok 200.000 karakterlik, bloklar arasından kesilmiş parçalar hâlinde gelir: `more_content` doğruysa AI `content_offset` = `next_offset` ile yeniden çağırır; parçalar art arda eklenince gövdenin tamamıdır (REST `GET /content` tek parça döner). Bir yazma (ve bir `create-pages` çağrısındaki bütün gövdeler birlikte) en çok 200.000 karakterdir; bir sayfanın içeriği toplam en çok 1,8 MB olabilir. Gövde kaydı ağaçta görünen bir değişiklik sayılmaz (kenar çubuğu yenilenmez). Aynı işlemler REST'te de var: `GET /api/pages/:id/content?format=markdown|json` (`{content, edited_at, edited_by}`, zaman milisaniye) ve `PUT /api/pages/:id/content` (`{mode, markdown | blocks, if_unchanged_since?}`, gövde en çok 1 MB).

**Veritabanları:** AI önce veritabanını `fetch` ile açıp alanlarını öğrenir, satırları `query` ile okur. Değerler ada göredir: seçim için seçenek adı (yeni ad yeni seçenek açar; durum alanında seçenek önceden olmalıdır), kişi için e-posta (yalnız `list-users`'ta gördüğünüz kişiler; diğerleri `{id, name}` olarak görünür, hücrede zaten olan kişi geri yazılınca korunur), ilişki için sayfa bağlantısı ya da `GOREV-12` gibi satır kimliği, tarih için `"YYYY-MM-DD"` ya da `{start, end}`. Formül, toplama, benzersiz kimlik ve oluşturma/düzenleme alanları salt okunurdur. Tür adları Notion'unkidir (`phone_number`). Bir satırın gövdesi ile alan değerleri ayrı saatlerle korunur: gövde için `if_unchanged_since` = `edited_at`, alanlar için `properties_if_unchanged_since` = `properties_edited_at`; alanlar arada değiştiyse `page_conflict` güncel değerleri (`current_properties`) döndürür ve AI birleştirip yeniden yazar. AI'ın göremediği satırlara giden ilişkiler gösterilmez, yalnız sayıları (`hidden_pages`) görünür; bu ilişkiler AI yazınca da korunur. Metin alanında AI'ın göremediği sayfanın bahsetmesi ya da bağlantısı kimliksiz `<mention-page>Inaccessible page</mention-page>` (bağlantıda kendi metniyle) olarak görünür; sayfa gizli, şablon ya da silinmiş olsa da aynıdır. AI metni geri yazarken bu etiketleri aynı sırada ve değiştirmeden bırakır, böylece saklı başvurular korunur; birini silmek, değiştirmek ya da göremediği bir sayfayı anmak `hidden_reference_changed` ile reddedilir. Göremediği sayfayı adlandıran url alanı boş (`null`), dosya listede yok görünür; AI alanı geri yazınca bunlar korunur (gizli url'nin üstüne başka url yazmak reddedilir, dosya listesine yazılanlar gizli dosyaların yanına eklenir). Yeni satırda (`create-pages`) yer tutucu ya da göremediği bir sayfaya bahsetme, bağlantı, url veya dosya da aynı hatayla reddedilir ve hiçbir şey yazılmaz.

**REST: görünümler ve dosya yükleme (`/v1`, Notion biçimi):** `GET /v1/databases/:id/views`, `GET|PATCH|DELETE /v1/views/:id` ve `POST /v1/views` (`{database_id | data_source_id, type, name, filter?, sorts?, configuration?}`; filtre ve sıralama Notion biçiminde, alanlar adla ya da kimlikle) bir veritabanının kayıtlı görünümlerini okur ve yazar (okuma "İçerik okuma", yazma "İçerik güncelleme" ister). Göremediğiniz bir sayfaya giden filtre değeri Notion'da olmayan `{"$hidden": n}` nesnesiyle gelir; aynen geri gönderilince saklı kimlik korunur, eşi olmayan bir yer tutucu `invalid_view` ile reddedilir. Bağlantılı görünümler yalnız uygulamadadır. Dosya yükleme Notion'unki gibidir: `POST /v1/file_uploads` (`{filename, content_type?}`, yalnız tek parça) bir yükleme açar (1 saat geçerli), `POST /v1/file_uploads/:id/send` (multipart `file`, son parça olarak; en çok 20 MB ve çalışma alanının dosya sınırı; kişi başına eklenmemiş en çok 200 MB, aşılınca 413 `upload_quota`) baytları gönderir (tür: açılışta verilen `content_type`, yoksa parçanın kendi türü, yoksa dosya adının uzantısı), `GET /v1/file_uploads/:id` durumu verir. Gönderilen yükleme bir dosya alanı değerine `{name, file_upload: {id}}` (REST'te `PATCH /api/pages/:id/properties` ile `{name, file_upload: "<id>"}`) olarak yazılınca o sayfaya eklenir; yükleme bir kez eklenir ve yalnız onu açan kişinindir. Bir saat içinde eklenmeyen yükleme günlük temizlikte silinir.

**Sayfanın içindeki veritabanları:** gövdede `<database id="…"/>` satır içi bir veritabanıdır (o sayfanın çocuğu olan veritabanının kendisi), `<database id="…" link="…"/>` ise başka bir veritabanının bu sayfadaki bağlantılı görünümüdür (kendi görünüm ayarlarıyla). AI bu etiketleri olduğu gibi bırakır; satırları veritabanı kimliğiyle `query` ile okur. Bir yazmada satır içi etiket yalnız veritabanının kendi sayfasında kalır (başka sayfaya yazılırsa düşer), AI'ın yazması hiçbir veritabanı ya da bağlantılı görünüm oluşturmaz; etiketi silmek yalnız bloğu kaldırır (veritabanını silmek için `trash-page`). Göremediğiniz bir veritabanının bloğu uygulamada "Erişiminiz olmayan bir veritabanı" olarak görünür.

**Düğme:** gövdede `ernation-button` çiti (` ```ernation-button name="Toplantı notu" icon="📝" position="below" `) tıklayınca blok ekleyen bir düğmedir: `name` adı, `icon` simgesi, `position` (`below` altına, `above` üstüne) eklenen blokların yeridir; çitin içi eklenecek blokların markdown'ıdır ve çit, içindeki en uzun ters tırnak dizisinden uzundur. AI çiti `fetch`in verdiği gibi bırakır. Düğme; düğme, alt sayfa, veritabanı ya da sütun içeremez (yazma `invalid_content` ile reddedilir); şablon en çok 262.144 bayt olabilir.

**Yorumlar ve geri bağlantılar:** AI'ın yazdığı yorum sizin adınızla görünür; Gelen Kutusu'ndaki bildirimde adınızın yanında bağlantının adı (anahtarın etiketi ya da "<uygulama> — OAuth") yazar. Her bağlantının (anahtar ya da OAuth) saatte en çok 200 bildirimlik kendi bütçesi vardır (yorumlar, paylaşımlar, atamalar): dolunca yazma yine yapılır ama kimseye bildirim gitmez. Bu bütçe sizin tarayıcıdan yaptığınız bahsetmelerin bütçesinden ayrıdır; yoğun çalışan bir AI sizin bildirimlerinizi tüketmez. Göremediğiniz bir sayfadan bahseden yorum "Erişilemeyen sayfa" olarak okunur; AI göremediği sayfadan bahsedemez. `fetch` sayfaya bağlanan ve görebildiğiniz sayfaları (`backlinks`, en yeni 50, devamı varsa `backlinks_more`) da verir. Notion biçimli REST API'de (`/v1`, erişim anahtarıyla) aynısı `POST /v1/search` (başlıkta arar, boş sorgu en son düzenlenen sayfaları ve veritabanlarını listeler, satırları değil; yanıt başına en çok 50 sonuç) ve `GET/POST /v1/comments`, `PATCH/DELETE /v1/comments/:id` ile yapılır.

Bağlayıcı, AI'a kendi rehberini de verir (`worker/src/mcp/instructions.md`): ErNation'ın modeli, hangi isteğin hangi araçla yapılacağı, silmeden ve yeni kişiyle paylaşmadan önce kullanıcıya sorulması, özel sayfalara saygı.

## Sorun giderme

- **401 / "Authenticate" istiyor**: OAuth bağlantısı kaldırılmış, hesap devre dışı ya da anahtar iptal edilmiş. Yeniden bağlanın ya da yeni anahtar oluşturun.
- **`page_not_found`**: Sayfa yok ya da onu göremiyorsunuz (başkasının özel sayfası, üyesi olmadığınız özel teamspace). AI da göremez.
- **`forbidden`**: Sayfayı görüyorsunuz ama seviyeniz yetmiyor (ör. yalnız görüntüleme; gövde yazmak için en az "içerik düzenleme" gerekir).
- **`page_conflict`**: AI'ın okuduğu metinden (ya da alan değerlerinden) sonra sayfa düzenlenmiş; AI güncel metinle (`current_markdown`) ya da değerlerle (`current_properties`) birleştirip yeniden dener.
- **`property_not_found` / `invalid_filter`**: Veritabanında o adda bir alan (ya da süzgeçteki seçenek veya kişi) yok; AI veritabanını `fetch` ile yeniden açıp adları denetler.
- **`invalid_status_option`**: Durum alanına olmayan bir seçenek yazılmak istendi; durum seçenekleri veritabanı ayarlarında eklenir.
- **`property_read_only`**: Formül, toplama, benzersiz kimlik ve oluşturma/düzenleme alanlarına yazılamaz.
- **`content_too_large`**: Yazılan markdown 200.000 karakteri geçiyor (bir `create-pages` çağrısında gövdelerin toplamı).
- **`page_content_full`**: Sayfa dolu (içerik en fazla 1,8 MB); sayfayı alt sayfalara bölün.
- **`content_save_retry`**: Gövde sayfaya yazıldı ama veritabanı kopyası yazılamadı; biraz sonra `fetch` ile bakıp gerekirse yeniden deneyin.
- **`page_content_frozen`**: Sayfanın kayıtlı içeriği okunamadı; uygulamada sürüm geçmişinden geri yükleyin.
- **`invite_link_session_required`**: Hesabı olmayan bir e-postayla paylaşım davet bağlantısı ister; uygulamanın Paylaş menüsünden yapın.
- **`connector_only`**: OAuth jetonu yalnız `/mcp`'de geçerlidir; REST API (`/api/…`, `/v1/…`) için erişim anahtarı kullanın.
- **`capability_missing`**: Anahtarın bu iş için yeteneği yok (hata hangi yeteneğin eksik olduğunu söyler). Ayarlar › Bağlantılar'da o yetenekle yeni bir anahtar oluşturun; yetenekler sonradan değiştirilemez.
- **`import_locked` (409)**: Sayfa Notion'dan taşınıyor (kenar çubuğunda ve sayfada "Taşınıyor" işareti); taşıma bitene kadar sayfa, veritabanı ve satırları her yazmayı (gövde, alan, yorum, taşıma, paylaşma) reddeder, okumak serbesttir. AI o sırada başka sayfalarda çalışır; sahip taşımayı bitirince (Ayarlar › Notion'dan taşıma) sayfa düzenlenebilir olur.
- **`rate_limited` (429)**: Bu anahtar ya da bağlantı son bir dakikada 180 istek yaptı; bir dakika bekleyip yeniden deneyin.
