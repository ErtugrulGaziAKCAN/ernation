import { join } from 'node:path';

// What seed.setup.ts made, for the screens of the sweep (e2e/.state is
// git-ignored and wiped by e2e/serve.mjs at every start).

export const GUEST = { email: 'misafir@ernation.test', name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' };
export const LONG_TITLE = 'Çeyrek sonu ürün, tasarım ve mühendislik ortak yol haritası toplantısının ayrıntılı notları ve kararları';
export const LONG_TEAMSPACE = 'Ürün, Tasarım ve Mühendislik Ortak Çalışma Grubu';

/** The seeded pages' titles, by their key in Seed: a page screen must show exactly its own. */
export const TITLES = {
  tree: 'İş Ağacı 🧪',
  child: 'Birinci alt',
  plan: 'Ekip Planı',
  long: LONG_TITLE,
  privatePage: 'Özel Not',
  shared: 'Paylaşılan Not',
  editor: 'Proje Notları',
  locked: 'Kilitli Not',
  allBlocks: 'Tüm Bloklar',
  menus: 'Menü Denemesi',
  media: 'Medya Sayfası',
  history: 'Sürüm Notları',
  historyEmpty: 'Taze Not',
  trashedPage: 'Çöpteki Not',
  trashedChild: 'Çöpteki Alt Not',
  buttonPage: 'Toplantı şablonu',
  commentsRoot: 'Yorumlu sayfa',
  commentsPanel: 'Yorum paneli',
  commentsOrphan: 'Yeniden yazılan sayfa',
  commentsDb: 'Yorumlu görevler',
  commentsRow: 'Yorumlu görev',
  tasks: 'Görevler',
  projects: 'Projeler',
  emptyDb: 'Boş Tablo',
  readonlyDb: 'Okuma Tablosu',
  taskRow: 'Ana sayfa tasarımı',
  viewsOverflow: 'Görünüm taşması',
  charts: 'Grafik denemesi',
  tableDemo: 'Tablo denemesi',
  bigTable: 'Büyük tablo',
  galleryDemo: 'Galeri denemesi',
  boardDemo: 'Pano denemesi',
  projectSummary: 'Proje Özeti',
  noAccessSummary: 'Erişimsiz Özet',
  trashedSummary: 'Çöp Özeti',
  elsewhere: 'Başka Sayfa',
  calendarDemo: 'Takvim denemesi',
  rowLayout: 'Satır düzeni',
  lockedDb: 'Kilitli tablo',
  forms: 'Form denemesi',
  taskTemplate: 'Toplantı',
  templateDemo: 'Şablon denemesi',
  emptyTemplateRow: 'Şablonsuz satır',
  backlinkTarget: 'Bağlı Not',
  backlinkSource: 'Bağlantı Kaynağı',
  meetingNotes: 'Toplantı notları',
  secretPlan: 'Gizli plan',
} as const;
/** The first row of "Satır düzeni" (Plan 5 Task 9): the row page of the layout screens. */
export const LAYOUT_ROW = 'Tasarım incelemesi';
export type PageKey = keyof typeof TITLES;
/** The titles of a cell's comment pages (Seed.commentsPages, Seed.commentsScratches). */
export const COMMENT_TITLES = { page: 'Yorumlu sayfa', scratch: 'Çözülecek yorumlar' } as const;

/** The body of a menus page: a heading, a line to select, a line to paste on and one to type on. */
export const MENUS_BODY = ['# Haftalık plan', 'Toplantı notları burada duruyor.', 'Bağlantı yapıştırılacak satır:', 'Yazma satırı:'].join('\n\n');

export type Person = 'owner' | 'member' | 'guest';
export type Seed = {
  clientId: string;
  redirect: string;
  genel: string;
  closed: string;
  tree: string;
  child: string;
  plan: string;
  long: string;
  privatePage: string;
  shared: string;
  editor: string;
  locked: string;
  allBlocks: string;
  menus: string;
  media: string;
  history: string;
  historyEmpty: string;
  /** Plan 6 Task 13: "Çöpteki Not" (in Genel, in the trash) and its sub-page "Çöpteki Alt Not", trashed with it. Changed by no screen. */
  trashedPage: string;
  trashedChild: string;
  /** Plan 6 Task 11: "Toplantı şablonu", a button "Toplantı notu" whose template holds a heading, a to-do and an image; the guest may view it. Changed by no screen. */
  buttonPage: string;
  /** Plan 6 Task 4: "Yorumlu sayfa", the parent of the cells' comment pages below; shared with the guest (view). Opened by no screen. */
  commentsRoot: string;
  /**
   * Plan 6 Task 4, by matrix cell id (each cell comments on its own pages, seed.setup.ts): "Yorumlu
   * sayfa" under commentsRoot: an open inline thread on "toplantı" (the owner's comment, the
   * member's reply, the member's 👍 on the first comment) and an image with a block thread; the
   * guest may view it. Changed by no screen.
   */
  commentsPages: Record<string, string>;
  /** Plan 6 Task 4, by matrix cell id: "Çözülecek yorumlar" under commentsRoot, one line; comment-thread-resolved adds a thread to it and resolves it (the only screen that opens it). */
  commentsScratches: Record<string, string>;
  /**
   * Plan 6 Task 5: "Yorum paneli" (inline comments beside the text, the default): open text threads
   * on "toplantı" and "Karar" (a member's reply), a resolved one on "çözüldü", a page discussion (a
   * member's reply). "Yeniden yazılan sayfa": a text thread whose text an agent replaced (it has
   * lost its context). "Yorumlu görevler" and its row "Yorumlu görev": a thread on its Durum and a
   * page discussion. Changed by no screen. (The cells' "Yorumlu sayfa" and "Çözülecek yorumlar" use
   * "Yalnız simge": their badge, bubble and floating thread screens look the same at every size.)
   */
  commentsPanel: string;
  commentsOrphan: string;
  commentsDb: string;
  commentsRow: string;
  /** The Durum property of "Yorumlu görevler". */
  commentsDurum: string;
  /** Databases (Plan 4 Task 10): Görevler (8 rows of mixed types) related to Projeler, an empty one, one the member may only view, and a row of Görevler. */
  tasks: string;
  projects: string;
  emptyDb: string;
  readonlyDb: string;
  taskRow: string;
  /** Property ids of Görevler by name. */
  taskProps: Record<string, string>;
  /** Plan 5 Task 3: a database of 12 table views (the tab overflow), changed by no later seed. */
  viewsOverflow: string;
  /** Plan 5 Task 7: Görevler's chart view "Durum grafiği" (X = Aşama), and a database of one chart view per screen (changed by no screen). */
  taskChart: string;
  charts: string;
  chartViews: Record<'vertical' | 'horizontal' | 'line' | 'donut' | 'number' | 'stacked' | 'empty' | 'noAxis', string>;
  /** Plan 5 Task 5: "Tablo denemesi" (sub-items on) with a table view per screen, and "Büyük tablo" (3,000 rows); changed by no screen. */
  tableDemo: string;
  tableViews: Record<'wrapped' | 'frozen' | 'grouped' | 'calculations', string>;
  bigTable: string;
  /** Plan 5 Task 12: Görevler's "Galeri" (content previews), "Galeri denemesi" with a gallery view per screen (changed by no screen), and the read-only table's gallery. */
  taskGallery: string;
  galleryDemo: string;
  galleryViews: Record<'cover' | 'files' | 'small' | 'large' | 'noTitle' | 'grouped' | 'empty', string>;
  readonlyGallery: string;
  /** Plan 5 Task 6: Görevler's board "Pano" (by Aşama) and list "Liste"; "Pano denemesi" with a view per board or list screen; Okuma Tablosu's board (the member views it). Changed by no screen. */
  taskBoard: string;
  taskList: string;
  boardDemo: string;
  boardViews: Record<'colored' | 'content' | 'cover' | 'large' | 'swimlanes' | 'hidden' | 'ungrouped' | 'listGrouped', string>;
  readonlyBoard: string;
  /**
   * Plan 5 Task 10: "Proje Özeti" holds an inline database (Yol Haritası: a table view and a board
   * view "Pano") and a linked view of Görevler; "Erişimsiz Özet" a linked view of a database in
   * Kapalı Ekip (the member sees no access); "Çöp Özeti" an inline database in the trash; "Başka
   * Sayfa" the block of Yol Haritası outside its page (the "Bağlantılı görünüme çevir" prompt).
   * Changed by no screen.
   */
  projectSummary: string;
  roadmap: string;
  noAccessSummary: string;
  trashedSummary: string;
  elsewhere: string;
  /**
   * Plan 5 Task 13: Görevler's calendar "Takvim" by Bitiş (its rows dated in the month the sweep runs
   * in: five on the 3rd, a 3-day range across a week's edge, two with none), and "Takvim denemesi"
   * (the member may only view it) with a calendar per screen; changed by no screen.
   */
  taskCalendar: string;
  calendarDemo: string;
  calendarViews: Record<'month' | 'weekdays' | 'noDate', string>;
  /** The month the calendar rows are in (`YYYY-MM`). */
  calendarMonth: string;
  /** Plan 5 Task 9: "Satır düzeni" (a row layout, a side and a center view) and its rows (the first is LAYOUT_ROW); "Kilitli tablo", locked. Changed by no screen. */
  rowLayout: string;
  layoutRows: string[];
  layoutViews: Record<'side' | 'center', string>;
  lockedDb: string;
  /** Plan 5 Task 8: "Form denemesi" (the owner's, the member may view) and its form view "Talep formu": Durum required, "Neden?" shown when Durum is Engelli. */
  forms: string;
  formView: string;
  /**
   * Plan 6 Task 8: Görevler's template "Toplantı" (Durum Sürüyor, Sorumlu "Ben", Bitiş "Bugün", a
   * to-do body), its default; "Şablon denemesi" (one template) and its row with an empty body.
   * Changed by no screen.
   */
  taskTemplate: string;
  templateDemo: string;
  emptyTemplateRow: string;
  /**
   * Plan 6 Task 6: "Bağlı Not" (backlinks expanded) and "Bağlantı Kaynağı", whose body mentions it,
   * both under Ekip Planı (no subpage block). Ekip Planı itself has one backlink in a popover (Tüm
   * Bloklar' page link). Changed by no screen.
   */
  backlinkTarget: string;
  backlinkSource: string;
  /**
   * Plan 6 Task 2 (search): "Toplantı notları" in Genel, whose body holds "bütçe kararı", and the
   * owner's private "Gizli plan" with the same words (the member never finds it). Changed by no screen.
   */
  meetingNotes: string;
  secretPlan: string;
};

const STATE = process.env.E2E_STATE ? join(__dirname, '..', '..', process.env.E2E_STATE) : join(__dirname, '..', '.state');
export const SEED_FILE = join(STATE, 'sweep-seed.json');
export const stateFile = (who: Person) => join(STATE, `sweep-${who}.json`);
