# ErNation — Notion eşdeğerlik matrisi

Tarih: 2026-11-29 · Durum: onay bekliyor · İlgili spec: [2026-11-29-ernation-design.md](2026-11-29-ernation-design.md)

## 1. Amaç ve kurallar

Bu belge, Notion'un özelliklerini alan alan listeler ve her birinin ErNation'da hangi aşamada, hangi planla yapılacağını gösterir. Amaç, ekibin Notion'u bıraktığında hiçbir alışkanlığını kaybetmemesi ve geri kalan her şeyin de planlı biçimde gelmesidir. Görünüm de Notion'a benzeyecek; ancak bütün kod bizimdir, simgeler açık kaynak, yazı tipleri açık lisanslıdır. Notion'un logosu, adı, görselleri ve kodu kullanılmaz.

Kaynaklar: Notion yardım merkezi, Notion geliştirici belgeleri ve topluluk ölçümleri (2026-11). Metinler kendi sözlerimizle özetlenmiştir.

Kurallar:

- **Notion'un ücretli planlarındaki özellikler de dahil (bizde ücretsiz).** "Notion davranışı" sütunu plan farkını yalnız bilgi için yazar; ErNation'da plan yoktur.
- **AI özellikleri kapsam dışı.**
- Kapsam dışı olan diğer işler: Gmail, Slack ve benzeri üçüncü taraf hizmetlere bağlı buton/otomasyon eylemleri; mobil uygulamalar; SSO/SAML/SCIM; faturalama ve planlar; Notion Calendar ve Notion Mail; Notion Sites özel alan adları.

Sütunlar:

| Sütun | Anlamı |
|---|---|
| Özellik | Notion'daki özellik |
| Notion davranışı | Tek satır özet; önemli sınırlar ve değerler |
| Bizde kullanılıyor | Ekibin bugünkü Notion çalışma alanında kullanılıyor mu: `evet` / `hayır` |
| Aşama | `1` = Notion'u bırakma sürümü · `2` = sonraki sürümler · `Kapsam dışı` |
| Plan | Aşama 1 için plan numarası (aşağıda) · Aşama 2 için `10+` · kapsam dışı için `—` |

Aşama 1 planları (sıra: tasarım spec'i §16, 2026-11-30 güncellemesi):

| Plan | Kapsam |
|---|---|
| 1 | Temel: giriş, roller, teamspace'ler, izin motoru, paylaşım menüsü, sayfa ağacı, kenar çubuğu bölümleri, sekmeler, çöp kutusu API'si, dağıtım |
| 2 | Erişim ve masaüstü: kayıt + onay, gizlilik/koşullar sayfaları, Google'ın yayına alınması, uygulama ikonu, Mac/Windows uygulaması + güncelleyici + GitHub Releases |
| 3 | Editör ve birlikte düzenleme: bloklar, slash menüsü, kısayollar, sayfa seçenekleri, sürüm geçmişi |
| 4 | Veritabanı motoru: alanlar, ilişkiler, formüller, roll-up, filtre/sıralama/gruplama motoru, alt öğeler |
| 5 | Veritabanı görünümleri ve satır sayfası |
| 6 | Yorumlar, bahsetmeler, Gelen Kutusu, arama, geri bağlantılar, şablonlar, içe-dışa aktarma |
| 7 | Atlas ve `/chairman-memory` |
| 8 | Notion'dan taşıma |
| 9 | Yedek ve sağlamlaştırma |

Aşama atama kuralı: ekibin bugün kullandığı her şey ve Notion'un çekirdeği Aşama 1'dir. Notion'daki diğer her şey (AI ve üçüncü taraf hizmete bağlı olanlar hariç) Aşama 2'dir.

### Spec ile ilişki

Tasarım spec'i bu matrise göre güncellendi (2026-11-29): izinler, paylaşım, misafirler, bağlı görünümler, sütunlar, grafik ve form görünümleri ile süresiz sürüm geçmişi Aşama 1'de; herkese açık yayınlama Aşama 2'de; birden çok çalışma alanı ve e-posta bildirimleri kapsam dışı. Sütunlar için BlockNote'un `xl-multi-column` paketi kullanılır (repo GPL-3.0-or-later lisanslı). Bir veritabanında birden çok veri kaynağı Aşama 2'dedir; taşımada her veritabanı tek kaynağa indirilir.

## 2. Özellik tabloları

### 2.1 Kenar çubuğu ve gezinme

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Ana sekme bölümleri | Son açılanlar, Favoriler, Teamspace'ler, Paylaşılanlar, Özel; her bölüm gösterilir, gizlenir, taşınır | evet | 1 | 1 |
| Son açılanlar bölümü | Son açılan sayfaları listeler | evet | 1 | 1 |
| Favoriler bölümü | Yıldızlanan sayfalar; sürükleyerek sıralanır | evet | 1 | 1 |
| Teamspace'ler bölümü | Katılınan her teamspace için ayrı sayfa ağacı | evet | 1 | 1 |
| Paylaşılanlar bölümü | Teamspace dışında seninle paylaşılan sayfalar; elle ya da son düzenlemeye göre sıralama | evet | 1 | 1 |
| Özel bölümü | Kendi sayfaların; elle ya da son düzenlemeye göre sıralama | evet | 1 | 1 |
| Bölüm daraltma ve sırası | Bölüm adına tıklayınca daralır; bölümler yukarı/aşağı taşınır | hayır | 1 | 1 |
| Bölümde gösterilen sayfa sayısı | 5'ten tümüne kadar seçilir; "Daha fazla" kalanları aranabilir bir panelde açar | hayır | 1 | 1 |
| Sürükle-bırak sıralama ve iç içe koyma | Sınırsız derinlik; bir sayfanın altına taşıma ya da dışarı çıkarma | evet | 1 | 1 |
| Sayfa ekleme (+) | Çağrıldığı bölümde ya da sayfanın altında yeni sayfa; ⌘/Ctrl+N | evet | 1 | 1 |
| Kenar çubuğu genişliği | Sağ kenar sürüklenerek ayarlanır | hayır | 1 | 1 |
| Kenar çubuğunu daraltma | `<<` düğmesi ya da ⌘/Ctrl+\; daraltılınca üzerine gelince açılır | hayır | 1 | 1 |
| Gelen Kutusu düğmesi | Kenar çubuğunun üstünde; gizlenemez, taşınamaz | hayır | 1 | 6 |
| Arama düğmesi | Arama penceresini açar (⌘/Ctrl+K veya P) | evet | 1 | 6 |
| Ayarlar girişi | Tercihler, hesap ve çalışma alanı ayarları | hayır | 1 | 1 |
| Çöp kutusu girişi | Silinen sayfalar; aranabilir, geri yüklenebilir | evet | 1 | 1 |
| Üst yol (breadcrumb) | Sayfanın üstte yol gösterimi; "Kilitli" etiketi burada; ⌘/Ctrl+Shift+U bir üst seviye | hayır | 1 | 1 |
| Geri / ileri | ⌘/Ctrl+[ ve ] | hayır | 1 | 1 |
| Kenar çubuğu sekmeleri | Kenar çubuğu kendi bölümleri olan sekmelere bölünür; sekme eklenir, kaldırılır, sıralanır | hayır | 2 | 10+ |
| Veritabanı görünümlerini ağaçta gösterme | Veritabanı açılınca görünümleri listelenir; bir görünüm kenar çubuğuna sabitlenebilir | hayır | 2 | 10+ |
| Kısayol düğmeleri, Görevlerim, Kitaplık | Sekme başına hızlı giriş düğmeleri; atanmış görevlerin ve içeriklerin ortak listesi | hayır | 2 | 10+ |
| Şablon seçici | Hazır başlangıç sayfaları galerisi | hayır | 2 | 10+ |
| Kenar çubuğu ön ayarları | Yöneticiler çalışma alanı için varsayılan kenar çubuğu düzeni belirler | hayır | 2 | 10+ |
| Teamspace ağacı düzenleme kilidi | Teamspace sahibi üyelerin ağacı değiştirmesini kapatır | hayır | 2 | 10+ |
| Çalışma alanı değiştirici | Çalışma alanları arası geçiş, yeni çalışma alanı, başka hesap ekleme | hayır | Kapsam dışı | — |

### 2.2 Çalışma alanı, roller, teamspace'ler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Çalışma alanı sahibi | Her şeyi yönetir: roller, üyeler, misafir ayarları, misafir isteklerini onaylama | evet | 1 | 1 |
| Üyelik yöneticisi | Üye ve misafir çıkarabilir; ayarları değiştiremez | hayır | 1 | 1 |
| Üye | Çalışma alanı genelinde erişim; ayara göre misafir davet edemez, istek gönderir | evet | 1 | 1 |
| Misafir | Yalnız kendisine paylaşılan sayfalara erişir | hayır | 1 | 1 |
| E-postayla davet | Rol seçilerek davet; kurum alan adındakiler üye, diğerleri misafir olur | evet | 1 | 1 |
| Davet bağlantısı | Bağlantıyla üye olarak katılım; sahip kapatabilir (bizde Aşama 1'de kişiye özel, tek kullanımlık davet var) | hayır | 2 | 10+ |
| Varsayılan teamspace | Her çalışma alanında en az bir tane; tüm mevcut ve yeni üyeler otomatik eklenir | evet | 1 | 1 |
| Açık teamspace | Herkes görür ve katılır | hayır | 1 | 1 |
| Kapalı teamspace | Herkes görür, katılım davetle | hayır | 1 | 1 |
| Özel teamspace | Üye olmayanlardan gizli (Notion'da Business/Enterprise) | hayır | 1 | 1 |
| Teamspace rolleri | Sahip: ayar, üyelik, sayfalara tam erişim; üye: sahiplerin verdiği düzeyde erişim | evet | 1 | 1 |
| Teamspace izin sekmesi | Sahip/üye/diğerleri için izin düzeyi; kimin üye davet edebileceği | hayır | 1 | 1 |
| Teamspace genel ayarları | Simge, ad, açıklama, üye ekleme/çıkarma ve rol değiştirme | hayır | 1 | 1 |
| Yeni sayfalar için varsayılan izinler | Teamspace sahibi belirler; sonradan değişiklik sayfa sayfa yapılır | hayır | 1 | 1 |
| Çalışma alanı genel ayarları | Ad ve simge | hayır | 1 | 1 |
| Hesap: ad ve fotoğraf | Tercih edilen ad, profil fotoğrafı | hayır | 1 | 1 |
| Hesap: şifre | En az 8 karakter; belirleme, değiştirme, kaldırma | hayır | 1 | 1 |
| Tüm cihazlardan çıkış | Bütün oturumları kapatır | hayır | 1 | 1 |
| Saat dilimi ve hafta başlangıcı | Saat dilimi otomatik ya da elle; haftayı pazartesi başlatma | hayır | 1 | 1 |
| İzin grupları | Gruplara sayfa ve teamspace erişimi verilir; gruplar bahsedilebilir | hayır | 2 | 10+ |
| Kısıtlı üyeler | Varsayılan teamspace'lere otomatik eklenmeyen üye türü (Enterprise) | hayır | 2 | 10+ |
| İzinli e-posta alan adları | Bu alan adlarından gelenler otomatik üye olarak katılır | hayır | 2 | 10+ |
| Ayrılan kullanıcının geri dönmesi | 30 gün içinde dönen kullanıcı özel sayfalarını ve üyeliklerini geri alır | hayır | 2 | 10+ |
| Teamspace güvenlik ayarları | Dışa aktarma, yayınlama ve misafir paylaşımını kapatma (Enterprise) | hayır | 2 | 10+ |
| Teamspace arşivleme | Silme yok, yalnız arşiv; geri yüklemeyi sahip yapar | hayır | 1 | 1 |
| Gruba özel teamspace izinleri | Varsayılandan geniş, asla dar olmayan grup izinleri (Enterprise) | hayır | 2 | 10+ |
| Gruptan teamspace oluşturma | Grup üyeleri teamspace'e taşınır | hayır | 2 | 10+ |
| Sayfayı teamspace'e çevirme | Yalnız sahip ve tam erişimle; veritabanı sayfaları çevrilemez | hayır | 2 | 10+ |
| Üye listesini CSV'ye aktarma | E-posta, ad, rol, gruplar, kullanıcı kimliği | hayır | 2 | 10+ |
| Hesap: birden çok e-posta | En çok 5 e-posta, biri birincil, kodla doğrulama | hayır | 2 | 10+ |
| İki adımlı doğrulama ve passkey | Kimlik doğrulayıcı uygulama ya da SMS; passkey ile giriş | hayır | 2 | 10+ |
| Hesap silme | Hesabı kalıcı kapatır | hayır | 2 | 10+ |
| Çalışma alanını silme | Ayarlarda tehlikeli bölge; kalıcı | hayır | 2 | 10+ |
| Arayüz dili | Dil seçimi (bizde önce Türkçe) | hayır | 2 | 10+ |
| Geçici üye | Marketplace danışmanları için tarihe kadar üye erişimi, koltuksuz | hayır | Kapsam dışı | — |
| SAML SSO ve alan adı doğrulama | DNS ile alan adı doğrulama, kurumsal tek oturum | hayır | Kapsam dışı | — |
| SCIM kullanıcı eşitleme | Kimlik sağlayıcıdan otomatik üye yönetimi | hayır | Kapsam dışı | — |
| Faturalama, planlar, koltuklar | Plan seçimi, ödeme, koltuk sayımı | hayır | Kapsam dışı | — |

### 2.3 Paylaşım ve izinler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Paylaşım menüsü | Erişimi olan kişi ve grupları düzeyleriyle listeler; kişi/grup davet edilir | evet | 1 | 1 |
| Tam erişim | Düzenleme ve paylaşma | evet | 1 | 1 |
| Düzenleyebilir | Düzenleme var, paylaşma yok | hayır | 1 | 1 |
| İçeriği düzenleyebilir | Veritabanında satır ve değer düzenleme; yapı, görünüm, filtre ve seçenek ekleme yok | hayır | 1 | 1 |
| Oluşturabilir | Veritabanına satır ekler, başkalarının satırlarını görmez (Notion'da Business/Enterprise) | hayır | 2 | 10+ |
| Yorum yapabilir | Okur ve yorum yazar | hayır | 1 | 1 |
| Görüntüleyebilir | Yalnız okur | hayır | 1 | 1 |
| Erişim yok | Sayfa gizlenir, aramada çıkmaz | hayır | 1 | 1 |
| Kalıtım ve alt sayfada değiştirme | Alt sayfa üstün izinlerini alır; alt sayfada ayrıca değiştirilebilir | hayır | 1 | 1 |
| En geniş izin kazanır | Kişi, grup ve teamspace izinleri birleşir; dar kural geniş olanı ezmez | hayır | 1 | 1 |
| Genel erişim | "Yalnız davetliler" ya da "çalışma alanındaki herkes" (aramadan gizleme seçeneğiyle) | hayır | 1 | 1 |
| Özel bölüme sürükleyince erişimin kalkması | Yalnız üst sayfada başkalarının erişimi kalkar; alt sayfalar kendi izinlerini korur | hayır | 1 | 1 |
| Erişimsiz sayfaya bahsetme ve ilişki | Bahsetme ve iki yönlü ilişki sayfayı açmaz; başlık erişim yoksa gizli görünür | hayır | 1 | 1 |
| Bağlantılı görünüm izinleri | Bağlantılı veritabanı kaynağın izinlerini izler; kaynak başına ayrı izin yok | evet | 1 | 1 |
| Misafiri sayfaya davet | Misafir yalnız o sayfa ve alt sayfalarına erişir; dışa aktarma için tam erişim gerekir | hayır | 1 | 1 |
| Satır düzeyinde erişim kuralları | Kişi ya da oluşturan alanına göre satır başına erişim, tüm görünümlerde geçerli (Business/Enterprise) | hayır | 2 | 10+ |
| Misafir ve sayfa erişim istekleri | Misafir veya üye olmayan istek gönderir, sahip onaylar | hayır | 2 | 10+ |
| Web'de bağlantıya sahip herkes | Herkese açık bağlantı; yorum/düzenleme için giriş gerekir; bağlantı süresi dolabilir | hayır | 2 | 10+ |
| Web'de yayınlama | Sayfa ve tüm alt sayfaları yayınlanır, kendiliğinden güncellenir, gömülebilir | hayır | 2 | 10+ |
| Yayın seçenekleri | Şablon olarak çoğaltmaya izin, arama motoru dizinleme, adres kısaltması (en çok 60 karakter) | hayır | 2 | 10+ |
| Yayın: özel alan adı, analiz, tema | Kendi alan adı, Google Analytics, site teması (ücretli) | hayır | Kapsam dışı | — |

### 2.4 Özel sayfalar

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Özel sayfa | Paylaşılana kadar yalnız sahibi görür | evet | 1 | 1 |
| Özel sayfayı paylaşma | Paylaşılan kişi sayfayı Paylaşılanlar bölümünde görür | evet | 1 | 1 |
| Özel ve teamspace arası taşıma | Kenar çubuğunda sürükleyerek; Özel'e bırakınca başkalarının erişimi kalkar | hayır | 1 | 1 |
| Özel sayfalarda veritabanı ve alt sayfa | Özel sayfa altında her tür içerik ve veritabanı | evet | 1 | 1 |
| Sahibin özel sayfaları görmemesi | Çalışma alanı sahibi üyelerin özel sayfalarını görmez; tam dışa aktarmaya da girmez | hayır | 1 | 1 |

### 2.5 Sayfa ve sayfa seçenekleri

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Sayfa simgesi: emoji | Emoji seçici; rastgele emoji; kaldırma | evet | 1 | 3 |
| Sayfa simgesi: simge kümesi | Renk seçilebilen hazır simgeler (bizde Lucide/Phosphor) | evet | 1 | 3 |
| Sayfa simgesi: görsel | Yükleme ya da bağlantı; yaklaşık 280×280 px önerilir | hayır | 1 | 3 |
| Kapak | Galeri, yükleme veya bağlantı; en az 1.500 px genişlik önerilir; veritabanı sayfalarında da var | hayır | 1 | 3 |
| Yazı tipi | Sayfa başına Varsayılan, Serif, Mono | hayır | 1 | 3 |
| Küçük metin | Sayfa başına aç/kapa; yazı boyutunu küçültür | hayır | 1 | 3 |
| Tam genişlik | Sayfa başına aç/kapa; genel varsayılan yok | evet | 1 | 3 |
| Yorum gösterim seçenekleri | Sayfa tartışmalarını aç/kapa; satır içi yorumlar metnin yanında ya da simge olarak | hayır | 1 | 6 |
| Sayfayı çoğaltma | Bloklar, medya ve alt sayfalarla kopya | hayır | 1 | 1 |
| Sayfayı taşıma | Sayfa menüsünden ya da kenar çubuğunda sürükleyerek; alt sayfa bloğu eski üstten kalkar, yeni üste eklenir (F7) | evet | 1 | 1 |
| Sayfa bağlantısını kopyalama | ⌘/Ctrl+L | hayır | 1 | 3 |
| Sayfa içinde bul | ⌘/Ctrl+F | hayır | 1 | 3 |
| Geri bağlantılar | Bu sayfaya bahsetme/bağlantı veren sayfalar; görsel bağlantısı geri bağlantı oluşturmaz | evet | 1 | 6 |
| Gerçek zamanlı birlikte düzenleme | Düzenlemeler ve yorumlar canlı görünür; blok kilidi yok, son değişiklik kazanır; eş zamanlı kişi sınırı yok | hayır | 1 | 3 |
| Varlık göstergesi (presence) | Diğerlerinin baktığı/düzenlediği blokta avatar; avatara tıklayınca oraya gider | hayır | 1 | 3 |
| Sağdaki ana hat | 2+ başlıklı sayfada sağda başlık listesi; aç/kapa | hayır | 2 | 10+ |
| Özel emoji kitaplığı | Yüklenen görseller çalışma alanı emojisi olur | hayır | 2 | 10+ |
| Kelime ve karakter sayısı | Seçili bloklar ve sayfa için sayım | hayır | 2 | 10+ |
| Sunum modu | Sayfayı tam ekran sunum olarak gösterir | hayır | 2 | 10+ |
| Wiki'ye çevirme | Sayfayı doğrulama alanlı wiki veritabanına çevirir | hayır | 2 | 10+ |
| Sayfa analitiği | Toplam/tekil görüntüleme, kim oluşturdu/düzenledi/görüntüledi; kişi kendi kaydını kapatabilir | hayır | 2 | 10+ |
| Yeni sayfada şablon seçimi | Boş sayfa açılınca hazır şablonlardan seçme | hayır | 2 | 10+ |
| Çeviri | Sayfayı başka dile çevirir (AI) | hayır | Kapsam dışı | — |

### 2.6 Bloklar

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Metin | Varsayılan blok; Enter yeni blok, Shift+Enter blok içinde satır sonu | evet | 1 | 3 |
| Başlık 1–3 | Üç seviye; `#`, `##`, `###` ya da `/h1–h3` | evet | 1 | 3 |
| Açılır başlık 1–3 | Herhangi bir başlık açılır yapılabilir; tek tek açılır/kapanır | hayır | 1 | 3 |
| Yapılacak | `[]` + boşluk; ⌘/Ctrl+Enter işaretler | evet | 1 | 3 |
| Madde işaretli liste | `*`, `-` veya `+` + boşluk; Tab ile iç içe | evet | 1 | 3 |
| Numaralı liste | `1.`, `a.` veya `i.` + boşluk (sayı, harf, Roma) | evet | 1 | 3 |
| Açılır liste | `>` + boşluk; ⌘/Ctrl+Enter açar/kapar | hayır | 1 | 3 |
| Alıntı | `"` + boşluk | hayır | 1 | 3 |
| Callout | Simgeli ve arka plan renkli kutu; Markdown'a HTML olarak çıkar | evet | 1 | 3 |
| Ayraç | `---` ya da `/div`; sürüklenebilir | evet | 1 | 3 |
| Kod bloğu | Aranabilir dil seçici, satır sarma, kopyala düğmesi, başlık | evet | 1 | 3 |
| Mermaid diyagramı | Kod bloğunda Mermaid dili; diyagram önizlemesi | evet | 1 | 3 |
| Blok denklemi | KaTeX ile LaTeX alt kümesi; `aligned` var, `align` yok; ⌘/Ctrl+Enter ile biter | hayır | 1 | 3 |
| Basit tablo | Düz metin ızgara; başlık satırı/sütunu, renkler, birleştirme, sütun genişliği, sayfaya sığdırma | evet | 1 | 3 |
| Basit tabloyu veritabanına çevirme | Basit tablo veritabanı olur | hayır | 1 | 3 |
| Sütunlar | Bloğu yanına sürükleyince sütun oluşur; sayı sınırı yok; telefonda alt alta | evet | 1 | 3 |
| İçindekiler bloğu | Sayfa başlıklarını girintili listeler; tıklayınca o başlığa gider | hayır | 1 | 3 |
| Yol (breadcrumb) bloğu | Sayfanın üst sayfa zincirini blok olarak gösterir | hayır | 1 | 3 |
| Sayfaya bağlantı bloğu | Başka sayfaya giden, alt sayfaya benzeyen satır | hayır | 1 | 3 |
| Alt sayfa | Sayfa içinde sayfa; klasör yok, hiyerarşi alt sayfalarla. Sayfa nereden taşınırsa taşınsın (kenar çubuğu, "Taşı", MCP, REST) alt sayfa bloğu da taşınır; bloğu silmek sayfayı çöpe atar, ⌘Z ya da çöpten geri yükleme ikisini birlikte geri getirir (F7). Alt sayfa bloğunu "Çoğalt" (sayfanın kopyası) sayfa çoğaltmayla Plan 4'te (P4-R7) | evet | 1 | 3 |
| Görsel | Yükleme ya da bağlantı; boyutlandırma, hizalama, başlık, alt metin, bağlantı, tam ekran, indirme | evet | 1 | 3 |
| Video | MP4 yükleme ve oynatıcı | hayır | 1 | 3 |
| Ses | MP3/WAV/OGG yükleme | hayır | 1 | 3 |
| Dosya | Her tür dosya; depolama kotasına sayılır | evet | 1 | 3 |
| PDF | Yükleme ya da bağlantı; sayfa içinde görüntüleyici | hayır | 1 | 3 |
| Web yer imi | Bağlantıdan başlık, açıklama ve adresli kart; yapıştırırken "yer imi olarak" seçeneği | hayır | 1 | 3 |
| Medya bloğu işlemleri | Yorum, değiştirme, silme, sürükleme, sütuna taşıma | evet | 1 | 3 |
| Dosya boyutu sınırı | Notion'da ücretsiz 5 MB, ücretli 5 GB/dosya; bizde ayarlanabilir sınır | evet | 1 | 3 |
| Blok rengi | Bazı bloklarda metin ya da arka plan rengi; callout'ta özel varsayılan | evet | 1 | 3 |
| Senkronize blok | Kopyaları her yerde aynı kalır; 10'dan çok kopyada orijinali silmek hepsini siler | hayır | 2 | 10+ |
| Sekme bloğu | Sekmeli içerik bloğu; içinde yalnız paragraf | hayır | 2 | 10+ |
| Görsel kırpma ve maske | Kırpma ve daire gibi şekil maskesi | hayır | 2 | 10+ |
| Video/ses bağlantısıyla gömme | YouTube, Vimeo ve yayın bağlantılarını oynatıcıyla gösterme | hayır | 2 | 10+ |
| Gömme (embed) | Bağlantıdan iframe; 1.900+ alan adı için hazır önizleme; bazı siteler gömmeyi reddeder | hayır | 2 | 10+ |
| Bağlantı önizlemesi | URL'yi "bahsetme olarak" yapıştırınca sade satır içi önizleme | hayır | 2 | 10+ |
| Unsplash stok görselleri | Görsel ve kapak için stok görsel araması | hayır | Kapsam dışı | — |
| Google Drive, Takvim, Zoom, Slack bağlantıları | Dış hesaplardan içerik ve önizleme | hayır | Kapsam dışı | — |
| AI blokları | AI toplantı notları, özet, çeviri blokları | hayır | Kapsam dışı | — |

### 2.7 Satır içi biçim ve bahsetmeler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Kalın | `**x**` ya da ⌘/Ctrl+B | evet | 1 | 3 |
| İtalik ve üstü çizili | `*x*`, `~x~`; ⌘/Ctrl+I, ⌘/Ctrl+Shift+S | hayır | 1 | 3 |
| Altı çizili | ⌘/Ctrl+U; Markdown karşılığı yok | hayır | 1 | 3 |
| Satır içi kod | `` `x` `` ya da ⌘/Ctrl+E | evet | 1 | 3 |
| Bağlantı | ⌘/Ctrl+K; seçili metne URL yapıştırınca bağlantı olur | evet | 1 | 3 |
| Yumuşak satır sonu | Shift+Enter; tablo hücresinde ve alan metninde de | evet | 1 | 3 |
| Metin rengi ve vurgu | 10 metin, 10 arka plan rengi; seçim araç çubuğundan ya da `/renk` | hayır | 1 | 3 |
| Son rengi yeniden uygulama | ⌘/Ctrl+Shift+H | hayır | 1 | 3 |
| Satır içi denklem | `$$...$$` ya da ⌘/Ctrl+Shift+E; kopyalayınca LaTeX kaynağı | hayır | 1 | 3 |
| Satır içi emoji | `:` ile emoji araması | hayır | 1 | 3 |
| Seçim araç çubuğu | Biçim, renk, bağlantı, yorum, denklem, dönüştür | hayır | 1 | 3 |
| `[[` ile sayfa bağlantısı | Yazarken sayfa arar, bağlantı ekler | hayır | 1 | 3 |
| Kişi bahsetme | `@ad`; Gelen Kutusu'na düşer; erişimi olmayan bildirim almaz | hayır | 1 | 6 |
| Sayfa bahsetme | `@sayfa`; satır içi bağlantı, başlık değişince güncellenir, geri bağlantı oluşturur | evet | 1 | 6 |
| Tarih bahsetme | `@bugün`, `@tarih`; göreli sözcükler (bugün/yarın/dün) kendini günceller | evet | 1 | 6 |
| Grup bahsetme | `@grup`; üzerine gelince en çok 10 üye gösterir | hayır | 2 | 10+ |
| Hatırlatıcı | `@remind` + gün/saat; zamanı gelince Gelen Kutusu'na düşer | hayır | 2 | 10+ |

### 2.8 Slash menüsü, markdown kısayolları, klavye kısayolları

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Slash menüsü: blok ekleme | `/` + ad; sık kullanılanlar üste çıkar; gruplu liste, yazdıkça süzülür | hayır | 1 | 3 |
| Slash menüsü: eylemler | `/delete`, `/duplicate` gibi komutlar o bloğa uygulanır | hayır | 1 | 3 |
| Slash menüsü: renkler | `/red`, `/red background`, `/default` | hayır | 1 | 3 |
| `+` düğmesi | Boş satırın solunda; blok ekleme menüsü | hayır | 1 | 3 |
| `@` menüsü | Kişi, sayfa, tarih, hatırlatıcı | evet | 1 | 3 |
| Blok tutamacı menüsü | Dönüştür, renk, bloğa bağlantı, çoğalt, taşı, sil, yorum | hayır | 1 | 3 |
| Sürükle-bırak | Blok, tablo satırı ve kart taşıma; Alt/Option ile çoğaltma; yana bırakınca sütun | hayır | 1 | 3 |
| Dönüştür (turn into) | Metin türleri arasında, sayfaya, açılır başlığa, denkleme | hayır | 1 | 3 |
| Bloğa bağlantı | Belirli bloğa çapa bağlantısı | hayır | 1 | 3 |
| Seçim modeli | Kenar boşluğundan blok seçimi, blok içinden bloklar arası metin seçimi, Esc ile blok seçimi | hayır | 1 | 3 |
| Markdown satır başı kısayolları | `*`/`-`/`+`, `[]`, `1.`/`a.`/`i.`, `#`–`###`, `>`, `"`, `---` | hayır | 1 | 3 |
| Markdown satır içi kısayolları | `**`, `*`, `` ` ``, `~` | hayır | 1 | 3 |
| Markdown yapıştırma | Yapıştırılan Markdown bloklara çevrilir; ⌘/Ctrl+Shift+V düz metin | hayır | 1 | 3 |
| URL yapıştırma seçenekleri | Bağlantı, bahsetme, yer imi ya da gömme seçimi (gömme Aşama 2) | hayır | 1 | 3 |
| Geri al / yinele | ⌘/Ctrl+Z, ⌘/Ctrl+Shift+Z | hayır | 1 | 3 |
| Kısmi metin kopyala/yapıştır | Paragraf, liste ve callout'lar arası metin parçası kopyalama | hayır | 1 | 3 |
| Kısayollar: metin biçimi | B, I, U, Shift+S, E, K, Shift+H, Shift+E, Shift+M (⌘/Ctrl ile) | hayır | 1 | 3 |
| Kısayollar: blok türü | ⌘+Option / Ctrl+Shift + 0–9: metin, başlıklar, yapılacak, madde, numara, açılır, kod, sayfa | hayır | 1 | 3 |
| Kısayollar: seçim ve taşıma | Esc, ⌘/Ctrl+A, Shift+ok, Shift+tık, ⌘/Ctrl+Shift+ok ile blok taşıma | hayır | 1 | 3 |
| Kısayollar: blok düzenleme | ⌘/Ctrl+D çoğalt, ⌘/Ctrl+/ blok menüsü, ⌘/Ctrl+Enter aç/işaretle, ⌘/Ctrl+Alt+T tüm açılırlar | hayır | 1 | 3 |
| Kısayollar: düzen | Tab / Shift+Tab girinti; tabloda ⌘/Ctrl+R ve D sağa/aşağı doldurma | hayır | 1 | 3 |
| Kısayollar: gezinme | ⌘/Ctrl+P/K arama, [ ] geri/ileri, Shift+U üst, L bağlantı, N yeni sayfa, Shift+L tema, +/− yakınlaştırma | hayır | 1 | 3 |
| Kısayollar: veritabanı peek | Peek'te önceki/sonraki satıra geçme | hayır | 1 | 5 |
| Mobil araç çubuğu | Klavye üstünde ekleme, biçim, girinti, renk araçları | hayır | Kapsam dışı | — |

### 2.9 Veritabanı yapısı

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Veritabanı | Sayfa kapsayıcısı; her satır kendi içeriği, alanları ve paylaşımı olan tam sayfa | evet | 1 | 4 |
| Veri kaynağı | Şema ve satırlar; kaynak başına tam bir başlık alanı, silinemez | evet | 1 | 4 |
| Bir veritabanında birden çok veri kaynağı | Kaynaklar eklenir ya da bağlanır; izinler kaynak başına ayrılamaz | evet | 2 | 10+ |
| Satır içi ve tam sayfa veritabanı | Sayfaya gömülü veritabanı bloğu ya da kendisi sayfa olan veritabanı | evet | 1 | 5 |
| Satır içi ve tam sayfa arası dönüşüm | Veritabanı menüsünden çevirme | hayır | 1 | 5 |
| Bağlantılı veritabanı | Başka yerde aynı veri; görünüm, filtre, sıralama kaynağı etkilemez, veri düzenlemeleri etkiler | evet | 1 | 5 |
| Veritabanı ayar menüsü | Alanları düzenle, alt öğeler, sayfa düzeni, kilit, otomasyonlar | evet | 1 | 5 |
| Alan sınırı | Veritabanı başına en çok 500 alan | hayır | 1 | 4 |
| Veritabanı içi arama | En az 3 sayfada görünür; başlık ve alan değerlerinde arar | hayır | 1 | 5 |
| Veritabanını çoğaltma | İki yönlü ilişkiler tek yönlü olur; üst öğe kopyası alt öğeleri de alır | hayır | 1 | 4 |
| Unicode alan ve seçenek adları | Emoji ve her tür Unicode; seçenek adında virgül yok | evet | 1 | 4 |
| Satır sayfası | Üstte alanlar, altta içerik; sayfa ve alan yorumları | evet | 1 | 5 |
| Satır sayfası özel düzeni | Tüm satırlarda ortak düzen: başlıkta sabitlenmiş alanlar, alan grupları, boşsa gizle, gizli alanlar | evet | 1 | 5 |
| Satır sayfasında ilişki görünümleri | İlişkili satırlar satır sayfasında tablo olarak gömülü | evet | 1 | 5 |
| Görev veritabanı modu | Alt görevler, bağımlılıklar ve sprintler ekleyen hazır mod | hayır | 2 | 10+ |
| Sprintler | Görev veritabanında sprint planlama | hayır | 2 | 10+ |

### 2.10 Alan türleri

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Başlık | Tam bir tane; silinemez, türü değişmez | evet | 1 | 4 |
| Metin | Biçimli metin; bahsetmeler | evet | 1 | 4 |
| Sayı | Gösterim biçimleri: sayı, binlik ayraç, yüzde ve 40'tan çok para birimi | evet | 1 | 4 |
| Sayı: çubuk ve halka gösterimi | İlerleme çubuğu/halkası; renk ve bölen | hayır | 1 | 4 |
| Seçim | Tek etiket; yazıp Enter ile yeni seçenek, 10 renk, sürükleyerek sıra, sıra sıralamayı belirler | evet | 1 | 4 |
| Çoklu seçim | Birden çok etiket; yazma tüm listeyi değiştirir | evet | 1 | 4 |
| Durum | Seçenekler üç sabit grupta (yapılacak, sürüyor, tamamlandı); varsayılan seçenek | evet | 1 | 4 |
| Tarih | Tek tarih ya da aralık, isteğe bağlı saat, biçim (tam, kısa, A/G/Y, G/A/Y, Y/A/G, göreli), 12/24 saat, saat dilimi | evet | 1 | 4 |
| Kişi | Üyeler veya gruplar, çoklu; satır erişimi verebilir (Plan 5b: `row_access`, done) | evet | 1 | 5b |
| Dosyalar ve medya | Çoklu dosya; yükleme, sürükleme, bağlantı; sıralanabilir | evet | 1 | 4 |
| Onay kutusu | Doğru/yanlış | evet | 1 | 4 |
| URL | Yeni sekmede açılır | evet | 1 | 4 |
| E-posta | E-posta istemcisini açar | hayır | 1 | 4 |
| Telefon | Arama önerir; biçim zorlanmaz | hayır | 1 | 4 |
| Formül | Salt okunur; sonuç metin, sayı, boolean, tarih, kişi, sayfa veya liste | evet | 1 | 4 |
| İlişki | Başka veri kaynağına veya kendine bağlantı (bkz. 2.14) | evet | 1 | 4 |
| Roll-up | İlişkili sayfalardan alan özetler (bkz. 2.14) | evet | 1 | 4 |
| Oluşturulma zamanı | Otomatik, salt okunur | evet | 1 | 4 |
| Son düzenlenme zamanı | Otomatik, salt okunur | evet | 1 | 4 |
| Oluşturan | Otomatik kullanıcı | evet | 1 | 4 |
| Son düzenleyen | Otomatik kullanıcı | hayır | 1 | 4 |
| Kimlik (Unique ID) | Otomatik artan numara, isteğe bağlı önek; 1'den başlar, silinenleri de sayar, elle değişmez; önekle sayfa adresi | evet | 1 | 4 |
| Konum | Cihaz konumu, yer adı ya da adres; enlem/boylam; filtre ve sıralama metin üzerinden | hayır | 1 | 4 |
| Alan türü değiştirme | Var olan alanın türü değiştirilir, değerler dönüştürülür | hayır | 1 | 4 |
| Tarih hatırlatıcısı | Tarih alanında belirli zamanda bildirim; tekrarlayan hatırlatıcı yok | hayır | 2 | 10+ |
| Buton alanı | Satır başına tıklanınca eylem adımları çalıştırır (bkz. 2.15) | hayır | 2 | 10+ |
| Doğrulama | Yalnız wiki veritabanlarında; doğrulandı/süresi doldu/yok, doğrulayan ve süre | hayır | 2 | 10+ |
| AI otomatik doldurma alanları | AI özet, anahtar sözcük, çeviri, özel doldurma | hayır | Kapsam dışı | — |

### 2.11 Görünümler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Tablo | Satırlar öğe, sütunlar alan; her hücrede düzenleme, gruplama, alt öğeler | evet | 1 | 5 |
| Tablo ayarları | Sütun genişliği, hücre sarma, sütun dondurma, dikey çizgiler, sütun gizleme | evet | 1 | 5 |
| Pano | Gruplara göre sütunlar; kartları ve sütunları sürükleme | evet | 1 | 5 |
| Pano ayarları | Kart önizlemesi (kapak/içerik/dosya), kart boyutu ve düzeni, renkli sütunlar, sütun hesabı | evet | 1 | 5 |
| Liste | Sade satırlar; yalnız alanlar; alt öğe iç içe gösterimi | evet | 1 | 5 |
| Grafik | Dikey/yatay çubuk, çizgi, halka, sayı; eksen, yığma, renk teması, başlık, PNG/SVG; 200 grup, 50 alt grup | evet | 1 | 5 |
| Form | Her soru bir alan; zorunlu, açıklama, gönder düğmesi, onay metni; yanıtlar tabloya satır olarak düşer | evet | 1 | 5 |
| Form: koşullu mantık | Çoktan seçmeli cevaba göre soru dallanması (Business/Enterprise) | hayır | 1 | 5 |
| Görünüm sekmeleri | Görünüm ekleme, ad, çoğaltma, silme, sıralama; sekmede simge/metin | evet | 1 | 5 |
| Alan görünürlüğü ve sırası | Görünüm başına gösterilen alanlar ve sıraları | evet | 1 | 5 |
| Sayfa açma biçimi | Yan peek, orta peek ya da tam sayfa; tablo/pano/liste varsayılanı yan peek | hayır | 1 | 5 |
| Bağlantılı görünüm | Aynı kaynağın başka sayfada farklı filtreli görünümü | evet | 1 | 5 |
| Görünüm bağlantısını kopyalama | Belirli görünüme bağlantı | hayır | 1 | 5 |
| Yükleme sınırı | Görünümde ilk yüklenen satır sayısı ve "daha fazla yükle" | hayır | 1 | 5 |
| Takvim | Ay ya da hafta; hangi tarih alanı; hafta sonu göster; sürükleyerek gün değiştirme ve aralık uzatma | hayır | 2 | 10+ |
| Zaman çizelgesi | Saatten 5 yıla yakınlaştırma, Bugün düğmesi, yan tablo, çubuk kenarını sürükleme, renk | hayır | 2 | 10+ |
| Zaman çizelgesi bağımlılık okları | İlişkiye göre öğeler arası oklar | hayır | 2 | 10+ |
| Galeri | Kart önizlemesi, kart boyutu, ad gizleme, sürükleyerek sıra | hayır | 2 | 10+ |
| Akış (feed) | Sosyal akış gibi üst üste kartlar; yorum ve görüntülenme sayısı | hayır | 2 | 10+ |
| Harita | Konum alanı gerekir; aynı anda en çok 100 iğne; iğneye tıklayınca sayfa | hayır | 2 | 10+ |
| Pano görünümü (dashboard) | Birden çok görünümden widget; satırda en çok 4, toplam 12; ortak filtreler (Business/Enterprise) | hayır | 2 | 10+ |
| Form: herkese açık bağlantı ve anonim yanıt | Çalışma alanı dışına açık form; gönderen anonim kalabilir | hayır | 2 | 10+ |
| Form: yanıt kopyasını e-postayla gönderme | Gönderene yanıtlarının kopyası | hayır | Kapsam dışı | — |

### 2.12 Filtre, sıralama, gruplama, hesaplama

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Basit filtre | Alan + koşul | evet | 1 | 4 |
| Herkes için kaydet | Filtre ve sıralama kişisel kalır ya da herkese kaydedilir | hayır | 1 | 5 |
| Hızlı filtre çipleri | Görünüm araç çubuğunda filtre düğmeleri | evet | 1 | 5 |
| Gelişmiş filtre | VE/VEYA grupları, arayüzde 3 seviye iç içe | evet | 1 | 4 |
| Koşullar: metin ve başlık | İçerir, içermez, eşittir, eşit değil, ile başlar, ile biter, boş, boş değil | evet | 1 | 4 |
| Koşullar: sayı ve kimlik | =, ≠, >, ≥, <, ≤, boş, boş değil | hayır | 1 | 4 |
| Koşullar: tarih | Önce, sonra, aralık; geçen/bu/gelecek hafta-ay-yıl; bugün, yarın, dün, bir hafta/ay önce/sonra | hayır | 1 | 4 |
| Koşullar: seçim ve durum | Eşittir, eşit değil, boş, boş değil; durumda grup adı da kullanılabilir | evet | 1 | 4 |
| Koşullar: çoklu seçim | İçerir, içermez, boş, boş değil | evet | 1 | 4 |
| Koşullar: kişi | İçerir, içermez, boş, boş değil; değer "ben" olabilir | evet | 1 | 4 |
| Koşullar: ilişki | İçerir, içermez, boş, boş değil | evet | 1 | 4 |
| Koşullar: onay kutusu | Eşittir, eşit değil | evet | 1 | 4 |
| Koşullar: dosya | Boş, boş değil | hayır | 1 | 4 |
| Koşullar: formül | Sonuç türünün koşulları | evet | 1 | 4 |
| Koşullar: roll-up | Liste sonuçta herhangi biri/hepsi/hiçbiri + iç koşul; sayı ve tarih sonuçta kendi koşulları | hayır | 1 | 4 |
| Koşullar: zaman damgaları | Oluşturulma/son düzenlenme için tarih koşulları | hayır | 1 | 4 |
| Alt öğe filtre kapsamı | Yalnız üstler, üstler ve altlar, yalnız altlar | hayır | 1 | 4 |
| Sıralama | Birden çok sıralama, sürükleyerek öncelik; artan/azalan | evet | 1 | 4 |
| Seçenek sırasına göre sıralama | Seçim ve çoklu seçim seçenek sırasıyla sıralanır | evet | 1 | 4 |
| Formül ve roll-up ile sıralama | Formülle sıralanır; roll-up yalnız sayısal sonuçta | evet | 1 | 4 |
| Gruplama: durum | Durum grubuna ya da seçeneğe göre | evet | 1 | 4 |
| Gruplama: seçim, çoklu seçim, kişi, ilişki, onay, formül | Değere göre gruplar; formülde sonuç türüne göre | evet | 1 | 4 |
| Gruplama: tarih | Göreli, gün, hafta, ay, yıl | hayır | 1 | 4 |
| Gruplama: metin ve sayı | Metinde tam değer ya da baş harf; sayıda aralık (başlangıç, bitiş, adım) | hayır | 1 | 4 |
| Alt gruplama | İkinci gruplama katmanı (pano, tablo ve diğerleri) | evet | 1 | 4 |
| Grup ayarları | Grup gizle/göster, boş grupları gizle, elle/artan/azalan grup sırası, renkli sütunlar | evet | 1 | 5 |
| Alt satır hesabı: her alan | Tümünü say, değerleri say, benzersiz say, boş/dolu say, boş/dolu yüzdesi | hayır | 1 | 5 |
| Alt satır hesabı: sayı | Toplam, ortalama, medyan, en küçük, en büyük, aralık | hayır | 1 | 5 |
| Alt satır hesabı: tarih | En erken, en geç, tarih aralığı | hayır | 1 | 5 |
| Alt satır hesabı: onay kutusu | İşaretli, işaretsiz, yüzdeleri | hayır | 1 | 5 |
| Koşullu renk | Kurala göre satır ya da hücre rengi; tablo, liste, pano, takvim, zaman çizelgesi, akış | hayır | 2 | 10+ |

### 2.13 Formüller 2.0

İşlevler aileye göre gruplanmıştır. Formül motorunun hedefi Notion 2.0 dilinin tamamıdır.

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Editör | Çok satır (Shift+Enter), Tab girinti, `/* */` yorumlar, alanlar ad çipi olarak görünür | evet | 1 | 4 |
| Operatörler | `+ - * / % ^`, karşılaştırmalar, and/or/not (`&&`, `!`), üçlü `koşul ? a : b` | evet | 1 | 4 |
| Nokta gösterimi ve ilişki zinciri | Çoğu işlev `x.fn()` biçiminde; ilişkili sayfaların alanlarına `.map(current.prop(...))` ile erişim | evet | 1 | 4 |
| Değişkenler | `let`, `lets` | evet | 1 | 4 |
| Lambda değişkenleri | Liste işlevlerinde `current` ve `index` | evet | 1 | 4 |
| Tür sistemi | Metin, sayı, boolean, tarih (saat/aralık), kişi, sayfa, liste; boş değerler 0, "", [] | evet | 1 | 4 |
| Kontrol işlevleri | `if`, `ifs`, `and`, `or`, `not`, `empty`, `equal`, `unequal` | evet | 1 | 4 |
| Metin işlevleri | `length`, `substring`, `contains`, `replace`, `lower`, `upper`, `repeat`, `trim`, `split`, `format`, `join`, `toNumber` | evet | 1 | 4 |
| Düzenli ifade işlevleri | `test`, `match`, `replaceAll` | hayır | 1 | 4 |
| Biçimlendirilmiş çıktı | `style` (renk, kalın, italik vb.), `unstyle`, `link` | evet | 1 | 4 |
| Sayı işlevleri | Aritmetik, `round`, `ceil`, `floor`, `abs`, `sign`, `sqrt`, `cbrt`, `exp`, `ln`, `log10`, `log2`, `pi`, `e`, `min`, `max`, `sum`, `mean`, `median`, `formatNumber` | evet | 1 | 4 |
| Tarih işlevleri | `now`, `today`, `parseDate`, `timestamp`, `fromTimestamp`, yıl…dakika, `dateAdd`, `dateSubtract`, `dateBetween`, `dateRange`, `dateStart`, `dateEnd`, `formatDate` | evet | 1 | 4 |
| Liste işlevleri | `at`, `first`, `last`, `slice`, `concat`, `flat`, `sort`, `reverse`, `unique`, `includes`, `find`, `findIndex`, `filter`, `some`, `every`, `map` | evet | 1 | 4 |
| Kişi ve sayfa işlevleri | `name`, `email`, `id` | hayır | 1 | 4 |
| Formül, roll-up, formül zinciri | Formül roll-up'ı besler, roll-up başka formülü besler; tablolar arası | evet | 1 | 4 |
| Saate bağlı formüller | `now()` kullanan formül okunduğu anda güncel değer verir | evet | 1 | 4 |
| Hata gösterimi | Hatalı formül editörde açıklamayla gösterilir; hücre çökmez | hayır | 1 | 4 |
| AI formül yardımcısı | Formülü doğal dilden yazar | hayır | Kapsam dışı | — |

### 2.14 Roll-up ve ilişkiler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Tek yönlü ilişki | Varsayılan; yalnız bu tarafta alan | evet | 1 | 4 |
| İki yönlü ilişki | Karşı tarafta eş alan oluşur; iki taraf birlikte güncellenir | evet | 1 | 4 |
| Kendine ilişki | Tek alan iki yönlü çalışır ya da iki alanlı çift (ör. önceki/sonraki) | evet | 1 | 4 |
| İlişki sınırı | Bir sayfa ya da sınırsız | hayır | 1 | 4 |
| Başka sayfa ağacındaki veritabanına ilişki | Hedef veri kaynağı erişilebilir olmalı | evet | 1 | 4 |
| İlişkiyle filtre ve gruplama | İçerir/boş koşulları; bazı görünümlerde gruplama | evet | 1 | 4 |
| Roll-up: orijinal ve benzersiz değerler | Orijinali göster, benzersiz değerleri göster | hayır | 1 | 4 |
| Roll-up: sayımlar | Tümü, değerler, benzersiz, boş, dolu; boş/dolu yüzdesi | evet | 1 | 4 |
| Roll-up: sayı | Toplam, ortalama, medyan, en küçük, en büyük, aralık | hayır | 1 | 4 |
| Roll-up: tarih | En erken, en geç, tarih aralığı | hayır | 1 | 4 |
| Roll-up: onay kutusu | İşaretli, işaretsiz, yüzdeleri | evet | 1 | 4 |
| Roll-up: grup başına | Grup başına sayı ve yüzde | hayır | 1 | 4 |
| Formül alanı üzerinde roll-up | Hedefteki formül sonucunu özetler | evet | 1 | 4 |
| Roll-up'ın roll-up'ı | Notion'da izin yok; bizde de aynı kural | hayır | 1 | 4 |
| Alt öğeler | Üst/alt öğe alanı; tablo/liste/zaman çizelgesinde iç içe ya da düz; tüm görünümlerde geçerli | hayır | 1 | 4 |
| Alt öğe işlemleri | Üstü çoğaltınca/silince alt ağaç da; taşıyınca hedefte alt öğeler açılır | hayır | 1 | 4 |
| Bağımlılıklar | Engelleyen/engellenen ilişkisi; tarih kaydırma kipleri, hafta sonunu atlama | hayır | 2 | 10+ |

### 2.15 Şablonlar, butonlar, otomasyonlar

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Veritabanı şablonu | Hazır alan değerleri, içerik blokları, alt sayfalar; veritabanına özgü | evet | 1 | 5 |
| Varsayılan şablon | Yeni satır bu şablonla açılır | evet | 1 | 5 |
| Şablonda ilişki ön ayarı | Şablondan açılan her satır aynı sayfalara bağlanır | hayır | 1 | 5 |
| Şablon düzenleme | Şablonu düzenle, çoğalt, sil | evet | 1 | 5 |
| Tekrarlayan şablonlar | Günlük/haftalık/aylık/yıllık, aralık, başlangıç ve saat; iç içe şablon sınırları | hayır | 2 | 10+ |
| Buton bloğu | Ad, emoji ve sıralı eylemler; tam erişim/düzenleme gerekir | hayır | 1 | 6 |
| Buton eylemi: blok ekleme | Butonun altına/üstüne ya da sayfa başına/sonuna blok | hayır | 1 | 6 |
| Buton eylemi: sayfa ekle ve sayfaları düzenle | Veritabanına satır ekleme, alan değiştirme; hedefe yetki gerekir | hayır | 2 | 10+ |
| Buton eylemi: bildirim | En çok 20 üyeye ya da kişi alanına, isteğe bağlı mesaj | hayır | 2 | 10+ |
| Buton eylemi: onay, sayfa/URL açma, değişken | Çalışmadan önce onay; yeni oluşan sayfayı açma; sonraki adımlar için değişken | hayır | 2 | 10+ |
| Buton eylemlerinde bahsetme ve formül | Eylemlerde `@` ve formül; blok ekleme ve sayfa açmada formül yok | hayır | 2 | 10+ |
| Otomasyon tetikleyicileri | Sayfa eklendi, alan düzenlendi (koşullu), tekrarlayan zaman | hayır | 2 | 10+ |
| Otomasyon koşulları ve kapsamı | Tüm koşullar doğru olmalı; tüm veritabanı ya da tek görünüm | hayır | 2 | 10+ |
| Otomasyon eylemleri | Buton adımlarıyla aynı iç eylemler; tetikleyen sayfaya bahsetme; zincirleme yok | hayır | 2 | 10+ |
| Otomasyon durumu | Hatada otomatik durur, "Etkin" ile sürdürülür; kilitli veritabanında çalışmaz | hayır | 2 | 10+ |
| Buton/otomasyon: Gmail ile e-posta | Bağlı Gmail hesabından posta | hayır | Kapsam dışı | — |
| Buton/otomasyon: webhook | Bir adrese HTTP POST | hayır | Kapsam dışı | — |
| Buton/otomasyon: Slack bildirimi | Slack kanalına mesaj | hayır | Kapsam dışı | — |

### 2.16 Yorumlar, Gelen Kutusu, bildirimler

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Sayfa yorumları | Sayfa üstünde genel tartışma | hayır | 1 | 6 |
| Satır içi yorum | Seçili metne, blok menüsünden ya da ⌘/Ctrl+Shift+M; tek blok içinde | hayır | 1 | 6 |
| Yorum paneli | Sayfanın tüm yorumları; kişiye ve açık/çözülmüşe göre filtre | hayır | 1 | 6 |
| Çöz, yeniden aç, düzenle, sil | Onay işaretiyle çözme; çözülmüş filtresinden yeniden açma | hayır | 1 | 6 |
| Tepkiler | Yorumlara ve vurgulanan metne emoji | hayır | 1 | 6 |
| Yorumda bahsetme ve ek | Yorum içinde `@` ve dosya | hayır | 1 | 6 |
| Satır ve alan yorumları | Veritabanı satırına ve dolu alanlara yorum; başlık, formül, roll-up, buton, kimlik hariç | hayır | 1 | 6 |
| Gelen Kutusu içerikleri | Bahsetmeler, yanıtlar, takip edilen sayfalar, kişi alanı atamaları, davetler; sayfaya göre gruplu | hayır | 1 | 6 |
| Gelen Kutusu filtreleri | Okunmamış, okunmuş, arşiv; türe göre gizleme | hayır | 1 | 6 |
| Gelen Kutusu işlemleri | Okundu/okunmadı, arşivle, yerinde yanıtla, çöz; okunanları/tümünü arşivle | hayır | 1 | 6 |
| Kişi alanı bildirim ayarı | Kişi alanı ataması bildirimi: kullanıcı ve grup / yalnız kullanıcı / yok | hayır | 1 | 6 |
| Masaüstü anlık bildirimi | Bahsetmeden yaklaşık 10 sn sonra; uygulama açıkken e-posta/anlık bildirim bastırılır | hayır | 1 | 2 |
| Sayfa takibi | "Bana bildir": tüm yorumlar ya da yalnız yanıt ve bahsetmeler; veritabanında önemli güncellemeler | hayır | 2 | 10+ |
| Önerilen düzenlemeler | Bloğa değişiklik önerisi; kabul/ret | hayır | 2 | 10+ |
| Mobil anlık bildirim | Görülmezse 5 dk sonra telefona | hayır | Kapsam dışı | — |
| E-posta bildirimi | Okunmayan bildirimler e-postayla | hayır | Kapsam dışı | — |
| Slack ve Teams bildirimi | Bildirimlerin dış sohbet uygulamasına gitmesi | hayır | Kapsam dışı | — |

### 2.17 Sürüm geçmişi, çöp, kilit

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Sürüm kaydı sıklığı | Düzenlerken 10 dakikada bir ve son düzenlemeden 2 dakika sonra | hayır | 1 | 3 |
| Sürüm saklama süresi | Notion'da 7/30/90 gün, Enterprise sınırsız; bizde sınırsız | hayır | 1 | 3 |
| Sürümü geri yükleme | Tüm sürümü geri yükleme ya da içinden blok kopyalama; en az düzenleme yetkisi | hayır | 1 | 3 |
| Veritabanı geri yükleme | Satırlar ve alanlar döner, satır içerikleri dönmez; görünümler değişebilir | hayır | 1 | 3 |
| Sürüm karşılaştırma | Sürümler arası değişiklikleri vurgulama | hayır | 1 | 3 |
| Çöp kutusu | 30 gün çöpte, sonra 30 gün "silinmiş" aşaması, sonra kalıcı; "çöpü boşalt" düğmesi yok | evet | 1 | 1 |
| Çöpe atma yolları | Kenar çubuğu menüsü, sayfa menüsü, blok tutamacı, çöpe sürükleme, seçiliyken Delete | evet | 1 | 1 |
| Çöpten geri yükleme | Sayfa sayfa geri yükleme; çöpteki sayfa düzenlenemez | evet | 1 | 1 |
| Çöpte arama | Çöp kutusu içinde arama | hayır | 1 | 1 |
| Kalıcı silme | Sayfa sayfa; kimse geri getiremez | hayır | 1 | 1 |
| Sayfa kilidi | Herkes için salt okunur; "Bana aç" (başkalarına kilitli kalır) ya da "Herkese aç" | hayır | 1 | 3 |
| Veritabanı kilidi | Görünüm ve alanlar donar, veri düzenlenebilir; güvenlik kontrolü değil | hayır | 1 | 5 |
| Yedekten geri yükleme | Notion'da destek ekibi son 30 günün yedeğinden döner; bizde zaman yolculuğu ve gecelik yedek | hayır | 1 | 9 |
| Arşivleme | Sayfa erişilebilir kalır, aramadan gizlenir; alt sayfalar da arşivlenir (Business/Enterprise, beta) | hayır | 2 | 10+ |

### 2.18 Arama

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Hızlı bul | ⌘/Ctrl+P ya da K; boşken son sayfalar | evet | 1 | 6 |
| Tam ifade | Tırnak içinde tam eşleşme | hayır | 1 | 6 |
| Sonuç sıralaması | En iyi eşleşme, son düzenleme, oluşturulma (artan/azalan) | hayır | 1 | 6 |
| Arama filtreleri | Yalnız başlık, oluşturan, teamspace, içinde (sayfa + alt sayfalar), tarih | hayır | 1 | 6 |
| Dizin kapsamı | Notion yorumları, bahsetmeleri ve seçim değerlerini dizinlemez; veritabanı araması alan değerlerine bakar | hayır | 1 | 6 |
| Türkçe ve CJK karakterler | Unicode arama | evet | 1 | 6 |
| Arşivlenmişleri dahil etme | Varsayılan gizli; filtreyle dahil | hayır | 2 | 10+ |
| Komut araması | Masaüstünde sistem çapında arama başlatıcısı | hayır | 2 | 10+ |
| AI ile arama | Tüm kaynaklarda AI araması | hayır | Kapsam dışı | — |
| Bağlı uygulamalarda arama | Slack, Drive gibi bağlı kaynaklarda arama | hayır | Kapsam dışı | — |

### 2.19 İçe ve dışa aktarma

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Markdown ve CSV dışa aktarma | Sayfa Markdown, veritabanı CSV + satır başına Markdown; callout HTML olarak; CSV'de ilişkiler metin olur | hayır | 1 | 8 |
| Alt sayfaları dahil etme | Alt sayfalar ayrı dosya; alt sayfalar için klasör seçeneği | hayır | 1 | 8 |
| Tüm çalışma alanını dışa aktarma | Yalnız sahip; tüm teamspace'ler, başkalarının özel sayfaları hariç | yapıldı (Plan 9): yalnız sahibin açabildiği sayfalar | 1 | 9 |
| Markdown ve metin içe aktarma | Dosyalar sayfa olur | hayır | 1 | 6 |
| CSV içe aktarma | Satırlar sayfa olur; yalnız ekler, var olanı güncellemez | hayır | 1 | 6 |
| İçe aktarma dosya sınırları | Notion'da ücretsiz 5 MB, ücretli 50 MB (PDF 20 MB); ZIP 5 GB. Bizde (Plan 6 Task 10, ölçülen; spec §12): Markdown/metin dosyası en çok 270 KB (bir sayfanın 1,8 MB'lık D1 kopyasına sığan yoğun dosya), en çok 100 dosya; CSV en çok 1.400 satır (satır başına ~10 yazma, bir saatlik 15.000'lik içe aktarma bütçesi) ve 500 sütun | hayır | 1 | 6 |
| HTML dışa aktarma | ZIP; çözülmüş ve açık yorumlar dahil edilebilir | hayır | 2 | 10+ |
| PDF dışa aktarma | İçerik, kağıt boyutu ve ölçek seçenekleri; başarısızsa HTML | hayır | 2 | 10+ |
| Yazdırma | Normal sayfalar tarayıcıdan; tam sayfa veritabanı önce PDF | hayır | 2 | 10+ |
| Word, HTML, PDF, ZIP içe aktarma | Belge ve arşivlerden sayfa üretme | hayır | 2 | 10+ |
| Uygulamalardan içe aktarma | Evernote, Trello, Confluence, Asana ve benzeri | hayır | Kapsam dışı | — |

### 2.20 API ve MCP

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| REST API: sayfa, blok, veri kaynağı, kullanıcı | Nesne modeli; sürüm başlığı zorunlu; çöp alanı `in_trash` | evet | 1 | 7 |
| Yanıt alanları (2025-09-03) | Sayfada `is_archived`; veri kaynağında `is_inline`, `database_type`, `database_parent` (sayfa, kap bloğu ya da çalışma alanı); durumda `default_option`; `users/me`'de `bot.workspace_id`, `bot.workspace_limits` | evet: ErNation'da karşılığı olmayanlar Notion'un belgelenmiş varsayılanı (`is_archived: false`, `database_type: null`); `bot.owner` kişidir (anahtar kişi olarak davranır; belgelenmiş fark, P7-R111), göremediği üst sayfa `workspace` okunur; numaralı listenin `list_format`'ı iç içelik derinliğinden (başka biçim yazılamaz: 400 `list_format_by_depth`); sütundaki düz sayfanın `parent`'ı sayfadır (Plan 7 Task 9c, tasarım §8) | 1 | 7 |
| Veri kaynağı sorgusu | Filtre, sıralama, imleçli sayfalama | evet | 1 | 7 |
| Markdown uçları | Sayfayı Markdown olarak oku, oluştur, eşleşmeyle değiştir | evet | 1 | 7 |
| Arama API'si | Başlığa göre sayfa ve veri kaynağı | evet | 1 | 7 |
| Görünüm API'si | Görünüm oluştur, oku, güncelle, sil; filtre, sıralama, türe özgü ayar | hayır | 1 | 7 |
| Yorum API'si | Yorum oluştur, oku, listele, güncelle, sil | hayır | 1 | 7 |
| Dosya yükleme API'si | Tek parça 20 MB; ekli dosya bağlantıları süreli | hayır | 1 | 7 |
| Erişim anahtarı (integration token) | Araçlar ve uygulamalar anahtarla bağlanır | evet | 1 | 7 |
| Hız ve boyut sınırları | Notion'da bağlantı başına dakikada 180 istek; metin parçası 2.000 karakter; istek başına 100 blok | evet | 1 | 7 |
| MCP: arama ve okuma | Arama, sayfa/veritabanı okuma (Markdown), listeler, geri bağlantılar | evet | 1 | 7 |
| MCP: sayfa işlemleri | Oluştur, güncelle, taşı, çoğalt, çöpe at, geri yükle | evet | 1 | 7 |
| MCP: veri kaynağı sorgusu | Satır kipi ve SQL kipi | evet | 1 | 7 |
| MCP: veritabanı ve görünüm yönetimi | Veritabanı oluştur, şema güncelle, görünüm oluştur/güncelle | hayır | 1 | 7 |
| MCP: yorumlar | Oluştur, oku, güncelle, sil, çöz, tepki | hayır | 1 | 7 |
| MCP: sürümler | Sürüm görüntüle, değişiklikleri oku, geri yükle | hayır | 1 | 7 |
| MCP: dosyalar | Yükleme, ek oluşturma, indirme bağlantıları | hayır | 1 | 7 |
| MCP: kullanıcılar, teamspace'ler, gruplar, favoriler | Kendini oku, kullanıcı/teamspace/grup listesi, favori güncelleme | evet | 1 | 7 |
| Sayfa bazında entegrasyon erişimi | Entegrasyon paylaşım menüsünden sayfaya eklenir; oku/yaz/ekle ve kullanıcı bilgisi yetenekleri | hayır | 2 | 10+ |
| Webhook'lar | Sayfa, veritabanı, görünüm, yorum, dosya olayları; 8 yeniden deneme, ~24 saat | hayır | 2 | 10+ |
| MCP: önerilen düzenlemeler | Öneri oluştur, oku, kabul/ret | hayır | 2 | 10+ |
| MCP: takvim, ajanlar, beceriler, toplantı notları, bellek | Notion Calendar ve AI araçları | hayır | Kapsam dışı | — |
| Yönetici (Enterprise) API | Kurumsal dışa aktarma ve yönetim | hayır | Kapsam dışı | — |

### 2.21 Masaüstü uygulaması

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Mac ve Windows uygulaması | macOS ve Windows (x64/Arm); Linux yok | hayır | 1 | 2 |
| Sekmeler | Tüm sekmeler tek örneği paylaşır, kenar çubuğu yeniden yüklenmez; üzerine gelince önizleme; yeni sekme aramayla açılır | hayır | 1 | 1 |
| Sekme kısayolları | ⌘/Ctrl+T yeni, ⌘/Ctrl+Shift+T kapananı aç, ⌘/Ctrl+tık yeni sekmede | hayır | 1 | 1 |
| Yeni pencere | ⌘/Ctrl+Shift+N; Option+Shift+tık sayfayı yeni pencerede | hayır | 1 | 2 |
| Otomatik güncelleme | Arka planda; menüden elle kontrol | hayır | 1 | 2 |
| Yeniden yükleme ve yakınlaştırma | ⌘/Ctrl+R; ⌘/Ctrl + / − | hayır | 1 | 2 |
| Bağlantıları uygulamada açma | Web bağlantıları tercihe göre uygulamada açılır | hayır | 1 | 2 |
| Beta kanalı | Tercihlerden önizleme sürümü | hayır | 2 | 10+ |
| Çevrimdışı sayfalar | Sayfa başına "çevrimdışı kullan"; veritabanında ilk 50 satır; bağlanınca eşitleme; metin birleşir, diğer alanlarda tek taraf kalabilir | hayır | 2 | 10+ |
| Mobil uygulamalar | iOS ve Android | hayır | Kapsam dışı | — |

### 2.22 Görsel tasarım

| Özellik | Notion davranışı | Bizde kullanılıyor | Aşama | Plan |
|---|---|---|---|---|
| Tema | Açık, koyu, sistem; hesap genelinde | hayır | 1 | 1 |
| Yazı tipleri | Varsayılan sans, Serif, Mono; bizde açık lisanslı karşılıklar (bkz. 3) | hayır | 1 | 3 |
| Yazı boyutu ölçeği | Gövde, başlık, H1–H3 boyutları ve aralıkları (bkz. 3) | hayır | 1 | 3 |
| Metin ve arka plan paleti | 10 ad; açık ve koyu temada ayrı değerler (bkz. 3) | evet | 1 | 3 |
| Seçim etiket renkleri | Açık pastel dolgu, koyu metin; koyu temada koyu dolgu | evet | 1 | 5 |
| Uygulama çerçevesi renkleri | Sayfa, kenar çubuğu, ayraç, üzerine gelme, vurgu mavisi | hayır | 1 | 1 |
| Sayfa düzeni ölçüleri | İçerik genişliği, kenar boşluğu, kapak yüksekliği, simge boyutu (bkz. 3) | hayır | 1 | 3 |
| Kenar çubuğu görünümü | Yaklaşık 28 px satır, seviye başına girinti, gri üzerine gelme tonu | hayır | 1 | 1 |
| Blok tutamacı ve + düğmesi | Sol boşlukta, üzerine gelince görünür | hayır | 1 | 3 |
| Slash ve blok menüsü görünümü | Gruplu liste, simge kutusu, başlık + gri alt yazı; arama kutulu blok menüsü | hayır | 1 | 3 |
| Menü gölgeleri ve köşe yarıçapları | Üç katmanlı yumuşak gölge; blok/kart 8 px, kontrol 6 px, etiket 3 px | hayır | 1 | 3 |
| Tablo, pano, galeri ölçüleri | Satır ve başlık yüksekliği, hücre dolgusu, pano sütunu ve galeri kartı genişliği | hayır | 1 | 5 |
| Bildirim (toast) ve araç ipucu | Koyu yuvarlak bildirim kendiliğinden kaybolur; koyu araç ipucunda kısayol satırı | hayır | 1 | 1 |
| Geçişler | Kısa üzerine gelme geçişleri; menüler hafif ölçekle açılır; azaltılmış hareket desteği | hayır | 1 | 3 |
| Simgeler | Bizde açık kaynak simgeler (Lucide, Phosphor); Notion simgeleri kullanılmaz | evet | 1 | 1 |
| Masaüstü başlık çubuğu | Başlık alanında ince sekme şeridi; Mac'te pencere düğmeleri solda, Windows'ta sağda | hayır | 1 | 2 |
| Yüksek karşıtlık | Cihaz başına yüksek karşıtlık kipi | hayır | 2 | 10+ |

## 3. Görsel tasarım değerleri

Değerler 2026-11-29'da gerçek bir Notion çalışma alanında, tarayıcının hesapladığı stillerden ölçüldü (1440×900, açık ve koyu tema). Etiketler: **ölçüldü** (bu ölçümden), **topluluk** (topluluk ölçümü, bizde doğrulanmadı), **tahmin**. Bu değerlerden kendi tema değişkenlerimiz yazılır; Notion'un CSS dosyaları kopyalanmaz.

### 3.1 Yazı

| Öğe | Değer | Güven |
|---|---|---|
| Varsayılan yazı tipi | Sistem sans yığını: `ui-sans-serif, -apple-system, system-ui, "Segoe UI Variable Display", "Segoe UI", Helvetica, "Apple Color Emoji", Arial, sans-serif, "Segoe UI Emoji", "Segoe UI Symbol"` | ölçüldü |
| Mono yazı tipi | `SFMono-Regular, Menlo, Consolas, "PT Mono", "Liberation Mono", Courier, monospace` | ölçüldü |
| Serif karşılığı | Notion'unki lisanslı bir yazı tipi; bizde Source Serif 4 (OFL) | tahmin |
| Gövde | 16 px / satır 24 px, 400, metin #2C2C2B (koyu #F0EFED) | ölçüldü |
| Sayfa başlığı | 40 px / 48 px, 700, yatay dolgu 8 px | ölçüldü |
| H1 | 30 px, 600, satır 1,3 | topluluk |
| H2 | 24 px / 31,2 px, 600, dolgu 2 px | ölçüldü |
| H3 | 20 px / 26 px, 600, dolgu 2 px | ölçüldü |
| Küçük metin kipi | ~14 px gövde | tahmin |
| Satır içi kod | Mono, ~%85 boyut, metin #CF5148, zemin `rgba(33,27,23,0.05)` (koyu `rgba(255,255,255,0.055)`), köşe 4 px, dolgu 0,2em 0,4em | ölçüldü |
| Kenar çubuğu | Satır metni 14 px, 500, #5F5E59; bölüm başlığı 12 px, 500, #A19E99; ikincil metin #7D7A75 | ölçüldü |
| Üst çubuk | 14 px, 400; Paylaş düğmesi 28 px yükseklik, 8 px yatay dolgu, köşe 6 px | ölçüldü |
| Veritabanı etiket/özellik metni | 14 px, 500 / satır 21 px | ölçüldü |

### 3.2 Renk paleti

Notion bugün her renk için bir aile kullanır. Blok rengi olarak **metin** = ailenin ikincil metin tonu, **arka plan** = ailenin ikincil zemin tonu (ölçülen mavi callout zemini bununla birebir aynı). Üçüncül zemin seçili/üzerine gelme ve etiket tonlarında kullanılır.

| Ad | Açık metin | Açık arka plan | Açık 3. zemin | Koyu metin | Koyu arka plan | Koyu 3. zemin |
|---|---|---|---|---|---|---|
| Gri | #7D7A75 | #F0EFED | #E6E5E3 | #7D7A75 | #383836 | #5F5E59 |
| Kahverengi | #9F765A | #F5EDE9 | #EBDFD7 | #9F765A | #45362D | #6D5340 |
| Turuncu | #D27B2D | #FBEBDE | #F3DDCB | #D27B2D | #53361F | #88522F |
| Sarı | #CB9434 | #F9F3DC | #F2E3B7 | #CB9434 | #504425 | #836426 |
| Yeşil | #50946E | #E8F1EC | #D7E6DD | #50946E | #263D30 | #37674C |
| Mavi | #387DC9 | #E5F2FC | #CEE3F7 | #387DC9 | #233850 | #355F8B |
| Mor | #9A6BB4 | #F3EBF9 | #E8DBF2 | #9A6BB4 | #3C2D47 | #674D7B |
| Pembe | #C14C8A | #FAE9F1 | #F4D8E4 | #C14C8A | #4E2B3C | #7B4760 |
| Kırmızı | #CF5148 | #FCE9E7 | #F7D9D5 | #CF5148 | #502C29 | #924943 |
| Camgöbeği (yeni) | #2C8B9E | #E0F3F7 | #CAE9F0 | #2C8B9E | #143D45 | #226471 |

Camgöbeği ailesi Notion'un değişkenlerinde var; renk menüsünde görünüp görünmediği doğrulanmadı.

Nötrler (açık / koyu, hepsi ölçüldü):

| Rol | Açık | Koyu |
|---|---|---|
| Sayfa zemini | #FFFFFF | #191919 |
| Kenar çubuğu zemini | #F9F8F7 | #202020 |
| Üçüncül zemin (üzerine gelme, seçili satır) | #F0EFED | #383836 |
| Ana metin | #2C2C2B | #F0EFED |
| İkincil metin | #7D7A75 | #ADA9A3 |
| Üçüncül metin (yer tutucu) | #A19E99 | #7D7A75 |
| Kenarlık | #E6E5E3 | #383836 |
| İnce kenarlık / ayraç | #F0EFED | #2C2C2B |
| İkincil ikon | #8E8B86 | #ADA9A3 |
| Vurgu mavisi (düğme, bağlantı odağı) | #2783DE | #2783DE |
| Kenar çubuğu sağ çizgisi | içe 1 px gölge #F0EFED | — |
| Tablo satır çizgisi | 1 px `rgba(42,28,0,0.07)` | — |

#### 3.2.1 Okunurluk için değişen değerler (görev 16)

Kural: okunurluk Notion'la birebir aynılıktan önce gelir (WCAG 2.1 AA: normal metin ≥ 4.5:1, büyük metin / yer tutucu / ikon / odak halkası ≥ 3:1; devre dışı öğeler hariç). Aynı renk ailesinde en yakın geçen ton seçildi, yazı boyutlarına dokunulmadı. `web/test/contrast.test.ts` her gerçek (metin, zemin) çiftini ölçer; saydam katmanlar (`--button-hover`, `--drop-inside`) gerçek zemin üzerine bileştirilir. Ölçülen Notion değeri bu satırlarda artık uygulanmaz; üstteki tablolar ölçülen ham değerleri gösterir.

Yeni token'lar (aynı renk, ayrı rol): `--link` (bağlantı metni; `--accent` dolgu ve odak halkası olarak kalır), `--danger-text` (hata metni; `--danger` beyaz yazılı dolgu olarak kalır), `--{renk}-ink` (12 px avatar baş harfleri, `--{renk}-bg3` üzerinde). Avatar, hata metinleri, bağlantı ve `.ts-letter` bunları kullanır.

| Tema | Token | Eski | Yeni | Neden |
| --- | --- | --- | --- | --- |
| açık | `--text-secondary` | `#7d7a75` | `#5a5752` | okunurluk için (üçüncül metinden görünür bir basamak yukarıda) |
| açık | `--text-tertiary` | `#a19e99` | `#6d6a64` | okunurluk için |
| açık | `--sidebar-section` | `#a19e99` | `#6d6a64` | okunurluk için |
| açık | `--icon-secondary` | `#8e8b86` | `#8a8782` | okunurluk için |
| açık | `--danger-text` | `#cf5148` | `#c33d33` | okunurluk için |
| açık | `--link` | `#2783de` | `#1d6fbf` | okunurluk için |
| açık | `--yellow-text` | `#cb9434` | `#8e6824` | okunurluk için |
| açık | `--blue-text` | `#387dc9` | `#316fb4` | okunurluk için |
| açık | `--gray-text` | `#7d7a75` | `#6f6c67` | okunurluk için |
| açık | `--gray-ink` | `#7d7a75` | `#686561` | okunurluk için |
| açık | `--brown-text` | `#9f765a` | `#88654d` | okunurluk için |
| açık | `--brown-ink` | `#9f765a` | `#7d5d47` | okunurluk için |
| açık | `--orange-text` | `#d27b2d` | `#9e5c22` | okunurluk için |
| açık | `--orange-ink` | `#d27b2d` | `#91551f` | okunurluk için |
| açık | `--yellow-ink` | `#cb9434` | `#825f21` | okunurluk için |
| açık | `--green-text` | `#50946e` | `#407658` | okunurluk için |
| açık | `--green-ink` | `#50946e` | `#3b6e52` | okunurluk için |
| açık | `--blue-ink` | `#387dc9` | `#2d65a4` | okunurluk için |
| açık | `--purple-text` | `#9a6bb4` | `#8b55a8` | okunurluk için |
| açık | `--purple-ink` | `#9a6bb4` | `#804f9b` | okunurluk için |
| açık | `--pink-text` | `#c14c8a` | `#b53f7d` | okunurluk için |
| açık | `--pink-ink` | `#c14c8a` | `#a63973` | okunurluk için |
| açık | `--red-text` | `#cf5148` | `#c13c33` | okunurluk için |
| açık | `--red-ink` | `#cf5148` | `#b1372e` | okunurluk için |
| açık | `--teal-text` | `#2c8b9e` | `#257686` | okunurluk için |
| açık | `--teal-ink` | `#2c8b9e` | `#236f7e` | okunurluk için |
| açık | `--accent` | `#2783de` | `#2078cf` | okunurluk için |
| açık | `--danger` | `#cf5148` | `#cd4940` | okunurluk için |
| koyu | `--text-tertiary` | `#7d7a75` | `#a2a09c` | okunurluk için |
| koyu | `--sidebar-section` | `#7d7a75` | `#a2a09c` | okunurluk için |
| koyu | `--danger-text` | `#cf5148` | `#df8b85` | okunurluk için |
| koyu | `--link` | `#2783de` | `#61a4e7` | okunurluk için |
| koyu | `--yellow-text` | `#cb9434` | `#d6ac61` | okunurluk için |
| koyu | `--blue-text` | `#387dc9` | `#72a3d9` | okunurluk için |
| koyu | `--gray-text` | `#7d7a75` | `#a2a09c` | okunurluk için |
| koyu | `--gray-ink` | `#7d7a75` | `#d9d8d6` | okunurluk için |
| koyu | `--brown-text` | `#9f765a` | `#bb9d88` | okunurluk için |
| koyu | `--brown-ink` | `#9f765a` | `#dcccc1` | okunurluk için |
| koyu | `--orange-text` | `#d27b2d` | `#dc985b` | okunurluk için |
| koyu | `--orange-ink` | `#d27b2d` | `#f1d5bc` | okunurluk için |
| koyu | `--yellow-ink` | `#cb9434` | `#f4e7d2` | okunurluk için |
| koyu | `--green-text` | `#50946e` | `#6baf89` | okunurluk için |
| koyu | `--green-ink` | `#50946e` | `#c1ddcd` | okunurluk için |
| koyu | `--blue-ink` | `#387dc9` | `#c2d7ef` | okunurluk için |
| koyu | `--purple-text` | `#9a6bb4` | `#b18dc5` | okunurluk için |
| koyu | `--purple-ink` | `#9a6bb4` | `#dac8e3` | okunurluk için |
| koyu | `--pink-text` | `#c14c8a` | `#d587b0` | okunurluk için |
| koyu | `--pink-ink` | `#c14c8a` | `#eac1d7` | okunurluk için |
| koyu | `--red-text` | `#cf5148` | `#de8781` | okunurluk için |
| koyu | `--red-ink` | `#cf5148` | `#f2d0cd` | okunurluk için |
| koyu | `--teal-text` | `#2c8b9e` | `#37aec6` | okunurluk için |
| koyu | `--teal-ink` | `#2c8b9e` | `#aadde7` | okunurluk için |

Düzeltme turu 1: ikincil metin üçüncülden görünür biçimde güçlü kalsın diye (test: ≥ 1.2×) koyu `--text-secondary` `#ada9a3` → `#c4c1bb` ve koyu `--sidebar-text` `#ada9a3` → `#c4c1bb` (okunurluk için). Kapalı durumdaki anahtar için yeni `--switch-off`: açık `#8a8782`, koyu `#75726d` (eski: `--gray-bg3`, açıkta ~1.26:1; yeni ≥ 3:1, okunurluk için). Bırakma çizgisinin `opacity: 0.6` değeri kaldırıldı, çizgi tam `--drop-line` renginde ölçülür.

### 3.3 Düzen ölçüleri

| Öğe | Değer | Güven |
|---|---|---|
| Kenar çubuğu genişliği | 270 px varsayılan (sürüklenerek değişir) | ölçüldü |
| Kenar çubuğu satırı | 30 px yükseklik, 8 px kenar boşluğu, köşe 6 px | ölçüldü |
| Kenar çubuğu sayfa ikonu | 20×20 px | ölçüldü |
| Üst çubuk | 44 px | ölçüldü |
| İçerik genişliği (varsayılan) | 720 px, ortalı | ölçüldü |
| Tam genişlik | Yan dolgu 96 px (1170 px alanda içerik 978 px) | ölçüldü |
| Başlık ile içerik arası | İçerik üst dolgusu 8 px | ölçüldü |
| Sayfa kontrolleri satırı (simge/kapak ekle) | 40 px | ölçüldü |
| Callout | Dolgu 12 px, köşe 10 px | ölçüldü |
| Kod bloğu | Köşe 10 px | ölçüldü |
| Etiket köşesi | 4 px | ölçüldü |
| Kapak yüksekliği | Görüntü alanının %30'u | topluluk |
| Sayfa simgesi | Emoji 78 px, görsel 124 px; kapağın yarısına biner | topluluk |
| İç içe girinti | ~24 px / seviye | topluluk |
| Tablo satırı / başlığı | 32–36 px / 32–33 px; hücre dolgusu ~5–8 px (bizde 33 px satır ve başlık, 6 px 8 px dolgu) | topluluk, ölçülemedi (Plan 5 Task 5: oturum yok) |
| Tablo hesap satırı / grup başlığı | ~33 px / ~40 px (bizde 33 px ve 40 px) | topluluk, ölçülemedi (Plan 5 Task 5) |
| Pano sütunu | 260 px (küçük 180, büyük 320); kart köşesi 8 px; kartlar ve sütunlar arası 8 px (bizde `--board-col-*`, `--board-card-radius`, `--board-gap`) | topluluk, ölçülemedi (Plan 5 Task 6: oturum yok) |
| Galeri kartı | En az 260 px sütun (küçük 180, büyük 320); boşluk 16 px | topluluk |
| Yan peek paneli | Pencerenin ~yarısı, en az ~480 px | tahmin |
| Slash menüsü | ~324 px genişlik, en çok ~330 px yükseklik | tahmin |

## 4. Taşımada riskli konular

1. **Formül ifadeleri API ve MCP ile okunamayabilir.** Değerler okunur, ifade metni okunmayabilir. İfadeler elle aktarılacak; her satırda Notion'un sonucu ile motorun sonucu karşılaştırılacak.
2. **Formül → roll-up → formül zincirleri** birden çok veritabanına yayılabilir. Hesap sırası bağımlılık grafiğinden çıkarılmalı; bir ilişki değişince bağlı tablolar yeniden hesaplanmalı.
3. **Saate bağlı formüller** (`now()`) taşıma anında sabitlenemez. Karşılaştırma aynı referans zamanla yapılmalı ya da bu alanlar rapordan ayrı tutulmalı.
4. **Kendine ilişki çiftleri ve döngüler.** Bağımlılık grafiklerinde döngü olabilir; iki yönlü çiftler, tek yönlü ilişkiler ve başka sayfa ağacındaki hedefler eksiksiz eşlenmeli.
5. **Liste kesilmesi:** sayfa yanıtları ilişki, kişi ve roll-up listelerini 25 öğede keser. Kalanlar alan öğesi ucuyla tamamlanmalı.
6. **Dosya URL'leri süreli** (yaklaşık 1 saat). Dosya alanları ve dosya/görsel blokları taşıma sırasında indirilip bizim depoya yüklenmeli.
7. **Görünüm ayarları artık API ile okunabiliyor** (filtre, sıralama, türe özgü ayar). Her görünüm türünün aktarımı yine de test edilmeli; durum grubu filtreleri beta.
8. **Formül sonucuna göre filtre ve sıralama, "ben" filtreleri:** "ben" koşulu için kullanıcılar e-postayla doğru eşlenmeli.
9. **Satır sayfası özel düzeni ve satır sayfasına gömülü ilişki görünümleri** API'de kısmen görünür; aktarım elle kontrol edilmeli.
10. **Kimlik (Unique ID) numaraları ve sayaç** korunmalı; metinlerde bu numaralara atıf olabilir.
11. **Oluşturma/düzenleme zamanı ve kişisi** Notion'dan okunur; bizim içe aktarma ucumuz bunları olduğu gibi yazabilmeli.
12. **Desteklenmeyen bloklar** (form, buton, Drive vb.) türünü gösterir, içeriğini vermez. Senkronize blokların bağı korunmaz.
13. **Yorumların metin aralığına bağı** kaybolabilir; yorum yazarları kullanıcı eşlemesiyle aktarılmalı.
14. **Sayfa izinleri API'de yok;** paylaşım, misafirler ve teamspace üyelikleri elle yeniden kurulmalı.
15. **Sayfa geçmişi API'de yok;** sürüm geçmişi ErNation'da taşıma anından başlar.
16. **Hız sınırı** (Notion'un alt planlarında saniyede ~3 istek) ve blokların seviye seviye okunması büyük taşımayı uzatır; taşıma kaldığı yerden devam edebilmeli.
17. **Unicode adlar ve Türkçe sıralama:** alan ve seçenek adlarında emoji, daire içinde rakam ve özel işaretler olabilir; sıralama Türkçe harf düzenine uymalı.
18. **Dış araçlar alan ve seçenek adlarını birebir kullanır** (AI ajanları, Atlas). Adlar hiç değiştirilmeden taşınmalı.
19. **Çok kaynaklı veritabanları** ve aynı kaynağa bakan çok sayıda bağlantılı görünüm doğru kaynağa bağlanmalı.
20. **Arama başlık tabanlı ve eksik;** içerik envanteri aramayla değil sayfa ağacı ve veri kaynağı sorgularıyla çıkarılmalı.
21. **Dışa aktarma ZIP'i yapıyı kaybeder,** API desteklenmeyen blokları kaybeder. İkisi birlikte kullanılıp farkları karşılaştırılmalı.
22. **Çok büyük sayfalar** (on binlerce karakter, yüzlerce satır içi kod ve bahsetme) editörde hızlı açılmalı; taşıma provasında ölçülmeli.

## 5. Doğrulanmamış

Kaynak notlarda doğrulanmamış ya da çelişkili olarak işaretlenen konular. Bu konulara bağlı ayrıntılar uygulamadan önce canlı Notion'da kontrol edilecek.

Editör ve sayfa:
- Tüm açılırları açıp kapatan kısayol (⌘/Ctrl+Alt+T): yardım sayfaları çelişiyor.
- Kod bloğunda Mermaid önizlemesi yardım sayfasında anlatılmıyor.
- Yol (breadcrumb) bloğunun davranışı; sayfa düzeyinde kelime sayısı; `[[` ile sayfa bağlantısı.
- Grafik ve form bloklarının sayfa bloğu olarak varlığı.
- API'de görünen ama yardım sayfalarında olmayan bloklar: başlık 4, sekme bloğu.
- Tarih bahsetmesinde saat ve aralık; hatırlatıcının ofset ve tekrar seçenekleri.
- Geri bağlantıların gösterim seçenekleri.
- Markdown yapıştırmanın dönüşümü ve düz metin yapıştırma kısayolu.
- Yeni sayfada şablon seçimi ve şablon galerisi ayrıntıları.
- Çeviri özelliğinin AI olup olmadığı.
- Dosya yükleme sınırlarında yerelleştirilmiş sayfalarla İngilizce sayfa arasındaki fark.

Veritabanı:
- Satır içi ve tam sayfa veritabanı arası dönüşüm.
- Varsayılan şablon ayarının "Yeni" düğmesini nasıl etkilediği; tekrarlayan şablonlarda saat dilimi ve bitiş tarihi.
- Satır sayfası özel düzeninin ayrıntıları (yardım sayfası açılmadı).
- API'dekinden fazla filtre koşulları (özel göreli tarih, "içinde"), hızlı filtre arayüzü, görünüm kilidi, yükleme sınırı.
- Onay kutusu alt satır hesaplarının yardım sayfasında yer alması.
- `formatDate` ve `formatNumber` anlamları; işlev imzaları resmî olarak yayımlanmamış.
- Kişi alanına göre satır erişiminin plan şartı; doğrulama alanının süre seçenekleri; alan türü dönüştürme kuralları.
- Notion'da satır erişimiyle verilen 'Tam erişim'in paylaşma/taşıma hakkı doğrulanmadı; ErNation'da bu haklar yalnız ACL'den gelir (R10/F5).

Çalışma alanı ve paylaşım:
- Kenar çubuğu ön ayarlarının plan şartı.
- Enterprise'da sahibin özel sayfaları görme araçları.
- Yayınlanmış sayfada düzenleme/yorum seçenekleri.
- İzin gruplarının oluşturma sınırları.
- Hatırlatıcı ve önerilen düzenleme ayrıntıları.
- Sayfa çoğaltma ve taşımanın ayrıntıları.
- Sayfa analitiği ve çalışma alanı analitiğinin plan şartı.
- Masaüstü derin bağlantı şeması.
- Çevrimdışı otomatik indirmenin plan şartı (kaynaklar Plus ve Business diye çelişiyor).

API ve sınırlar:
- Çok parçalı yüklemede parça boyutu ve içerik türleri; sayfa boyutu üst sınırı (genelde 100 deniyor); webhook imza doğrulaması.
- Formül ifadesinin veri kaynağı şemasından okunup okunamadığı (deneyerek doğrulanacak).
- Yorumların satır içi metin aralığı bağının API'de korunup korunmadığı.
- Ücretsiz plan blok sınırı (genelde 1.000 deniyor), misafir sayısı, ücretli depolama değerleri; sayfa başına blok ve veritabanı başına satır üst sınırı.

Görsel tasarım:
- Tahmin olarak işaretlenen bütün değerler: kenar çubuğu genişlikleri, küçük metin boyutu, serif ve mono yazı tiplerinin kimliği, koyu temada etiket renkleri ve üzerine gelme tonları, tutamaç konumları, menü boyutları, bildirim ve araç ipucu ayrıntıları, peek genişliği, masaüstü sekme şeridi ölçüleri, Mac pencere düğmesi konumu, animasyon süreleri.
- Çelişkiler: içerik genişliği (708 / 720 / 760), başlık kalınlığı (600 / 700), koyu arka plan (#191919 / eski #2F3437), iki ayrı topluluk paleti.
- Lisanslar: react-notion-x (MIT), Novel (Apache-2.0), AFFiNE/BlockSuite, AppFlowy ve NotionKit lisansları depolarından okunmadı.

Ekibin çalışma alanı:
- Bazı formüllerin `now()` kullanıp kullanmadığı (ifadeler görünmüyor).
- Yorum kullanımı, misafirler, üye rolleri, sayfa izinleri ve sürüm geçmişi incelenemedi.
