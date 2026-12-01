import type { Page } from '@playwright/test';
import { apiIn } from './helpers';

// The data Plan 5's database specs build on (F21): "Görevler (görünümler)", 250 rows of known
// values related to "Projeler (görünümler)". Every value follows `rowValues(i)`, so a spec asserts
// against the fixture (`counts`, `meetingRows`), never against constants of its own.

/** Someone signed in: the page whose session creates the data. */
export type Who = Page;

export const VIEWS_DB_TITLE = 'Görevler (görünümler)';
export const VIEWS_PROJECTS_TITLE = 'Projeler (görünümler)';
export const VIEWS_ROWS = 250;
/** The word the in-view search looks for: in the Metin of every 25th row. */
export const MEETING_WORD = 'toplantı';

/** Durum: the three default status options and "Engelli" (non-UUID ids: a UUID-shaped option id would read "hidden" to some readers). */
const DURUM = [
  { id: 'bsl', name: 'Başlanmadı', color: 'default' },
  { id: 'sry', name: 'Sürüyor', color: 'blue' },
  { id: 'tmm', name: 'Tamamlandı', color: 'green' },
  { id: 'eng', name: 'Engelli', color: 'red' },
] as const;
const ETIKETLER = [
  { id: 'acil', name: 'Acil', color: 'red' },
  { id: 'arka', name: 'Arka uç', color: 'orange' },
  { id: 'tsrm', name: 'Tasarım', color: 'purple' },
  { id: 'blg', name: 'Belge', color: 'default' },
] as const;

/** Local `YYYY-MM-DD`. */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/**
 * The first fixture day: the Monday two weeks before this week's, so the 28 days of `tarih` always
 * hold this week (Monday weeks, the users' default) whatever day the specs run (review M1).
 */
const DAY0 = (() => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) - 14);
})();

/** Row i's (0-based) title, status, tags and whether its text mentions a meeting. */
export function rowValues(i: number) {
  const etiketler = [...(i % 3 === 0 ? ['acil'] : i % 3 === 1 ? ['arka', 'tsrm'] : []), ...(i % 5 === 0 ? ['blg'] : [])];
  return {
    title: `Görev ${i + 1}`,
    durum: DURUM[i % 4]!.id,
    etiketler,
    sayi: i,
    tarih: ymd(new Date(DAY0.getFullYear(), DAY0.getMonth(), DAY0.getDate() + (i % 28))),
    metin: i % 25 === 0 ? `Haftalık ${MEETING_WORD} notları` : `Satır ${i + 1} açıklaması`,
    meeting: i % 25 === 0,
    owner: i % 2 === 0,
    project: i % 3,
  };
}
export const meetingRows = Array.from({ length: VIEWS_ROWS }, (_, i) => rowValues(i)).filter((r) => r.meeting).length;

type Prop = { id: string; name: string };
type Db = { page: { id: string }; database: { schema: { properties: Prop[] } } };

/** Builds the views database under `teamspace` as `owner`: 250 rows in 13 calls. */
export async function seedViewsDb(owner: Who, teamspace: string): Promise<{ id: string; projects: string; counts: { durum: Record<string, number>; etiketler: Record<string, number> } }> {
  const parent = { kind: 'teamspace', id: teamspace };
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const projects = await apiIn<Db>(owner, 'POST', '/api/databases', { parent, title: VIEWS_PROJECTS_TITLE, properties: [] });
  const projectIds = (
    await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${projects.page.id}/rows`, {
      rows: ['Web sitesi', 'Mobil uygulama', 'Pazarlama'].map((title) => ({ title })),
    })
  ).rows.map((r) => r.id);

  const db = await apiIn<Db>(owner, 'POST', '/api/databases', {
    parent,
    title: VIEWS_DB_TITLE,
    properties: [
      {
        name: 'Durum',
        type: 'status',
        config: {
          options: DURUM,
          groups: [
            { id: 'to_do', option_ids: ['bsl'] },
            { id: 'in_progress', option_ids: ['sry', 'eng'] },
            { id: 'complete', option_ids: ['tmm'] },
          ],
          default: 'bsl',
        },
      },
      { name: 'Etiketler', type: 'multi_select', config: { options: ETIKETLER } },
      { name: 'Sayı', type: 'number' },
      { name: 'Tarih', type: 'date' },
      { name: 'Metin', type: 'rich_text' },
      { name: 'Sorumlu', type: 'people' },
    ],
  });
  const id = db.page.id;
  await apiIn(owner, 'PATCH', `/api/databases/${id}/schema`, {
    ops: [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projects.page.id } } }],
  });
  const props = (await apiIn<{ database: { schema: { properties: Prop[] } } }>(owner, 'GET', `/api/databases/${id}`)).database.schema.properties;
  const pid = (name: string) => props.find((p) => p.name === name)!.id;
  const text = (s: string) => [{ type: 'text', text: s, styles: {} }];
  const counts = { durum: {} as Record<string, number>, etiketler: {} as Record<string, number> };
  const rows = Array.from({ length: VIEWS_ROWS }, (_, i) => {
    const r = rowValues(i);
    const durum = DURUM.find((o) => o.id === r.durum)!.name;
    counts.durum[durum] = (counts.durum[durum] ?? 0) + 1;
    for (const t of r.etiketler) {
      const name = ETIKETLER.find((o) => o.id === t)!.name;
      counts.etiketler[name] = (counts.etiketler[name] ?? 0) + 1;
    }
    return {
      title: r.title,
      values: {
        [pid('Durum')]: r.durum,
        [pid('Etiketler')]: r.etiketler,
        [pid('Sayı')]: r.sayi,
        [pid('Tarih')]: { start: r.tarih, end: null, tz: null },
        [pid('Metin')]: text(r.metin),
        [pid('Sorumlu')]: r.owner ? [me] : [],
        [pid('Proje')]: [projectIds[r.project]!],
      },
    };
  });
  // 20 rows a call (the rows endpoint's cap): 13 calls.
  for (let i = 0; i < rows.length; i += 20) await apiIn(owner, 'POST', `/api/databases/${id}/rows`, { rows: rows.slice(i, i + 20) });
  return { id, projects: projects.page.id, counts };
}
