// Invented text only. Every block type, prop, style and inline type, nested 3 deep.
// The inline content is in BlockNote's normal form (adjacent runs with equal styles merged,
// a line break attached to the run before it), the form BlockNote itself reads back.
import type { Block, InlineContent, StyledText, TableCell } from '../../src/blocks';

const t = (text: string, styles: StyledText['styles'] = {}): StyledText => ({ type: 'text', text, styles });

const SPECIAL = 'Özel: * _ ~ ` [ ] < > $ # \\ { } | & &amp; !';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;

const cell = (content: InlineContent[], props: Partial<TableCell['props']> = {}): TableCell => ({
  type: 'tableCell',
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1, ...props },
  content,
});

const BUTTON_TEMPLATE: Block[] = [
  { id: 'bt-h', type: 'heading', props: { ...COLORS, level: 2, isToggleable: false }, content: [t('Gündem')], children: [] },
  { id: 'bt-c', type: 'checkListItem', props: { ...COLORS, checked: false }, content: [t('Karar')], children: [] },
  { id: 'bt-k', type: 'codeBlock', props: { language: 'md', wrap: false, caption: '' }, content: [t('```js\nlet a = 1;\n```')], children: [] },
];

export const ALL_BLOCKS: Block[] = [
  { id: 'h1', type: 'heading', props: { ...COLORS, level: 1, isToggleable: false }, content: [t('Çalışma Notları')], children: [] },
  {
    id: 'h2',
    type: 'heading',
    props: { backgroundColor: 'blue', textColor: 'default', textAlignment: 'center', level: 2, isToggleable: false },
    content: [t('İkinci başlık')],
    children: [],
  },
  {
    id: 'h3',
    type: 'heading',
    props: { ...COLORS, textColor: 'purple', level: 3, isToggleable: true },
    content: [t('Açılır başlık')],
    children: [{ id: 'h3c', type: 'paragraph', props: { ...COLORS }, content: [t('Gizli içerik')], children: [] }],
  },
  {
    id: 'p-styles',
    type: 'paragraph',
    props: { ...COLORS },
    content: [
      t('Kalın', { bold: true }),
      t(' eğik', { italic: true }),
      t(' altı çizili', { underline: true }),
      t(' üstü çizili', { strike: true }),
      t(' kod `tik`', { code: true }),
      t(' kırmızı', { textColor: 'red' }),
      t(' sarı zemin', { backgroundColor: 'yellow' }),
      t(' hepsi', { bold: true, italic: true, underline: true, strike: true, textColor: 'green', backgroundColor: 'gray' }),
      t(' kalın kod', { bold: true, code: true }),
      t(' düz ve '),
      { type: 'link', href: 'https://example.test/yol?a=1&b=(2)', content: [t('bağ'), t(' kalın bağ', { bold: true })] },
      t(' satır\nikinci satır '),
      { type: 'mention', props: { kind: 'user', id: 'u-1', date: '', label: 'Ayşe Yılmaz' }, content: undefined },
      t(' ve '),
      { type: 'mention', props: { kind: 'page', id: 'p-9', date: '', label: 'Proje [taslak]' }, content: undefined },
      t(' tarih '),
      { type: 'mention', props: { kind: 'date', id: '', date: '2026-11-30', label: '' }, content: undefined },
      t(' denklem '),
      { type: 'inlineEquation', props: { latex: 'e^{i\\pi} + 1 = 0' }, content: undefined },
      t(' son.'),
    ],
    children: [],
  },
  { id: 'p-special', type: 'paragraph', props: { ...COLORS }, content: [t(SPECIAL)], children: [] },
  { id: 'p-lead', type: 'paragraph', props: { ...COLORS }, content: [t('  baştaki boşluk ve sondaki ')], children: [] },
  { id: 'p-marker', type: 'paragraph', props: { ...COLORS }, content: [t('- liste değil, 3. madde değil')], children: [] },
  { id: 'p-empty', type: 'paragraph', props: { ...COLORS }, content: [], children: [] },
  {
    id: 'p-colors',
    type: 'paragraph',
    props: { backgroundColor: 'orange', textColor: 'brown', textAlignment: 'right' },
    content: [t('Renkli paragraf')],
    children: [],
  },
  {
    id: 'b1',
    type: 'bulletListItem',
    props: { ...COLORS },
    content: [t('Birinci madde')],
    children: [
      {
        id: 'b1a',
        type: 'bulletListItem',
        props: { ...COLORS, textColor: 'pink' },
        content: [t('İç madde')],
        children: [
          { id: 'b1a1', type: 'numberedListItem', props: { ...COLORS }, content: [t('Üçüncü düzey')], children: [] },
          { id: 'b1a2', type: 'numberedListItem', props: { ...COLORS }, content: [t('Üçüncü düzey iki')], children: [] },
        ],
      },
    ],
  },
  { id: 'n1', type: 'numberedListItem', props: { ...COLORS, start: 3 }, content: [t('Üçten başlar')], children: [] },
  { id: 'n2', type: 'numberedListItem', props: { ...COLORS }, content: [t('Dört')], children: [] },
  { id: 'n3', type: 'numberedListItem', props: { ...COLORS, start: 9 }, content: [t('Dokuzdan sürer')], children: [] },
  { id: 'c1', type: 'checkListItem', props: { ...COLORS, checked: true }, content: [t('Bitti')], children: [] },
  { id: 'c2', type: 'checkListItem', props: { ...COLORS, checked: false }, content: [t('Bekliyor')], children: [] },
  {
    id: 'tg',
    type: 'toggleListItem',
    props: { ...COLORS, backgroundColor: 'green' },
    content: [t('Aç kapa')],
    children: [{ id: 'tgc', type: 'paragraph', props: { ...COLORS }, content: [t('İçeride')], children: [] }],
  },
  { id: 'q', type: 'quote', props: { backgroundColor: 'default', textColor: 'blue' }, content: [t('Bir alıntı', { italic: true })], children: [] },
  {
    id: 'code1',
    type: 'codeBlock',
    props: { language: 'typescript', wrap: true, caption: 'Örnek "kod" & açıklama' },
    content: [t('const a = `x`;\n```\n\tgirintili satır\n')],
    children: [],
  },
  { id: 'code2', type: 'codeBlock', props: { language: 'text', wrap: false, caption: '' }, content: [], children: [] },
  { id: 'code3', type: 'codeBlock', props: { language: 'mermaid', wrap: false, caption: '' }, content: [t('graph TD')], children: [] },
  { id: 'div', type: 'divider', props: {}, children: [] },
  {
    id: 'tbl-gfm',
    type: 'table',
    props: { textColor: 'default' },
    content: {
      type: 'tableContent',
      columnWidths: [null, null],
      headerRows: 1,
      rows: [
        { cells: [cell([t('Ad')]), cell([t('Not | puan')], { textAlignment: 'center' })] },
        { cells: [cell([t('Çiğdem', { bold: true })]), cell([t('90')], { textAlignment: 'center' })] },
        { cells: [cell([]), cell([t('a\nb')], { textAlignment: 'center' })] },
      ],
    },
    children: [],
  },
  {
    id: 'tbl-rich',
    type: 'table',
    props: { textColor: 'red' },
    content: {
      type: 'tableContent',
      columnWidths: [120, null, 80],
      headerRows: 1,
      headerCols: 1,
      rows: [
        { cells: [cell([t('Başlık')]), cell([t('Birleşik')], { colspan: 2, backgroundColor: 'yellow' })] },
        { cells: [cell([t('Satır')]), cell([t('Uzun')], { rowspan: 2, textColor: 'blue' }), cell([t('Sağ')], { textAlignment: 'right' })] },
        { cells: [cell([t('Alt')]), cell([t('Son')])] },
      ],
    },
    children: [],
  },
  {
    id: 'img',
    type: 'image',
    props: {
      backgroundColor: 'default',
      url: 'https://files.example.test/a "b".png',
      name: 'a.png',
      caption: 'Görsel <alt> & yazı',
      previewWidth: 320,
      textAlignment: 'center',
      showPreview: true,
      alt: 'Bir kedi',
      link: 'https://example.test/kedi',
    },
    children: [],
  },
  {
    id: 'vid',
    type: 'video',
    props: { backgroundColor: 'default', url: 'https://files.example.test/v.mp4', name: 'v.mp4', caption: '', previewWidth: 0, textAlignment: 'left', showPreview: false },
    children: [],
  },
  {
    id: 'aud',
    type: 'audio',
    props: { backgroundColor: 'red', url: 'https://files.example.test/s.mp3', name: 'ses', caption: 'Kayıt', textAlignment: 'right', showPreview: true },
    children: [],
  },
  {
    id: 'fil',
    type: 'file',
    props: { backgroundColor: 'default', url: 'https://files.example.test/r.zip', name: 'rapor.zip', caption: '', textAlignment: 'left', showPreview: true },
    children: [],
  },
  {
    id: 'pdf',
    type: 'pdf',
    props: { backgroundColor: 'default', url: 'https://files.example.test/k.pdf', name: 'kılavuz.pdf', caption: 'Kılavuz', previewWidth: 600, textAlignment: 'left', showPreview: true },
    children: [],
  },
  {
    id: 'bm',
    type: 'bookmark',
    props: { url: 'https://example.test/makale', title: 'Makale "başlığı"', description: 'Kısa özet & dahası', image: 'https://example.test/k.png', icon: 'https://example.test/i.ico' },
    children: [],
  },
  {
    id: 'cols',
    type: 'columnList',
    props: {},
    children: [
      {
        id: 'col1',
        type: 'column',
        props: { width: 1.5 },
        children: [
          {
            id: 'col1p',
            type: 'paragraph',
            props: { ...COLORS },
            content: [t('Sol sütun')],
            children: [{ id: 'col1pc', type: 'bulletListItem', props: { ...COLORS }, content: [t('Sol iç')], children: [] }],
          },
        ],
      },
      {
        id: 'col2',
        type: 'column',
        props: { width: 0.5 },
        children: [{ id: 'col2p', type: 'paragraph', props: { ...COLORS }, content: [t('Sağ sütun')], children: [] }],
      },
    ],
  },
  {
    id: 'co1',
    type: 'callout',
    props: { icon: '⚠️', backgroundColor: 'red' },
    content: [t('Dikkat: '), t('önemli', { bold: true })],
    children: [{ id: 'co1c', type: 'paragraph', props: { ...COLORS }, content: [t('Ayrıntı')], children: [] }],
  },
  { id: 'co2', type: 'callout', props: { icon: '💡', backgroundColor: 'gray' }, content: [t('Varsayılan not')], children: [] },
  { id: 'co3', type: 'callout', props: { icon: '💡', backgroundColor: 'default' }, content: [], children: [] },
  { id: 'eq', type: 'equation', props: { latex: '\\int_0^1 x^2\\,dx\n= \\frac{1}{3}' }, children: [] },
  { id: 'mm', type: 'mermaid', props: { source: 'graph TD\n  A["Başla"] --> B' }, children: [] },
  { id: 'toc', type: 'toc', props: {}, children: [] },
  { id: 'bc', type: 'breadcrumb', props: {}, children: [] },
  { id: 'pl', type: 'pageLink', props: { pageId: 'p-2', label: 'Bağlı <sayfa>' }, children: [] },
  { id: 'sp', type: 'subpage', props: { pageId: 'p-3', label: 'Alt sayfa' }, children: [] },
  { id: 'db', type: 'database', props: { databaseId: 'd-1', linkId: '' }, children: [] },
  { id: 'dbl', type: 'database', props: { databaseId: 'd-2', linkId: 'l-1' }, children: [] },
  // A button: its template (a heading, a to-do and a code block that holds a backtick fence) is JSON text in `blocks`.
  {
    id: 'btn',
    type: 'button',
    props: { name: 'Toplantı "notu"', icon: '📝', position: 'above', blocks: JSON.stringify(BUTTON_TEMPLATE) },
    children: [],
  },
];

/** Blocks that BlockNote 0.57's default schema plus multi-column knows: default and column blocks, text and link only.
 * Props our model adds to these types stay at their defaults, so BlockNote can carry them without knowing them. */
export const BLOCKNOTE_DEFAULT_BLOCKS: Block[] = [
  { id: 'g-h', type: 'heading', props: { ...COLORS, textColor: 'red', level: 2, isToggleable: true }, content: [t('Başlık')], children: [
    { id: 'g-hc', type: 'paragraph', props: { ...COLORS }, content: [t('İç')], children: [] },
  ] },
  {
    id: 'g-p',
    type: 'paragraph',
    props: { backgroundColor: 'yellow', textColor: 'default', textAlignment: 'justify' },
    content: [
      t('Kalın', { bold: true }),
      t(' eğik', { italic: true, underline: true }),
      t(' çizik', { strike: true, code: true }),
      t(' renk', { textColor: 'blue', backgroundColor: 'pink' }),
      t(' satır\nsonu '),
      { type: 'link', href: 'https://example.test/', content: [t('bağ', { bold: true }), t(' düz\n')] },
      t('bitti'),
    ],
    children: [],
  },
  { id: 'g-e', type: 'paragraph', props: { ...COLORS }, content: [], children: [] },
  { id: 'g-b', type: 'bulletListItem', props: { ...COLORS }, content: [t('Madde')], children: [
    { id: 'g-b2', type: 'bulletListItem', props: { ...COLORS }, content: [t('İç')], children: [
      { id: 'g-b3', type: 'numberedListItem', props: { ...COLORS }, content: [t('En iç')], children: [] },
    ] },
  ] },
  { id: 'g-n', type: 'numberedListItem', props: { ...COLORS, start: 4 }, content: [t('Dört')], children: [] },
  { id: 'g-n2', type: 'numberedListItem', props: { ...COLORS }, content: [t('Beş')], children: [] },
  { id: 'g-c', type: 'checkListItem', props: { ...COLORS, checked: true }, content: [t('Tamam')], children: [] },
  { id: 'g-t', type: 'toggleListItem', props: { ...COLORS }, content: [t('Aç')], children: [] },
  { id: 'g-q', type: 'quote', props: { backgroundColor: 'gray', textColor: 'default' }, content: [t('Alıntı')], children: [] },
  { id: 'g-code', type: 'codeBlock', props: { language: 'javascript', wrap: false, caption: '' }, content: [t('let a = 1;\nlet b = 2;')], children: [] },
  { id: 'g-code2', type: 'codeBlock', props: { language: 'text', wrap: false, caption: '' }, content: [], children: [] },
  { id: 'g-d', type: 'divider', props: {}, children: [] },
  {
    id: 'g-tbl',
    type: 'table',
    props: { textColor: 'green' },
    content: {
      type: 'tableContent',
      columnWidths: [100, null, 140],
      headerRows: 1,
      headerCols: 1,
      rows: [
        { cells: [cell([t('A')]), cell([t('B')], { colspan: 2, backgroundColor: 'red' })] },
        { cells: [cell([t('C')]), cell([t('D')], { rowspan: 2 }), cell([t('E')], { textAlignment: 'center', textColor: 'blue' })] },
        { cells: [cell([t('F')]), cell([t('G\nH')])] },
      ],
    },
    children: [],
  },
  {
    id: 'g-img',
    type: 'image',
    props: { backgroundColor: 'default', url: 'https://files.example.test/a.png', name: 'a.png', caption: 'Görsel', previewWidth: 240, textAlignment: 'center', showPreview: true, alt: '', link: '' },
    children: [],
  },
  {
    id: 'g-vid',
    type: 'video',
    props: { backgroundColor: 'default', url: 'https://files.example.test/v.mp4', name: 'v.mp4', caption: '', previewWidth: 500, textAlignment: 'left', showPreview: false },
    children: [],
  },
  {
    id: 'g-aud',
    type: 'audio',
    props: { backgroundColor: 'purple', url: 'https://files.example.test/s.mp3', name: 's.mp3', caption: 'Ses', textAlignment: 'left', showPreview: true },
    children: [],
  },
  {
    id: 'g-fil',
    type: 'file',
    props: { backgroundColor: 'default', url: 'https://files.example.test/f.zip', name: 'f.zip', caption: '', textAlignment: 'left', showPreview: true },
    children: [],
  },
  {
    id: 'g-cols',
    type: 'columnList',
    props: {},
    children: [
      { id: 'g-col1', type: 'column', props: { width: 1.25 }, children: [
        { id: 'g-col1p', type: 'paragraph', props: { ...COLORS }, content: [t('Sol')], children: [] },
      ] },
      { id: 'g-col2', type: 'column', props: { width: 0.75 }, children: [
        { id: 'g-col2p', type: 'paragraph', props: { ...COLORS }, content: [t('Sağ')], children: [] },
        { id: 'g-col2q', type: 'quote', props: { backgroundColor: 'default', textColor: 'default' }, content: [t('Sağ alıntı')], children: [] },
      ] },
    ],
  },
];

type Stripped = Omit<Block, 'id' | 'children'> & { children: Stripped[] };

export function stripIds(blocks: Block[]): Stripped[] {
  return blocks.map(({ id: _id, children, ...rest }) => ({
    ...rest,
    // A button's template is JSON text with ids of its own; compare it without them.
    ...(rest.type === 'button' && typeof rest.props.blocks === 'string' ? { props: { ...rest.props, blocks: JSON.stringify(stripIds(JSON.parse(rest.props.blocks) as Block[])) } } : {}),
    children: stripIds(children),
  }));
}

let n = 0;
/** A newId for markdownToBlocks: b1, b2, … */
export const seq = (): string => `b${++n}`;
