# ErNation

Ekibe özel, ücretsiz, Notion benzeri çalışma alanı (web + Mac/Windows). Tasarım: [docs/superpowers/specs/2026-11-29-ernation-design.md](docs/superpowers/specs/2026-11-29-ernation-design.md).

Bu repoda yalnız kod durur; veri ve anahtarlar Cloudflare'dedir, repoya girmez.

## İndir / Download

Mac ve Windows uygulaması: <https://github.com/ErtugrulGaziAKCAN/ernation/releases/latest>

- **macOS:** `ErNation-<sürüm>-mac-universal.zip` dosyasını açın ve `ErNation.app`'i **önce** Applications klasörüne taşıyın (yerinde açılırsa macOS onu geçici bir kopyadan çalıştırır, kendi kendini güncelleyemez). Uygulama Apple'a kayıtlı bir imza taşımadığı için ilk açılış engellenirse: **System Settings › Privacy & Security** › **Open Anyway** (macOS 15'te sağ tık › Open artık işe yaramaz) ya da Terminal'de `xattr -dr com.apple.quarantine /Applications/ErNation.app`.
- **Windows:** `ErNation-<sürüm>-win-x64.exe` dosyasını çalıştırın; SmartScreen uyarırsa **More info › Run anyway**.

Ayrıntı: [docs/KURULUM.md](docs/KURULUM.md) §9.

Canlı yayın ve kurulum: [docs/KURULUM.md](docs/KURULUM.md). Canlı duman testi: `node scripts/smoke-prod.mjs`.

AI ile kullanma (Claude, Claude Code, Codex, Cursor bağlayıcısı): [docs/AI-KULLANIM.md](docs/AI-KULLANIM.md). Claude Code eklentisi:

```text
/plugin marketplace add ErtugrulGaziAKCAN/ernation
/plugin install ernation@ernation
```

Bu repoda AI ajanıyla geliştirme kuralları: [AGENTS.md](AGENTS.md).

Her güncelleme aynı anda üç yerde çalışır: bilgisayar tarayıcısı, Mac/Windows uygulaması ve telefon tarayıcısı. Bir arayüz değişikliği telefonda da (390×844) denenip çalışmadan bitmiş sayılmaz; kuralları AGENTS.md'de "UI rules" altında.
