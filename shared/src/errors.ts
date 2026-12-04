// Every error the Worker answers with, in one table: a stable machine code
// (snake_case) and its Turkish text. A JSON error is
// {"error": "<Turkish>", "code": "<code>", "params"?: {...}}; the web app shows
// the code in the user's language (web/src/i18n) and falls back to `error`.
// {name} in a message is filled from `params`.
//
// It lives in shared so the Worker (fail / errorBody) and the web app (its
// Turkish copy and the type that makes en.ts list every code) read the same
// table; neither imports the other's sources.

export const ERRORS = {
  // General
  unexpected: 'Beklenmeyen bir hata oluştu.',
  not_found: 'Bulunamadı.',
  invalid_request: 'Geçersiz istek.',
  request_too_large: 'İstek çok büyük.',
  json_required: 'İstek JSON olmalı.',
  session_required: 'Oturum açmanız gerekiyor.',
  account_pending: 'Hesabınız onay bekliyor.',
  forbidden: 'Bu işlem için izniniz yok.',
  too_many_attempts: 'Çok fazla hatalı deneme. Biraz bekleyip yeniden deneyin.',

  // Sign-in, invites, passwords
  invalid_email: 'Geçerli bir e-posta adresi yazın.',
  wrong_credentials: 'E-posta ya da şifre hatalı.',
  bootstrap_secret_invalid: 'Kurulum anahtarı geçersiz.',
  bootstrap_done: 'Kurulum tamamlanmış; davetleri sahip oluşturur.',
  bootstrap_invite_stale: 'Bu kurulum daveti artık geçerli değil; çalışma alanı kurulmuş.',
  invite_session_required: 'Davet ve şifre sıfırlama bağlantısı için oturum açın; erişim anahtarı yetmez.',
  invite_not_allowed: 'Davet oluşturma yetkiniz yok.',
  invite_role_owner_only: 'Bu rolle yalnız çalışma alanı sahibi davet edebilir.',
  page_invite_guest_only: 'Sayfa daveti yalnız misafir için olur.',
  account_exists: 'Bu e-postayla kayıtlı bir hesap zaten var.',
  signup_closed: 'Bu çalışma alanı şu an yalnız davetle katılım kabul ediyor.',
  account_pending_approval: 'Bu e-postanın katılma isteği onay bekliyor; önce Ayarlar › Kişiler › Katılma istekleri’nden onaylayın.',
  signup_limited: 'Çok fazla kayıt isteği var; daha sonra deneyin.',
  invite_use_link: 'Bu e-postaya davet gönderildi; davet bağlantısını kullanın.',
  account_exists_retry: 'Bu e-postayla kayıtlı bir hesap zaten var; yeniden deneyin.',
  account_not_found: 'Bu e-postayla kayıtlı bir hesap yok.',
  account_disabled: 'Bu hesap devre dışı.',
  reset_owner_only: 'Şifre sıfırlama bağlantısını yalnız çalışma alanı sahibi oluşturur.',
  invite_invalid: 'Davet bağlantısı geçersiz.',
  invite_used: 'Bu davet bağlantısı kullanılmış.',
  invite_expired: 'Bu davetin süresi dolmuş.',
  invite_not_found: 'Davet bulunamadı.',
  invite_revoke_owner_only: 'Bu daveti yalnız çalışma alanı sahibi iptal edebilir.',
  name_required: 'Adınızı yazın.',
  invalid_key: 'Geçersiz şifre anahtarı.',
  invalid_salt: 'Geçersiz tuz.',
  salt_reused: 'Yeni şifre için yeni bir tuz gerekir.',
  password_conflict: 'Şifre aynı anda değişti; yeniden deneyin.',
  current_password_required: 'Mevcut şifrenizi yazın.',
  wrong_current_password: 'Mevcut şifre hatalı.',
  no_password: 'Hesabınızda kaldırılacak bir şifre yok.',
  google_required: 'Şifreyi kaldırmak için hesabınıza bağlı bir Google hesabı olmalı.',
  account_session_required: 'Bu işlem için oturum açın; erişim anahtarı yetmez.',
  handoff_invalid: 'Giriş bağlantısının süresi doldu; yeniden deneyin.',

  // Access tokens
  token_session_required: 'Erişim anahtarı oluşturmak için oturum açın.',
  token_label_length: 'Anahtar adı 1 ile {max} karakter arasında olmalı.',
  token_limit: 'En fazla {max} etkin erişim anahtarı olabilir.',
  token_not_found: 'Erişim anahtarı bulunamadı.',
  token_self_only: 'Bir erişim anahtarı yalnız kendini silebilir; diğerleri için oturum açın.',
  capability_missing: 'Bu erişim anahtarının bu işlem için yeteneği yok ({capability}).',
  invalid_capabilities: 'Yetenek listesi geçersiz.',
  rate_limited: 'Çok fazla istek. Bir dakika sonra yeniden deneyin.',

  // Notion-shaped REST API (/v1)
  missing_version: 'Notion-Version başlığı gerekli.',
  unsupported_version: 'Bu Notion-Version desteklenmiyor; 2025-09-03 ya da sonrası gerekli.',
  invalid_request_url: 'Böyle bir API adresi yok.',
  single_data_source: "Bir veritabanında tek veri kaynağı olabilir (birden çok kaynak Aşama 2'de).",

  // AI connections (MCP connector, OAuth)
  connector_only: 'Bu bağlantı yalnız AI bağlayıcısında (/mcp) geçerli.',
  connection_session_required: 'Bağlı uygulamaları yönetmek için oturum açın.',
  connection_not_found: 'Bağlı uygulama bulunamadı.',
  search_too_short: 'Arama için en az 3 harf yazın (birden çok kelimede kelime başına en az 2; Çince, Japonca ya da Korece bir kelimede 2).',

  // People and preferences
  people_session_required: 'Kişi ve hesap ayarları için oturum açın; erişim anahtarı yetmez.',
  person_not_found: 'Kişi bulunamadı.',
  invalid_role: 'Geçersiz rol.',
  invalid_avatar: 'Geçersiz profil simgesi.',
  avatar_single_emoji: 'Profil simgesi tek bir emoji olmalı.',
  invalid_prefs: 'Geçersiz tercihler.',
  invalid_time_zone: 'Geçersiz saat dilimi.',
  prefs_too_large: 'Tercihler en fazla 1 KB olabilir.',
  other_account: 'Başka birinin hesap ayarlarını değiştiremezsiniz.',
  self_disable: 'Kendi hesabınızı devre dışı bırakamazsınız.',
  admin_limit: 'Üyelik yöneticisi yalnız üye ile misafir arasında rol değiştirebilir ve sahip olmayanları devre dışı bırakabilir.',
  last_owner: 'Çalışma alanının son sahibi rolünü bırakamaz.',
  role_conflict: 'Rolünüz aynı anda değişti; bu değişiklik yapılmadı.',

  // Workspace
  workspace_session_required: 'Çalışma alanı ayarları için oturum açın; erişim anahtarı yetmez.',
  workspace_name_length: 'Çalışma alanı adı 1 ile {max} karakter arasında olmalı.',
  invalid_icon: 'Geçersiz simge.',

  // Teamspaces
  teamspace_not_found: 'Teamspace bulunamadı.',
  teamspace_session_required: 'Teamspace’leri yönetmek için oturum açın; erişim anahtarı yetmez.',
  teamspace_name_length: 'Teamspace adı 1 ile {max} karakter arasında olmalı.',
  description_too_long: 'Açıklama en fazla {max} karakter olabilir.',
  invalid_access: 'Geçersiz erişim türü.',
  teamspace_archived: 'Teamspace arşivde; önce geri yükleyin.',
  owners_full_access: 'Teamspace sahiplerinin tam erişimi olmalı.',
  everyone_closed: 'Kapalı ve özel teamspace’lerde herkesin erişimi olamaz.',
  everyone_open_min: 'Açık teamspace’i çalışma alanındaki herkes en az görüntüleyebilir.',
  invalid_person: 'Geçersiz kişi.',
  guest_not_in_teamspace: 'Misafirler teamspace’e eklenemez.',
  teamspace_last_owner: 'Teamspace’in en az bir sahibi olmalı.',
  teamspace_last_owner_archived: 'Teamspace’in en az bir sahibi olmalı. Teamspace arşivlendiyse önce geri yükleyin.',
  not_teamspace_member: 'Bu kişi teamspace üyesi değil.',

  // Sharing
  invalid_level: 'Geçersiz izin seviyesi.',
  invalid_page: 'Geçersiz sayfa.',
  own_full_access: 'Kendi tam erişiminizi kaldıramazsınız.',
  share_conflict: 'Sayfanın izinleri aynı anda değişti; yeniden deneyin.',
  guest_cannot_invite: 'Misafirler yeni misafir davet edemez.',
  invite_link_session_required: 'Davet bağlantısı için oturum açın.',
  member_invite_pending: 'Bu e-posta için bekleyen bir üyelik daveti var; misafir daveti oluşturulamaz.',
  private_owner_fixed: 'Özel sayfanın sahibinin erişimi değiştirilemez.',
  private_people_only: 'Özel sayfa yalnız kişilerle paylaşılabilir.',
  guest_people_only: 'Misafirler yalnız kişilerle paylaşabilir.',
  closed_no_everyone: 'Kapalı ve özel teamspace sayfaları herkesle paylaşılamaz.',
  grant_not_found: 'Bu sayfada böyle bir izin yok.',

  // Pages
  page_not_found: 'Sayfa bulunamadı.',
  page_conflict: 'Sayfa aynı anda değişti; yeniden deneyin.',
  move_cycle: 'Bir sayfa kendi alt sayfasının altına taşınamaz.',
  invalid_position: 'Geçersiz konum.',
  invalid_parent: 'Geçersiz üst sayfa.',
  page_locked: 'Sayfa kilitli; önce kilidi açın.',
  parent_trashed: 'Üst sayfa çöp kutusunda; önce onu geri yükleyin.',
  not_in_trash: 'Bu sayfa çöp kutusunda değil.',
  purge_no_full_below: 'Bu sayfanın altında tam erişiminiz olmayan sayfalar ya da satırlar var; kalıcı olarak silinemez. Onlara tam erişimi olan biri silebilir.',
  purge_not_whole: 'Bu sayfanın altındaki bazı sayfalar çöp kutusunda değil; kalıcı olarak silinemez. Önce onları taşıyın ya da çöpe atın.',
  purge_too_large: 'Kalıcı olarak silmek için çok büyük: en çok {max} sayfa ya da satır. Çöp kutusu onu 30 gün sonra kendiliğinden siler.',
  position_full: 'Bu konuma daha fazla sayfa eklenemez; başka bir yere ekleyin.',
  template_not_movable: 'Şablonlar veritabanında kalır; dışarı taşınamaz.',
  invalid_title: 'Geçersiz başlık.',
  title_too_long: 'Başlık en fazla {max} karakter olabilir.',
  invalid_cover: 'Geçersiz kapak.',
  invalid_lock: 'Geçersiz kilit değeri.',
  invalid_font: 'Geçersiz yazı tipi.',
  nothing_to_change: 'Değiştirilecek bir alan yok.',

  // Page rooms (live editing)
  websocket_required: 'Bu adres WebSocket bağlantısı bekliyor.',
  client_update_required: 'ErNation güncellendi. Düzenlemeye devam etmek için sayfayı yenileyin.',
  database_has_no_content: 'Veritabanı sayfasının metin içeriği yok.',

  // Page content (REST and MCP)
  content_too_large: 'İçerik çok büyük (en çok {max} karakter).',
  invalid_content: 'İçerik okunamadı.',
  page_content_frozen: 'Bu sayfanın içeriği şu an düzenlenemiyor; sürüm geçmişinden geri yükleyin.',
  // Anchor and match edits of a page body (Plan 7 Task 4, shared/src/blocks/markdown-edit.ts)
  anchor_not_found: '“{anchor}” ile başlayan blok bulunamadı.',
  anchor_ambiguous: '“{anchor}” birden çok yerde geçiyor; daha uzun bir parça verin.',
  match_not_found: 'Değiştirilecek metin bulunamadı.',
  match_spans_blocks: 'Değiştirilecek metin tek bir bloğun içinde olmalı.',
  too_many_edits: 'Bir istekte en çok {max} değişiklik yapılabilir; daha küçük parçalara bölün.',
  room_busy: 'Bu sayfa şu an çok sayıda yapay zekâ düzenlemesi alıyor; {seconds} sn sonra yeniden deneyin. Sayfayı açık düzenleyen kişiler etkilenmez.',
  hidden_placeholder_in_body: 'Gövde “Erişilemeyen sayfa” yer tutucusu içeriyor; yer tutucular yalnız oldukları yerde kalabilir (insert ya da update ile); yeni gövdeye koymayın.',
  content_reference_changed: 'Gövde göremediğiniz bir sayfaya başvuruyor; “Erişilemeyen sayfa” yer tutucularını aynı sırada ve değiştirmeden bırakın, göremediğiniz bir sayfaya yeni başvuru eklemeyin.',
  // The Notion-shaped API's pages (Plan 7 Task 4)
  not_a_page: 'Bu bir veritabanı; sayfa değil.',
  workspace_parent: 'ErNation’da sayfa bir teamspace’te ya da bir sayfanın altında durur; teamspace’e taşımak için uygulamayı ya da MCP move-pages aracını kullanın.',
  page_content_full: 'Sayfa dolu: içerik en fazla 1,8 MB olabilir.',
  content_save_retry: 'İçerik kaydedildi ama veritabanına yazılamadı; biraz sonra yeniden deneyin.',

  // MCP query mode `sql` (Plan 7 Task 8)
  sql_invalid: 'SQL sorgusu geçersiz: {message}',
  sql_read_only: 'SQL kipi yalnız okur.',
  sql_timeout: 'SQL sorgusu çok uzun sürdü.',
  sql_too_many_tables: 'Bir sorguda en çok {max} veri kaynağı.',
  sql_too_large: 'SQL değeri, tabloları ya da yanıtı çok büyük (en çok {max} bayt); sorguyu daraltın.',
  sql_busy: 'Aynı anda çok sayıda SQL sorgusu çalışıyor; {seconds} sn sonra yeniden deneyin.',
  sql_unavailable: 'SQL kipi şu an kullanılamıyor (sürüm geçişi); biraz sonra yeniden deneyin.',

  // Version history
  version_not_found: 'Sürüm bulunamadı.',
  restore_unsaved: 'Geri yükleme yapılmadı: sürüm geçmişi şu an kaydedilemiyor. Biraz sonra yeniden deneyin.',
  restore_busy: 'Sayfada yazılmaya devam edildiği için geri yükleme yapılmadı; biraz sonra yeniden deneyin.',
  restore_limited: 'Bu sayfada bir saatte en çok {max} kez geri yükleme yapabilirsiniz; biraz sonra yeniden deneyin.',

  // Databases: schema and values (shared/src/database)
  invalid_schema: 'Alan tanımı geçersiz.',
  property_not_found: 'Alan bulunamadı.',
  property_name_taken: 'Bu adla bir alan zaten var.',
  property_limit: 'Bir veritabanında en çok {max} alan olabilir.',
  title_property_fixed: 'Başlık alanı silinemez ve türü değiştirilemez.',
  option_name_comma: 'Seçenek adında virgül olamaz.',
  invalid_property_value: '“{property}” alanının değeri geçersiz.',
  property_read_only: '“{property}” alanı otomatik hesaplanır; elle değiştirilemez.',
  invalid_status_option: '“{option}” bu durum alanının seçenekleri arasında yok.',
  // Notion-shaped rich text (shared/src/notion)
  text_too_long: 'Bir metin parçası en çok {max} karakter olabilir.',
  invalid_rich_text: 'Zengin metin geçersiz.',
  hidden_reference_changed: '“{property}” göremediğiniz bir sayfaya başvuruyor; “Erişilemeyen sayfa” yer tutucularını aynı sırada ve değiştirmeden bırakın.',
  // Notion-shaped blocks (/v1/blocks, Plan 7 Task 5)
  block_not_found: 'Blok bulunamadı.',
  invalid_block: 'Blok geçersiz.',
  too_many_blocks: 'Bir istekte en çok {max} blok gönderilebilir.',
  table_has_merged_cells: 'Birleştirilmiş hücreleri olan bir tablo API ile değiştirilemez.',
  list_format_by_depth: 'Numaralı listenin biçimi (1., a., i.) iç içelik derinliğinden gelir; bu yerde başka biçim kullanılamaz.',
  rollup_of_rollup: "Roll-up başka bir roll-up'ı özetleyemez.",
  unique_id_exists: 'Bu veritabanında zaten bir kimlik alanı var.',
  invalid_unique_id_prefix: 'Önek harfle başlar; en çok 10 büyük harf, rakam ve kısa çizgidir, kısa çizgiyle bitemez.',

  // Databases: pages and schema changes (worker/src/databases)
  not_a_database: 'Bu sayfa bir veritabanı değil.',
  unique_id_prefix_taken: 'Bu önek başka bir veritabanında kullanılıyor.',
  not_a_row: 'Bu sayfa bir veritabanı satırı değil.',
  relation_target_not_found: 'İlişkilendirilen sayfa bulunamadı.',
  formula_cycle: '“{property}” formülü kendine dolaylı olarak başvuruyor (döngü).',
  schema_conflict: 'Alanlar aynı anda değişti; yeniden deneyin.',
  conversion_restricted: '“{property}” seçenekli bir türe dönüştürülemez: göremediğiniz satırlara, veritabanlarına ya da kişilere uzanıyor.',
  invalid_filter: 'Filtre geçersiz.',
  invalid_sort: 'Sıralama geçersiz.',
  invalid_group: 'Gruplama geçersiz.',
  invalid_cursor: 'Sayfalama imleci geçersiz.',
  too_many_steps: 'Bu istek tek çağrıda yapılamayacak kadar çok adım gerektiriyor ({steps}, en çok {max}); daha küçük parçalara bölün.',

  // Databases: views and linked views (shared/src/views, worker/src/databases/views.ts)
  invalid_view: 'Görünüm ayarı geçersiz.',
  view_not_found: 'Görünüm bulunamadı.',
  last_view: 'Son görünüm silinemez.',
  view_limit: 'Bir veritabanında en çok {max} görünüm olabilir.',
  views_too_large: 'Görünüm ayarları çok büyük.',
  linked_view_limit: 'Bir sayfada en çok {max} bağlantılı görünüm olabilir.',
  // Inline databases and table → database (Plan 5 Task 10)
  not_in_page: 'Bu veritabanı bir sayfanın içinde değil.',
  import_too_large: 'Bir istekte en çok {max} satır aktarılabilir.',
  import_limited: 'Bu saatin satır aktarma sınırına ulaştınız; biraz sonra yeniden deneyin.',
  // In-view search and row moves (shared/src/query, worker/src/databases/query.ts and moves.ts)
  group_not_writable: 'Bu gruba taşımak için “{property}” alanı elle değiştirilebilir olmalı.',
  invalid_search: 'Arama metni en çok 200 karakter olabilir.',
  invalid_range: 'Takvim aralığı geçersiz.',
  // Form views (shared/src/views/form.ts, worker/src/databases/forms.ts)
  not_a_form: 'Bu görünüm bir form değil.',
  form_required: '“{property}” sorusu zorunlu.',
  form_unknown_question: '“{property}” bu formun sorularından biri değil.',
  form_rate_limited: 'Çok fazla yanıt gönderildi. Biraz sonra yeniden deneyin.',

  // The Notion import (Plan 8 Task 1: worker/src/import)
  import_key_invalid: 'İçe aktarma anahtarı geçersiz ya da süresi dolmuş.',
  import_session_required: 'Taşıma yalnız sahibin tarayıcı oturumuyla başlatılır.',
  import_open: 'Açık bir taşıma zaten var.',
  import_closed: 'Taşıma tamamlandı; içe aktarma yeniden açılamaz.',
  maintenance: 'ErNation bakımda: değişiklikler kısa bir süre kaydedilemez; okumak serbest. Bakım bitince yeniden deneyin.',
  maintenance_required: 'Bu işlem yalnız bakım kipi açıkken yapılır (Ayarlar › Notion\'dan taşıma › Bakım).',
  import_discarded: 'Bu taşıma atıldı; yeniden açılamaz. Yeni bir taşıma başlatılabilir.',
  import_locked: 'Bu içerik Notion\'dan taşınıyor; taşıma bitene kadar salt okunur.',
  import_retry: 'Taşıma adımı yazılamadı; aynı isteği yeniden gönderin.',
  import_file_pending: 'Bu dosyanın yüklemesi sürüyor; biraz sonra yeniden gönderin.',
  // Import batches (Plan 8 Task 3: worker/src/import/apply.ts); the first three are per-record result codes.
  import_target_exists: 'Bu kimlikte ErNation\'da oluşturulmuş bir sayfa var; taşıma onu değiştirmez.',
  import_target_purged: 'Bu kimlik ErNation\'da kalıcı olarak silindi; taşıma onu yeniden oluşturmaz.',
  import_parent_forbidden: 'Bu kaydın üst öğesi bu taşımaya ait değil.',
  import_batch_too_large: 'İçe aktarma parçası çok büyük ({max}).',
  import_move_cycle: 'Bu taşıma bir sayfayı kendi altına taşırdı.',

  // Database templates (Plan 6 Task 8)
  template_not_found: 'Şablon bulunamadı.',
  template_limit: 'Bir veritabanında en çok {max} şablon olabilir.',
  template_too_large: 'Bir şablonda en çok {max} alt sayfa olabilir.',
  template_not_shareable: 'Şablonlar veritabanının paylaşımını izler; ayrıca paylaşılamaz.',
  row_not_empty: 'Şablon yalnız boş bir sayfaya uygulanabilir.',

  // Files and link previews
  file_too_large: 'Dosya çok büyük (en çok {max} MB).',
  storage_full: 'Dosya alanı doldu; eski dosyaları silin ya da çalışma alanı sahibine bildirin.',
  duplicate_too_large: 'Çoğaltmak için çok büyük: en çok {max} sayfa ya da satır.',
  duplicate_limited: 'Bu saatin çoğaltma sınırına ulaştınız; biraz sonra yeniden deneyin.',
  file_not_found: 'Dosya bulunamadı.',
  invalid_file: 'Dosya yüklenemedi.',
  invalid_file_limit: 'Dosya sınırı 1 ile 100 MB arasında olmalı.',
  link_preview_failed: 'Bağlantının önizlemesi alınamadı.',

  // Staged uploads (Plan 7 Task 7: POST /v1/file_uploads)
  upload_not_found: 'Yükleme bulunamadı.',
  upload_expired: 'Yüklemenin süresi doldu; yeniden yükleyin.',
  upload_not_ready: 'Dosya henüz gönderilmedi.',
  file_urls_unavailable: 'Dosya indirme adresleri şu an verilemiyor: sunucuda imza anahtarı (FILE_URL_SECRET) tanımlı değil; çalışma alanı sahibine bildirin.',
  upload_quota: 'Bekleyen yüklemeleriniz en çok {max} MB olabilir; önce onları ekleyin ya da bir saat bekleyin.',

  // Comments (Plan 6 Task 3: worker/src/comments, PageRoom.threadOp)
  thread_not_found: 'Yorum dizisi bulunamadı.',
  comment_not_found: 'Yorum bulunamadı.',
  invalid_comment: 'Yorum geçersiz.',
  comment_too_large: 'Yorum çok uzun (en çok {max} karakter).',
  comments_full: 'Bu sayfadaki yorumlar sınıra ulaştı; eski dizileri silin ya da çözün.',
  comment_range_invalid: 'Satır içi yorum tek bir bloğun içindeki metne eklenebilir.',
  comment_anchor_invalid: 'Buraya yorum eklenemez.',
  thread_limit: 'Bu sayfada en çok {max} yorum dizisi olabilir.',
  thread_full: 'Bir yorum dizisinde en çok {max} yorum olabilir.',
  comment_save_retry: 'Yorum kaydedilemedi; biraz sonra yeniden deneyin.',
  invalid_reaction: 'Tepki geçersiz.',
  export_too_large: 'Dışa aktarmak için çok büyük: en çok {max} sayfa.',
  export_not_allowed: 'Misafirler yalnız tam erişimleri olan sayfaları dışa aktarabilir.',
  export_owner_only: 'Tüm çalışma alanını yalnız sahip dışa aktarabilir.',

  // Notion import (Plan 8: worker/src/import)
  invalid_import_record: 'İçe aktarma kaydı geçersiz: {reason}.',
  placeholder_not_shareable: 'Bu kişinin henüz hesabı yok; önce davet edin.',
  // Backup (Plan 9: worker/src/backup)
  backup_key_invalid: 'Yedek anahtarı geçersiz.',
  backup_table_unknown: 'Bu tablo yedeklenmiyor.',
  restore_target_not_empty: 'Geri yükleme yalnız boş bir veritabanına yapılır.',
  restore_not_open: 'Açık bir geri yükleme yok.',
  restore_manifest_mismatch: 'Açık geri yükleme başka bir geceye ait; aynı geceyle sürdürün.',
  restore_order: 'Önce üst kayıtlar yüklenmeli: bir satırın bağlı olduğu satır henüz yok.',
  file_exists: 'Bu dosyanın baytları zaten var.',
  room_not_empty: 'Bu odanın durumu boş değil; önce odaları sıfırlayın.',
} satisfies Record<string, string>;

export type ErrorCode = keyof typeof ERRORS;
export type ErrorParams = Record<string, string | number>;

/** Fills {name} placeholders of `template` from `params` (unknown names stay as written). */
export function fillParams(template: string, params?: Record<string, unknown>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (all, k: string) => (Object.hasOwn(params, k) ? String(params[k]) : all));
}

/** The Turkish text of an error code. */
export const errorMessage = (code: ErrorCode, params?: Record<string, unknown>) => fillParams(ERRORS[code], params);

/**
 * Google sign-in refusals: the callback redirects to /login?error=<code> and
 * the login page shows the text for it (short Turkish slugs, kept as they are
 * for links already out there).
 */
export const GOOGLE_REFUSALS = [
  'davet-yok', // no account and no live invite for this email
  'eposta-dogrulanmamis', // Google has not verified the email
  'hesap-kapali', // the account is disabled
  'google-hesap-farkli', // the account is linked to another Google account
  'davet-kullanilmis', // the invite was used by a racing sign-in
  'google-iptal', // the user cancelled on Google's page
  'google-hata', // code exchange or ID token check failed
  'google-suresi-doldu', // the 10-minute flow cookie is gone (expired or missing)
  'google-kapali', // Google sign-in is not configured
  'kayit-kapali', // self sign-up is closed
  'kayit-sinirli', // too many sign-up requests (per address or pending)
] as const;
export type GoogleRefusal = (typeof GOOGLE_REFUSALS)[number];
