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
| `search` | Görebildiğiniz sayfalarda başlığa göre arar (Türkçe harfler katlanır: "is agaci" → "İş Ağacı"); en az 3 harf (birden çok kelimede kelime başına 2); en çok 20 sonuç, en yeniler önce |
| `fetch` | Bir sayfayı açar: başlık, simge, seviyeniz, yeri, görebildiğiniz üst sayfalar, sıralı alt sayfalar (sayfa metni sonraki planlarda) |
| `create-pages` | Teamspace'e, özel bölümünüze ya da bir sayfanın altına en çok 20 sayfa ekler |
| `update-page` | Başlık, simge, kilit |
| `move-pages` | En çok 3 sayfayı alt sayfalarıyla taşır |
| `trash-page` / `restore-page` | Çöp kutusuna taşır (30 gün) / geri getirir |
| `list-teamspaces` / `get-teamspace` | Teamspace'ler; bir teamspace'in üyeleri, seviyeleri ve üst düzey sayfaları |
| `get-share` / `share-page` / `unshare-page` | Kimin erişimi var; paylaş; erişimi kaldır |
| `list-users` | Görebildiğiniz kişiler |
| `get-self` | Bağlantının kimin adına çalıştığı |

Araçların listeleri (alt sayfalar, teamspace sayfaları) kenar çubuğundaki sırayla gelir. Bağlayıcı yerine REST API'yi okuyan bir araç yazarsanız (ör. Atlas): `GET /api/tree` sayfaları **sırasız** döndürür; kardeşleri `position` alanına göre (düz metin karşılaştırması, eşitlikte `id`) kendiniz sıralayın.

Bağlayıcı, AI'a kendi rehberini de verir (`worker/src/mcp/instructions.md`): ErNation'ın modeli, hangi isteğin hangi araçla yapılacağı, silmeden ve yeni kişiyle paylaşmadan önce kullanıcıya sorulması, özel sayfalara saygı.

## Sorun giderme

- **401 / "Authenticate" istiyor**: OAuth bağlantısı kaldırılmış, hesap devre dışı ya da anahtar iptal edilmiş. Yeniden bağlanın ya da yeni anahtar oluşturun.
- **`page_not_found`**: Sayfa yok ya da onu göremiyorsunuz (başkasının özel sayfası, üyesi olmadığınız özel teamspace). AI da göremez.
- **`forbidden`**: Sayfayı görüyorsunuz ama seviyeniz yetmiyor (ör. yalnız görüntüleme).
- **`invite_link_session_required`**: Hesabı olmayan bir e-postayla paylaşım davet bağlantısı ister; uygulamanın Paylaş menüsünden yapın.
- **`connector_only`**: OAuth jetonu yalnız `/mcp`'de geçerlidir; REST API (`/api/…`) için erişim anahtarı kullanın.
