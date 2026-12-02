// The dense fixture for imported Markdown (Task 10, F31): ordinary meeting notes with no blank
// lines — headings, short lists, to-dos, a quote, code and paragraphs of two or three sentences
// with bold, links and inline code, in Turkish — so each kilobyte of Markdown makes many blocks. MARKDOWN_IMPORT_MAX_BYTES is the
// largest such file whose blocks still fit one page (split-markdown.test.ts measures it).

const UNIT = [
  '## Haftalık toplantı notları',
  'Bu hafta **öncelik** sürüm hazırlığında. Takvim iki gün kaydı; tasarım ekibi yeni ekranları perşembe akşamına kadar teslim edecek, ardından test ekibi bir günlük tur yapacak. Ayrıntılar [plan sayfasında](https://ornek.test/plan).',
  '- Gündem: bütçe, takvim ve işe alım planı',
  '- Karar: `v2` dalı cuma günü ana dala birleşir',
  '\t- Sorumlu: tasarım ekibi, onay ürün yöneticisinden',
  '1. Taslağı gözden geçir ve yorumları kapat',
  '2. Geri bildirimleri topla, öncelik sırasına koy',
  '- [ ] Müşteri sunumunu hazırla',
  '- [x] Toplantı odasını ayırt',
  '> Not: müşteri görüşmesi gelecek haftaya ertelendi; yeni tarih e-postayla bildirilecek.',
  '```ts',
  'const sonuç = hesapla(girdi, { yuvarla: true });',
  '```',
  'Geçen sprintten kalan iki iş var: arama sonuçlarının sıralaması ve dışa aktarmada dosya adları. İkisi de _küçük_ ama müşterinin gördüğü yerlerde; bu yüzden ~~sonraya~~ bu sprintin başına alındı.',
  '### Açık sorular',
  'Ölçümler gelecek hafta tamamlanacak mı, yoksa bir sonraki toplantıya mı kalacak? Ekip kapasitesi buna yetiyor mu?',
];

/** Whole units of the fixture, then whole lines, up to `bytes` of UTF-8. */
export function denseMarkdown(bytes: number): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let size = 0;
  for (let i = 0; ; i++) {
    const line = UNIT[i % UNIT.length]!;
    // A fence's lines go together, so a cut never leaves one open.
    const add = line.startsWith('```ts') ? [line, UNIT[(i + 1) % UNIT.length]!, UNIT[(i + 2) % UNIT.length]!] : [line];
    const len = add.reduce((n, l) => n + enc.encode(l).byteLength + 1, 0);
    if (size + len - 1 > bytes) break;
    out.push(...add);
    size += len;
    i += add.length - 1;
  }
  return out.join('\n');
}
