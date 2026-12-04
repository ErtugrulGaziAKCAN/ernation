// The verify report (Plan 8 Task 11): `report/report.md` (Turkish, for the owner) and
// `report/report.json`, in the private run folder. Ids, keys, kinds and counts only: never a value, a
// title or body text (a difference's values are written as their type and a short digest). The
// owner accepts what the API cannot give or ErNation has in phase 2 by name in `accepted.json`;
// `mapped` and `dropped` keys cannot be accepted (F32).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MigrateError } from '../config';
import { writePrivate } from '../extract/walk';
import { REPORT_KEYS, type ReportItem, type ReportKey } from '../report-keys';
import type { CompareResult, Diff, ParityRule } from './compare';

/**
 * Each entry names the items it accepts (P8-R99): a key, the ids of the objects, and optionally the
 * detail they carry (an unsupported block's type). Never "all": an item verify has not seen yet is
 * never accepted ahead.
 */
export type Accepted = { accepted: { what: string; objects: string[]; detail?: string; by: string; at: string }[] };

export const ACCEPTED_FILE = 'accepted.json';
/** The `dropped` key `accepted.json` may name, by the target's id, once Notion shows the target deleted or trashed (P8-R109). */
export const MENTION_UNMIGRATED = 'mention:unmigrated';
/** verify's exit when a difference, a parity-sensitive formula or an unaccepted item is left. */
export const EXIT_VERIFY_FAILED = 3;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `accepted.json` (written by the owner, never by the CLI): each entry names an `api_unavailable` or
 * `phase2` key; a `mapped` or `dropped` key, an unknown key or a malformed entry is refused. No file
 * accepts nothing.
 */
export function readAccepted(path: string): Accepted {
  if (!existsSync(path)) return { accepted: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE} okunamadı (JSON değil).`);
  }
  if (!isObj(raw) || !Array.isArray(raw.accepted)) throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: { accepted: [...] } bekleniyor.`);
  const out: Accepted = { accepted: [] };
  for (const [i, e] of raw.accepted.entries()) {
    if (!isObj(e) || typeof e.what !== 'string' || typeof e.by !== 'string' || typeof e.at !== 'string') {
      throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: ${i}. kayıtta what, by ve at gerekir.`);
    }
    const objects = Array.isArray(e.objects) && e.objects.length > 0 && e.objects.every((o) => typeof o === 'string') ? (e.objects as string[]) : null;
    if (objects === null) throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: ${i}. kaydın objects alanı boş olmayan bir kimlik listesi olmalı ("all" kabul edilmez).`);
    if (e.detail !== undefined && typeof e.detail !== 'string') throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: ${i}. kaydın detail alanı metin olmalı.`);
    const cls = Object.hasOwn(REPORT_KEYS, e.what) ? REPORT_KEYS[e.what as ReportKey] : undefined;
    if (cls === undefined) throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: bilinmeyen anahtar ${e.what}.`);
    // P8-R109: the one `dropped` key the owner may accept: a mention of a page Notion deleted. It names the TARGET ids
    // (not the page that holds the mention) and holds only while Notion still answers 404 or trash for each one.
    if (cls !== 'api_unavailable' && cls !== 'phase2' && e.what !== MENTION_UNMIGRATED) {
      throw new MigrateError('accepted_invalid', `${ACCEPTED_FILE}: ${e.what} (${cls}) kabul edilemez; yalnız api_unavailable, phase2 ve (hedef kimliğiyle) ${MENTION_UNMIGRATED} anahtarları kabul edilir.`);
    }
    out.accepted.push({ what: e.what, objects, ...(typeof e.detail === 'string' ? { detail: e.detail } : {}), by: e.by, at: e.at });
  }
  return out;
}

/** Whether `accepted` covers the item: an entry of its key naming its object (and its detail, when the entry gives one). */
export const covers = (accepted: Accepted, i: ReportItem) =>
  accepted.accepted.some((a) => a.what === i.what && a.objects.includes(i.object) && (a.detail === undefined || a.detail === i.detail));

/**
 * The differences left once the owner's acceptance is applied: only a Notion property ErNation's
 * schema lacks can be accepted, by `property:dropped` naming `<database id>:<property id>` (P8-R103).
 */
export function openDiffs(r: CompareResult, accepted: Accepted): Diff[] {
  return r.diffs.filter((d) => !acceptedProperty(d, accepted) && !acceptedMention(d, accepted, r.states));
}

const acceptedProperty = (d: Diff, accepted: Accepted) =>
  d.kind === 'missing' && d.database && d.property && covers(accepted, { kind: 'unsupported', what: 'property:dropped', object: `${d.database}:${d.property}` });

/**
 * P8-R109: a `mention:unmigrated` diff whose target is named in `accepted.json` AND that Notion shows
 * deleted (404) or trashed. A target Notion still answers for (`live`), or one never asked, stays a
 * difference however it is listed: acceptance is explicit per id and only for a confirmed loss.
 */
const acceptedMention = (d: Diff, accepted: Accepted, states: CompareResult['states']) => {
  if (d.report !== MENTION_UNMIGRATED || typeof d.notion !== 'string') return false;
  const state = states[d.notion];
  return (state === 'gone' || state === 'trashed') && covers(accepted, { kind: 'dropped', what: MENTION_UNMIGRATED, object: d.notion });
};

export type Verdict = { exitCode: number; problems: string[]; unaccepted: Map<string, number> };

/**
 * 0 only when no difference, no parity-sensitive formula, no value Notion cut and no unclassed
 * extract note is left and every `api_unavailable` / `phase2` item is accepted by id; `strict` also
 * fails on time-dependent formulas and formulas Notion gave no comparable value for.
 */
export function verdict(r: CompareResult, accepted: Accepted, strict = false): Verdict {
  const problems: string[] = [];
  const unaccepted = new Map<string, number>();
  for (const i of r.unsupported) if (!covers(accepted, i)) unaccepted.set(i.what, (unaccepted.get(i.what) ?? 0) + 1);
  const left = openDiffs(r, accepted);
  if (left.length > 0) problems.push(`fark: ${left.length}`);
  if (r.paritySensitive.length > 0) problems.push(`eşitlik kuralına duyarlı formül farkı: ${r.paritySensitive.length}`);
  for (const [what, n] of [...unaccepted].sort()) problems.push(`kabul edilmemiş desteklenmeyen öğe: ${what} ×${n}`);
  if (strict && r.timeDependent.length > 0) problems.push(`zamana bağlı formül farkı: ${r.timeDependent.length} (--strict)`);
  // A list Notion cut at 25 is read whole before it is compared (P8-R99): one left cut always fails.
  if (r.notionTruncated.length > 0) problems.push(`Notion'da kesilmiş değer: ${r.notionTruncated.length}`);
  if (!r.sweep.complete) problems.push(`yorum taraması bitmedi: dondurmadan sonra tamamlanmış bir \`delta --comments-sweep\` yok (${r.sweep.reason})`);
  for (const [key, n] of countBy(r.unknownNotes, (x) => x.key)) problems.push(`sınıfı olmayan okuma notu: ${key} ×${n}`);
  if (strict && r.uncompared > 0) problems.push(`karşılaştırılamayan formül/toplama: ${r.uncompared} (--strict)`);
  return { exitCode: problems.length > 0 ? EXIT_VERIFY_FAILED : 0, problems, unaccepted };
}

/** A value as the report may hold it: numbers of counts and lengths, otherwise its type and a short digest. */
function redact(kind: Diff['kind'], v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (kind === 'count' || kind === 'text_length' || kind === 'file' || kind === 'comment' || kind === 'unique_id' || kind === 'time') return v;
  if (kind === 'missing' || kind === 'extra' || kind === 'author') return typeof v === 'string' && v.length <= 64 ? v : typeof v;
  const type = Array.isArray(v) ? `list(${v.length})` : typeof v === 'object' ? ('d' in (v as object) ? 'date' : 'object') : typeof v;
  return `${type}#${createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 8)}`;
}

/** A difference with its values redacted (ids and kinds as they are). */
export const safeDiff = (d: Diff): Diff => ({ ...d, notion: redact(d.kind, d.notion), ernation: redact(d.kind, d.ernation) });

const where = (d: Diff) => [d.database && `veritabanı ${d.database}`, d.row && `satır ${d.row}`, d.page && `sayfa ${d.page}`, d.property && `özellik ${d.property}`].filter(Boolean).join(', ');
const countBy = <T>(list: readonly T[], key: (t: T) => string): [string, number][] => {
  const m = new Map<string, number>();
  for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
};

/** At most this many lines of one list in report.md (report.json has them all). */
const MAX_LINES = 200;
function lines<T>(list: readonly T[], fmt: (t: T) => string): string[] {
  const out = list.slice(0, MAX_LINES).map((x) => `- ${fmt(x)}`);
  if (list.length > MAX_LINES) out.push(`- … ve ${list.length - MAX_LINES} tane daha (report/report.json)`);
  return out;
}

const RULES: ParityRule[] = ['round', 'not/^', 'karşılaştırma'];

/** report/report.md and report/report.json; returns the verdict. */
export async function writeReport(dir: string, r: CompareResult, o: { accepted: Accepted; strict?: boolean; meta?: Record<string, string | number> }): Promise<Verdict> {
  const v = verdict(r, o.accepted, o.strict ?? false);
  const md: string[] = ['# Taşıma doğrulama raporu', ''];
  md.push('## Özet', '');
  md.push(`- Sonuç: ${v.exitCode === 0 ? 'geçti' : `geçmedi (${v.problems.join('; ')})`}`);
  for (const [k, val] of Object.entries(o.meta ?? {})) md.push(`- ${k}: ${val}`);
  md.push(`- Karşılaştırılan: ${r.compared.rows} satır, ${r.compared.values} değer, ${r.compared.computed} formül/toplama, ${r.compared.bodies} sayfa gövdesi, Notion biçiminde okunan ${r.compared.shapes} nesne; Notion'un karşılaştırılabilir değer vermediği formül/toplama: ${r.uncompared}`);
  md.push(`- Farklar: ${r.diffs.length}; zamana bağlı: ${r.timeDependent.length}; eşitlik kuralına duyarlı: ${r.paritySensitive.length}; Notion'da kesilmiş: ${r.notionTruncated.length}`);
  md.push('', '| Sayım | Notion | ErNation |', '|---|---:|---:|');
  for (const [k, c] of Object.entries(r.counts).filter(([k]) => !k.startsWith('rows:'))) md.push(`| ${k} | ${c.notion} | ${c.ernation} |`);
  const perDb = Object.entries(r.counts).filter(([k]) => k.startsWith('rows:'));
  if (perDb.length > 0) {
    md.push('', '| Veritabanı | Notion satırı | ErNation satırı |', '|---|---:|---:|');
    for (const [k, c] of perDb) md.push(`| ${k.slice(5)} | ${c.notion} | ${c.ernation} |`);
  }

  md.push('', '## Farklar (boş olmalı)', '');
  if (r.diffs.length === 0) md.push('Fark yok.');
  else {
    md.push('Türe göre:', ...countBy(r.diffs, (d) => (d.report ? `${d.kind} (${d.report})` : d.kind)).map(([k, n]) => `- ${k}: ${n}`), '');
    md.push(...lines(r.diffs, (d) => `${d.kind}${d.report ? ` (${d.report})` : ''}: ${where(d)}`));
  }

  md.push('', '## Zamana bağlı formüller', '');
  md.push(r.timeDependent.length === 0 ? 'Yok.' : `Okuma anında yeniden hesaplandıktan sonra da (10 dakika payla) uyuşmayan ${r.timeDependent.length} değer:`);
  md.push(...lines(r.timeDependent, (d) => where(d)));

  md.push('', '## Eşitlik kuralına duyarlı formüller', '');
  for (const rule of RULES) {
    const list = r.paritySensitive.filter((d) => d.rule === rule);
    md.push(`### ${rule}`, '', list.length === 0 ? 'Yok.' : `${list.length} fark:`, ...lines(list, (d) => where(d)), '');
  }

  md.push("## Notion'da kesilmiş değerler (yeniden çekilecek)", '');
  md.push(r.notionTruncated.length === 0 ? 'Yok.' : "Notion'un sayfa nesnesinde 25'te kesilen bir listeyi okuyan, özellik öğesi çekilmemiş değerler:");
  md.push(...lines(r.notionTruncated, (t) => `satır ${t.row}, özellik ${t.property}`));

  md.push('', '## Bilinen desteklenmeyenler', '');
  if (r.unsupported.length === 0) md.push('Yok.');
  else {
    md.push('| Anahtar | Sınıf | Öğe | Kabul edildi | Bekliyor |', '|---|---|---:|---:|---:|');
    for (const [what, n] of countBy(r.unsupported, (i) => i.what)) {
      const list = r.unsupported.filter((i) => i.what === what);
      const ok = list.filter((i) => covers(o.accepted, i)).length;
      md.push(`| ${what} | ${REPORT_KEYS[what as ReportKey]} | ${n} | ${ok} | ${n - ok} |`);
    }
  }

  md.push('', '## Eşlenenler (bilgi)', '');
  md.push(...(r.mapped.length === 0 ? ['Yok.'] : countBy(r.mapped, (i) => i.what).map(([k, n]) => `- ${k}: ${n}`)));

  md.push('', '## Düşürülen bağlantılar', '');
  const lost = r.dropped;
  md.push(`- Düşürülen öğe: ${lost.length} (Notion'da çöpte: ${lost.filter((d) => d.excused === 'trashed').length}, fark sayılan: ${lost.filter((d) => d.excused === null).length})`);
  for (const [k, n] of countBy(lost, (i) => i.what)) md.push(`  - ${k}: ${n}`);
  md.push(`- Hesaplamanın bildirdiği ilişki sorunları (settle): ${r.listed.settle.length}`);
  for (const [k, n] of countBy(r.listed.settle, (s) => s.code)) md.push(`  - ${k}: ${n}`);
  md.push(`- Kapatmada düşürülen ilişki: ${r.listed.closeDropped}`);
  md.push(`- Atlanan favori: ${r.listed.skippedFavorites.length}`);
  md.push(`- Yüklenmemiş kayıt (report/load-pending.json): ${r.listed.pending.length}`);
  for (const [k, n] of countBy(r.listed.pending, (p) => p.code)) md.push(`  - ${k}: ${n}`);

  md.push('', '## Bağlantıyla paylaşılacak sayfalar', '');
  if (r.toShare.length === 0) md.push('Yok.');
  else {
    md.push(
      `Okumanın dışında kalan ve Notion'un çöpünde görünmeyen ${r.toShare.length} hedef. Notion silinmiş bir sayfayla bağlantıyla paylaşılmamış bir sayfayı aynı yanıtla (404) verir: her biri "ErNation taşıma" bağlantısıyla paylaşılıp okuma yeniden yapılmalı.`,
    );
    md.push(...lines(r.toShare, (id) => id));
  }
  if (r.unknownNotes.length > 0) {
    md.push('', '## Sınıfı olmayan okuma notları', '');
    md.push(...countBy(r.unknownNotes, (n) => n.key).map(([k, n]) => `- ${k}: ${n}`));
  }

  md.push('', '## Kişiler', '');
  md.push(`- Hesaba eşlenen: ${r.people.mapped}`, `- Yer tutucu: ${r.people.placeholders}`);

  md.push('', '## Dosyalar', '');
  const f = r.counts.files ?? { notion: 0, ernation: 0 };
  const b = r.counts.bytes ?? { notion: 0, ernation: 0 };
  md.push(`- Dosya: Notion ${f.notion}, ErNation ${f.ernation}`, `- Bayt: Notion ${b.notion}, ErNation ${b.ernation}`);
  md.push(`- Dosya farkı olan sayfa: ${r.diffs.filter((d) => d.kind === 'file').length}`, '');

  await writePrivate(join(dir, 'report', 'report.md'), `${md.join('\n')}\n`);
  const json = {
    verdict: { exit_code: v.exitCode, problems: v.problems },
    meta: o.meta ?? {},
    counts: r.counts,
    compared: r.compared,
    uncompared: r.uncompared,
    diffs: r.diffs.map(safeDiff),
    time_dependent: r.timeDependent.map(safeDiff),
    parity_sensitive: r.paritySensitive.map(safeDiff),
    notion_truncated: r.notionTruncated,
    unsupported: r.unsupported.map((i) => ({ what: i.what, object: i.object, ...(i.detail && /^[a-z_]+$/.test(i.detail) ? { detail: i.detail } : {}), accepted: covers(o.accepted, i) })),
    to_share: r.toShare,
    unknown_notes: r.unknownNotes,
    dropped: r.dropped.map((i) => ({ what: i.what, object: i.object, excused: i.excused })),
    mapped: countBy(r.mapped, (i) => i.what),
    listed: { settle: r.listed.settle, close_dropped: r.listed.closeDropped, skipped_favorites: r.listed.skippedFavorites, pending: r.listed.pending },
    people: r.people,
  };
  await writePrivate(join(dir, 'report', 'report.json'), `${JSON.stringify(json, null, 2)}\n`);
  return v;
}
