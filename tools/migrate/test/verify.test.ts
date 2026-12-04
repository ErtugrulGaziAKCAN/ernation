import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ReportItem } from '../src/report-keys';
import { runDir } from '../src/run-dir';
import { mapOptionId } from '../src/transform/options';
import { compare, type CompareResult, type Diff, type Probe } from '../src/verify/compare';
import { sweepStatus } from '../src/load/delta';
import { openDiffs, readAccepted, verdict, writeReport } from '../src/verify/report';
import { id, IDS, PROP, RELATED, text } from './fixtures/workspace';

// Plan 8 Task 11: the verify report. The invented workspace (fixtures/workspace.ts) is extracted by
// Task 7's walk over the in-memory Notion; "ErNation" is a mirror built from the records the load
// would send (what an ErNation that applied them faithfully holds), served as the import key's
// read-backs (manifest, values). Each test changes the mirror or the workspace in one way.
// Nothing here reaches a network, the Keychain, Notion or a real ErNation.

import { AT_READ, ERN, extended, extracted, KEY, kinds, mirror, OPT, ORIGIN, PROPS, READ, rowOf, run, runAll, RUNS, serve, setDir, sweepDone } from './verify-fixture';

let base: string;
let dir: string;
beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'verify-'));
  dir = runDir('r', base);
  setDir(dir);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('verify', () => {
  it('identical extract and read-back → no diffs', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.paritySensitive).toEqual([]);
    expect(r.timeDependent).toEqual([]);
    expect(r.notionTruncated).toEqual([]);
    expect(r.counts.rows).toEqual({ notion: 3, ernation: 3 });
    expect(r.counts[`rows:${IDS.database}`]).toEqual({ notion: 3, ernation: 3 });
    expect(r.compared.rows).toBe(3);
    // Every page, database and row was read back in Notion's shape (P8-R103).
    expect(r.compared.shapes).toBe(r.counts.pages!.notion + r.counts.databases!.notion + r.counts.rows!.notion);
    expect(r.compared.computed).toBeGreaterThanOrEqual(9);
    expect(r.counts.files).toEqual({ notion: 1, ernation: 1 });
    expect(r.counts.comments).toEqual({ notion: 1, ernation: 1 });
    expect(r.people).toEqual({ mapped: 1, placeholders: 1 });
    // The relation to a data source outside the extract and its targets are dropped, and in Notion's trash.
    expect(r.dropped.length).toBeGreaterThan(0);
    expect(r.dropped.every((d) => d.excused === 'trashed')).toBe(true);
    expect(r.toShare).toEqual([]);
  });

  // P8-R103: every property of Notion's data source is in ErNation's schema, or a difference until
  // accepted by its own id.
  it('a Notion property ErNation\'s schema lacks is a missing diff, accepted only by its own database and property id', async () => {
    await extracted(extended().ws);
    const r = await runAll(mirror());
    expect(r.diffs).toEqual([{ database: IDS.database, property: PROP.related, kind: 'missing', notion: 'relation', ernation: null }]);
    expect(verdict(r, { accepted: [] }).problems).toContain('fark: 1');
    expect(verdict(r, { accepted: [{ what: 'property:dropped', objects: [`${IDS.database}:${PROP.related}`], by: 't', at: 't' }] }).problems).not.toContain('fark: 1');
    expect(verdict(r, { accepted: [{ what: 'property:dropped', objects: [`${IDS.database}:başka`], by: 't', at: 't' }] }).problems).toContain('fark: 1');
  });

  // P8-R103 round 3 (B): a renamed property or a relabelled option is a difference.
  it('a renamed property, a relabelled option and a dropped option are schema diffs', async () => {
    await extracted(extended().ws);
    const m = mirror();
    expect((await run(m)).diffs).toEqual([]);
    type Def = { id: string; name: string; config?: { options?: { id: string; name: string }[] } };
    const props = (m.notion.get(IDS.database)!.schema as { properties: Def[] }).properties;
    const tags = props.find((p) => p.id === PROPS.tags)!;
    const state = props.find((p) => p.id === PROPS.state)!;
    tags.name = 'Başka ad';
    tags.config!.options![0]!.name = 'Yeni etiket';
    state.config!.options = [];
    const r = await run(m);
    const schema = r.diffs.filter((d) => d.kind === 'schema');
    expect(schema.map((d) => [d.property, d.notion])).toEqual(
      expect.arrayContaining([
        [PROPS.tags, 'name:Etiketler'],
        [PROPS.tags, expect.stringMatching(/^option:.*:Bir$/)],
        [PROPS.state, `option:${OPT.open}`],
      ]),
    );
    expect(schema.length).toBe(3);
    expect(verdict(r, { accepted: [] }).exitCode).not.toBe(0);
  });

  // P8-R103 round 3 (C): a root page is in its own space.
  it('a root in the wrong teamspace or another person\'s private space is a parent diff', async () => {
    await extracted(extended().ws);
    const m = mirror();
    expect((await run(m)).diffs).toEqual([]);
    expect(m.notion.get(IDS.root)!.parent).toEqual({ kind: 'teamspace', id: IDS.teamspace });
    expect(m.notion.get(IDS.private)!.parent).toEqual({ kind: 'private', id: ERN.ayse });
    m.notion.get(IDS.root)!.parent = { kind: 'teamspace', id: id(0x9999) };
    m.notion.get(IDS.private)!.parent = { kind: 'private', id: ERN.bora };
    const r = await run(m);
    expect(r.diffs.map((d) => [d.kind, d.page]).sort()).toEqual([['parent', IDS.private], ['parent', IDS.root]].sort());
    // A teamspace for a private root, and a private space for a teamspace root, are wrong too.
    m.notion.get(IDS.root)!.parent = { kind: 'private', id: ERN.ayse };
    m.notion.get(IDS.private)!.parent = { kind: 'teamspace', id: IDS.teamspace };
    expect((await run(m)).diffs.map((d) => d.kind)).toEqual(['parent', 'parent']);
  });

  it('a missing row, a changed number, a formula off by 1, a 3-character body loss, a changed unique number and a wrong author each produce one diff of the right kind', async () => {
    await extracted(extended().ws);
    const m = mirror();
    m.rows.set(IDS.database, m.rows.get(IDS.database)!.filter((x) => x.id !== IDS.row3));
    m.items.delete(IDS.row3);
    rowOf(m, IDS.row1).values[PROP.points] = 3;
    rowOf(m, IDS.row2).computed[PROP.double] = { t: 'number', v: 5 };
    m.items.get(IDS.root)!.content_chars! -= 3;
    rowOf(m, IDS.row2).unique_num = 9;
    rowOf(m, IDS.row1).created_by = ERN.bora;
    const r = await run(m);
    expect(kinds(r)).toEqual(['author', 'computed', 'count', 'missing', 'text_length', 'unique_id', 'value']);
    expect(r.diffs.find((d) => d.kind === 'value')).toMatchObject({ row: IDS.row1, property: PROP.points, notion: 2, ernation: 3 });
    expect(r.diffs.find((d) => d.kind === 'computed')).toMatchObject({ row: IDS.row2, property: PROP.double, notion: 4, ernation: 5 });
    expect(r.diffs.find((d) => d.kind === 'text_length')).toMatchObject({ page: IDS.root });
    expect(r.diffs.find((d) => d.kind === 'missing')).toMatchObject({ row: IDS.row3 });
    expect(r.diffs.find((d) => d.kind === 'author')).toMatchObject({ row: IDS.row1, property: 'created_by' });
  });

  it('a now()-based formula that differs at read time but agrees at the reference time is not a diff', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.now] = { t: 'date', v: { start: '2026-12-04T08:00', end: null, tz: 'Europe/Istanbul' } };
    // Recomputed at the row's read time, 4 minutes off: within the 10-minute tolerance.
    m.at.set(IDS.row1, { [PROPS.now]: { t: 'date', v: { start: '2026-11-26T12:04', end: null, tz: 'Europe/Istanbul' } } });
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.timeDependent).toEqual([]);
    expect(m.atAsked).toEqual([Date.parse(READ)]);
  });

  it('a now() formula that disagrees even at the reference time is listed under timeDependent', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.now] = { t: 'date', v: { start: '2026-12-04T08:00', end: null, tz: 'Europe/Istanbul' } };
    m.at.set(IDS.row1, { [PROPS.now]: { t: 'date', v: { start: '2026-11-26T13:00', end: null, tz: 'Europe/Istanbul' } } });
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.timeDependent).toMatchObject([{ row: IDS.row1, property: PROPS.now, kind: 'computed' }]);
  });

  // Task 11b: the API gives formulas as plain `prop("<name>")` text; what they read is found by name.
  it('a plain-name formula reading a now() formula is time-dependent, and one reading a relation is cut with it', async () => {
    const { ws } = extended();
    const ds = ws.dataSources.get(IDS.dataSource)!;
    Object.assign(ds.properties, {
      Yarın: { id: 'Yr', name: 'Yarın', type: 'formula', formula: { expression: 'dateAdd(prop("Şimdi"), 1, "days")' } },
      Kaç: { id: 'Kc', name: 'Kaç', type: 'formula', formula: { expression: 'prop("Bağlı").length()' } },
    });
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) {
      Object.assign(ws.pages.get(rid)!.properties, {
        Yarın: { id: 'Yr', type: 'formula', formula: { type: 'date', date: AT_READ } },
        Kaç: { id: 'Kc', type: 'formula', formula: { type: 'number', number: 0 } },
      });
    }
    const more = Array.from({ length: 25 }, (_, i) => id(0x800 + i));
    Object.assign(ws.pages.get(IDS.row2)!.properties, { Bağlı: { id: PROPS.link, type: 'relation', relation: more.map((x) => ({ id: x })), has_more: true } });
    await extracted(ws);
    const items = join(dir, 'extract', 'property_items', `${IDS.row2}.json`);
    if (existsSync(items)) {
      const kept = JSON.parse(readFileSync(items, 'utf8')) as Record<string, unknown>;
      for (const k of Object.keys(kept)) if (k === PROPS.link) delete kept[k];
      writeFileSync(items, JSON.stringify(kept));
    }
    const m = mirror();
    rowOf(m, IDS.row1).computed.Yr = { t: 'date', v: { start: '2026-12-05T08:00', end: null, tz: 'Europe/Istanbul' } };
    m.at.set(IDS.row1, { Yr: { t: 'date', v: { start: '2026-11-28T13:00', end: null, tz: 'Europe/Istanbul' } } });
    rowOf(m, IDS.row2).computed.Kc = { t: 'number', v: 30 };
    const r = await run(m);
    expect(r.diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    expect(r.timeDependent).toMatchObject([{ row: IDS.row1, property: 'Yr' }]);
    expect(r.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row2, property: 'Kc' }]));
  });

  it('a formula returning pages, which Notion\'s API gives as their titles joined by a space, compares equal to ErNation\'s page list', async () => {
    const { ws } = extended();
    Object.assign(ws.dataSources.get(IDS.dataSource)!.properties, { Liste: { id: 'Ls', name: 'Liste', type: 'formula', formula: { expression: 'prop("Bağlı")' } } });
    const titleOf = (rid: string) => ((ws.pages.get(rid)!.properties.Ad as unknown as { title: { plain_text: string }[] }).title.map((t) => t.plain_text).join(''));
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) Object.assign(ws.pages.get(rid)!.properties, { Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: null } } });
    Object.assign(ws.pages.get(IDS.row1)!.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: IDS.row3 }, { id: IDS.row2 }], has_more: false },
      Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: `${titleOf(IDS.row3)} ${titleOf(IDS.row2)}` } },
    });
    await extracted(ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }, { t: 'page', v: IDS.row2 }] };
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }] };
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toMatchObject([{ row: IDS.row1, property: 'Ls' }]);
  });

  // Review 10: the space join is for pages only, and titles holding a space cannot be split back.
  it('a page list whose titles hold a space is not compared (uncompared), and a comma-joined page list is not equal', async () => {
    const { ws } = extended();
    Object.assign(ws.dataSources.get(IDS.dataSource)!.properties, { Liste: { id: 'Ls', name: 'Liste', type: 'formula', formula: { expression: 'prop("Bağlı")' } } });
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) Object.assign(ws.pages.get(rid)!.properties, { Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: null } } });
    (ws.pages.get(IDS.row2)!.properties.Ad as unknown as { title: unknown }).title = text('İki kelime');
    (ws.pages.get(IDS.row3)!.properties.Ad as unknown as { title: unknown }).title = text('Üç');
    Object.assign(ws.pages.get(IDS.row1)!.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: IDS.row3 }, { id: IDS.row2 }], has_more: false },
      Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: 'Üç İki kelime' } },
    });
    await extracted(ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }, { t: 'page', v: IDS.row2 }] };
    const r = await run(m);
    expect(r.diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    expect(r.uncompared).toBe(1);
    // Commas are a people list's join, never a page list's.
    (ws.pages.get(IDS.row2)!.properties.Ad as unknown as { title: unknown }).title = text('İki');
    (ws.pages.get(IDS.row1)!.properties.Liste as unknown as { formula: { string: string } }).formula.string = 'Üç, İki';
    await extracted(ws);
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toMatchObject([{ row: IDS.row1, property: 'Ls' }]);
  });

  it('a round() formula that differs is listed under the round rule', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row2).computed[PROPS.round] = { t: 'number', v: 0 };
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.paritySensitive).toMatchObject([{ row: IDS.row2, property: PROPS.round, rule: 'round' }]);
    expect(verdict(r, { accepted: [] }).exitCode).toBe(3);
  });

  it('a formula that is a cell error in ErNation is a diff, never a parity question', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row2).computed[PROPS.round] = { t: 'error', code: 'syntax' };
    const r = await run(m);
    expect(r.paritySensitive).toEqual([]);
    expect(r.diffs).toMatchObject([{ kind: 'computed', row: IDS.row2, property: PROPS.round }]);
  });

  // P8-R99 (review 2): a list Notion cut at 25 is read whole through its property item before it is
  // compared; one without its item is cut, whether or not the two sides agree, and verify fails on it.
  it('a value read over a 30-item relation without a property item is notion_truncated even when both sides agree, and verify fails', async () => {
    const { ws } = extended();
    // 30 more rows: row 1 relates to all of them; Notion's page object lists 25 and counts 25.
    const more = Array.from({ length: 30 }, (_, i) => id(0x700 + i));
    for (const rid of more) ws.pages.set(rid, { ...structuredClone(ws.pages.get(IDS.row3)!), id: rid });
    const row1 = ws.pages.get(IDS.row1)!;
    Object.assign(row1.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: more.slice(0, 25).map((x) => ({ id: x })), has_more: true },
      'Bağlı sayısı': { id: PROPS.linkCount, type: 'formula', formula: { type: 'number', number: 25 } },
    });
    ws.propertyItems.set(`${IDS.row1}/${PROPS.link}`, more.map((x) => ({ object: 'property_item' as const, id: PROPS.link, type: 'relation', relation: { id: x } })));
    await extracted(ws);
    // The read kept no property item for the row (an older extract, or a failed fetch).
    const items = join(dir, 'extract', 'property_items', `${IDS.row1}.json`);
    if (existsSync(items)) {
      const kept = JSON.parse(readFileSync(items, 'utf8')) as Record<string, unknown>;
      for (const k of Object.keys(kept)) if (k === PROPS.link || k === PROPS.linkCount) delete kept[k];
      writeFileSync(items, JSON.stringify(kept));
    }
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.linkCount] = { t: 'number', v: 30 };
    rowOf(m, IDS.row1).values[PROPS.link] = more;
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row1, property: PROPS.linkCount }, { row: IDS.row1, property: PROPS.link }]));
    const all = { accepted: r.unsupported.map((i) => ({ what: i.what, objects: [i.object], by: 'test', at: READ })) };
    sweepDone();
    expect(verdict({ ...r, sweep: sweepStatus(dir) }, all)).toMatchObject({ exitCode: 3, problems: [`Notion'da kesilmiş değer: ${r.notionTruncated.length}`] });
    // Both sides holding the same 25: still cut.
    rowOf(m, IDS.row1).computed[PROPS.linkCount] = { t: 'number', v: 25 };
    rowOf(m, IDS.row1).values[PROPS.link] = more.slice(0, 25);
    const agree = await run(m);
    expect(agree.diffs).toEqual([]);
    expect(agree.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row1, property: PROPS.linkCount }, { row: IDS.row1, property: PROPS.link }]));
  });

  it('an extract note with a key that has no class fails verify; the extract\'s own warnings are dropped-class items', async () => {
    await extracted(extended().ws);
    const notes = join(dir, 'report', 'extract-notes.json');
    const before = existsSync(notes) ? (JSON.parse(readFileSync(notes, 'utf8')) as object[]) : [];
    writeFileSync(notes, JSON.stringify([...before, { key: 'row:bad_id', id: IDS.database }, { key: 'something:new', id: IDS.database }]));
    const r = await run(mirror());
    expect(r.unknownNotes).toEqual([{ key: 'something:new', id: IDS.database }]);
    expect(r.diffs).toMatchObject([{ kind: 'missing', page: IDS.database, report: 'row:bad_id' }]);
    expect(verdict(r, { accepted: [] }).problems).toContain('sınıfı olmayan okuma notu: something:new ×1');
  });

  // Review 13: a database's view count against Notion's (the extract's views of its data source).
  it('a database that lost a view in ErNation is a views count diff', async () => {
    await extracted(extended().ws);
    const m = mirror();
    expect((await run(m)).counts.views).toEqual({ notion: 1, ernation: 1 });
    m.items.get(IDS.database)!.views = 2;
    const r = await run(m);
    expect(r.diffs).toMatchObject([{ kind: 'count', database: IDS.database, property: 'views', notion: 1, ernation: 2 }]);
  });

  // Rehearsal 2026-12-04: a skipped view of a LINKED view block is reported on the database it shows; it is not one of
  // the database's own views, so it must not lower the database's expected count (ErNation looked +1 in 3 databases).
  it('a skipped linked view reported on the database does not lower its own views count', async () => {
    await extracted(extended().ws);
    const own = [
      { object: 'view', id: '33000000-0000-4000-8000-000000000331', name: 'Tablo', type: 'table', data_source_id: IDS.dataSource },
      { object: 'view', id: '33000000-0000-4000-8000-000000000332', name: 'Pano', type: 'table', data_source_id: IDS.dataSource },
    ];
    mkdirSync(join(dir, 'extract', 'views'), { recursive: true });
    writeFileSync(join(dir, 'extract', 'views', `${IDS.database}.json`), JSON.stringify({ source: 'rest', views: own }));
    writeFileSync(
      join(dir, 'report', 'load-items.jsonl'),
      `${JSON.stringify({ kind: 'manual', object: IDS.database, what: 'view:unreadable', detail: '33000000-0000-4000-8000-0000000009ff:skipped:table' })}\n`,
    );
    const m = mirror();
    m.items.get(IDS.database)!.views = 2;
    const r = await run(m);
    expect(r.diffs.filter((d) => (d as { property?: string }).property === 'views')).toEqual([]);
    expect(r.counts.views).toEqual({ notion: 2, ernation: 2 });
  });

  // Re-review 1: a formula Notion gave no value for at all is uncompared (and --strict fails on it).
  it('a formula with no value in the page object and no property item counts as uncompared', async () => {
    const { ws } = extended();
    delete (ws.pages.get(IDS.row1)!.properties as Record<string, unknown>)['Yuvarlak'];
    await extracted(ws);
    const before = (await run(mirror())).uncompared;
    expect(before).toBe(1);
  });

  // P8-R103: a load-items line with a key this build has no class for fails verify.
  it('a load-items line with an unknown key is an unclassed note', async () => {
    await extracted(extended().ws);
    writeFileSync(join(dir, 'report', 'load-items.jsonl'), `${JSON.stringify({ kind: 'dropped', object: IDS.row1, what: 'something:else' })}\n`);
    const r = await run(mirror());
    expect(r.unknownNotes).toEqual([{ key: 'something:else', id: IDS.row1 }]);
  });

  it('multi-select order differences are not diffs', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const row = rowOf(m, IDS.row1);
    expect(row.values[PROPS.tags]).toEqual([mapOptionId(OPT.a), mapOptionId(OPT.b)]);
    row.values[PROPS.tags] = [mapOptionId(OPT.b), mapOptionId(OPT.a)];
    expect((await run(m)).diffs).toEqual([]);
  });

  it('option ids compare through the option map and cleaned names compare equal', async () => {
    await extracted(extended().ws);
    const m = mirror();
    // ErNation holds the mapped id (`n` + hex) under the property whose name was cleaned ("Etiketler").
    expect(rowOf(m, IDS.row1).values[PROPS.state]).toBe(mapOptionId(OPT.open));
    const clean = await run(m);
    expect(clean.diffs).toEqual([]);
    expect(clean.mapped.map((i) => i.what)).toEqual(expect.arrayContaining(['option:id_mapped', 'name:normalized']));
    // Notion's own (unmapped) id in ErNation would be a difference.
    rowOf(m, IDS.row1).values[PROPS.state] = OPT.open;
    expect((await run(m)).diffs).toMatchObject([{ kind: 'value', row: IDS.row1, property: PROPS.state }]);
  });

  it('a mapped report is never a diff', async () => {
    await extracted(extended().ws);
    const r = await run(mirror());
    expect(r.mapped.length).toBeGreaterThan(0);
    expect(r.diffs).toEqual([]);
  });

  // P8-R99 (review 1): Notion answers 404 for a deleted object and for one the connection cannot see
  // alike, so a 404 never excuses; the targets are listed to share with the connection.
  it('a dropped target Notion answers 404 for is a diff and is listed to share; only Notion\'s trash excuses', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const r = await run(m, async () => 'gone');
    expect(r.dropped.length).toBeGreaterThan(0);
    expect(r.dropped.every((d) => d.excused === null)).toBe(true);
    expect(r.diffs.filter((d) => d.report !== undefined).length).toBe(r.dropped.length);
    expect(r.toShare).toEqual(expect.arrayContaining([IDS.otherDataSource]));
    expect(r.toShare).toEqual([...new Set(r.toShare)].sort());
    await writeReport(dir, r, { accepted: { accepted: [] } });
    const md = readFileSync(join(dir, 'report', 'report.md'), 'utf8');
    expect(md).toContain('## Bağlantıyla paylaşılacak sayfalar');
    expect(md).toContain(IDS.otherDataSource);
  });

  it('a dropped relation to a page the integration reads but the extract missed is a diff; one to a page in Notion\'s trash is not', async () => {
    const { ws } = extended();
    const outside = { live: id(0x7a0), trashed: id(0x7a1) };
    Object.assign(ws.pages.get(IDS.row2)!.properties, { Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: outside.live }, { id: outside.trashed }], has_more: false } });
    await extracted(ws);
    const m = mirror();
    const probe: Probe = async (t) => (t === outside.live ? 'live' : t === outside.trashed ? 'trashed' : 'trashed');
    const r = await run(m, probe);
    expect(r.diffs).toMatchObject([{ kind: 'value', page: IDS.row2, report: 'relation:target_missing', notion: outside.live }]);
    expect(r.toShare).toEqual([outside.live]);
    expect(r.dropped.find((d) => d.detail?.endsWith(outside.trashed))?.excused).toBe('trashed');
    // Without Notion's answer a lost target stays a difference.
    const unasked = await compare(dir, ORIGIN, KEY, { referenceTime: Date.parse(READ), fetch: serve(m) });
    expect(unasked.diffs.filter((d) => d.report === 'relation:target_missing').length).toBeGreaterThanOrEqual(2);
  });

  it('the report never contains a value or body text', async () => {
    const { ws, markers } = extended();
    await extracted(ws);
    const m = mirror();
    // Differences whose values are the marker texts.
    rowOf(m, IDS.row1).values[PROPS.note] = [{ type: 'text', text: markers[0]!.split('').reverse().join(''), styles: {} }];
    rowOf(m, IDS.row2).title = `${markers[2]}x`;
    const r = await run(m);
    expect(r.diffs.length).toBe(2);
    await writeReport(dir, r, { accepted: { accepted: [] } });
    const md = readFileSync(join(dir, 'report', 'report.md'), 'utf8');
    const json = readFileSync(join(dir, 'report', 'report.json'), 'utf8');
    for (const t of [...markers, ...markers.map((x) => x.split('').reverse().join(''))]) {
      expect(md).not.toContain(t);
      expect(json).not.toContain(t);
    }
    for (const section of ['## Özet', '## Farklar (boş olmalı)', '## Zamana bağlı formüller', '## Eşitlik kuralına duyarlı formüller', '### round', '### not/^', '### karşılaştırma', "## Notion'da kesilmiş değerler (yeniden çekilecek)", '## Bilinen desteklenmeyenler', '## Eşlenenler (bilgi)', '## Düşürülen bağlantılar', '## Kişiler', '## Dosyalar']) {
      expect(md).toContain(section);
    }
  });
});

// P8-R103 round 3 (D, E): verify fails unless a comment sweep finished under the latest freeze.
describe('the comment sweep gate', () => {
  it('fails without a freeze, without a sweep, with an unfinished or older-freeze sweep, and passes once one finished', async () => {
    await extracted(extended().ws);
    const exit = async () => verdict(await run(mirror()), { accepted: [] });
    const gate = async () => (await exit()).problems.filter((x) => x.startsWith('yorum taraması'));
    expect(await gate()).toHaveLength(1);
    expect((await run(mirror())).sweep).toEqual({ complete: false, reason: 'no_freeze' });
    writeFileSync(join(dir, 'map', 'freeze.json'), JSON.stringify({ started: READ, id: 'f1' }));
    expect((await run(mirror())).sweep.reason).toBe('no_sweep');
    writeFileSync(join(dir, 'map', 'comments-sweep.json'), JSON.stringify({ started: READ, done: false, freeze: 'f1' }));
    expect((await run(mirror())).sweep.reason).toBe('unfinished');
    writeFileSync(join(dir, 'map', 'comments-sweep.json'), JSON.stringify({ started: READ, done: true, freeze: 'f0' }));
    expect((await run(mirror())).sweep.reason).toBe('other_freeze');
    expect((await exit()).exitCode).not.toBe(0);
    writeFileSync(join(dir, 'map', 'comments-sweep.json'), JSON.stringify({ started: READ, done: true, freeze: 'f1' }));
    expect(await gate()).toEqual([]);
    expect((await run(mirror())).sweep).toEqual({ complete: true, reason: null });
  });
});

describe('accepted.json', () => {
  const item = (what: ReportItem['what'], object = IDS.root): ReportItem => ({ kind: 'unsupported', object, what });
  const result = (unsupported: ReportItem[]): CompareResult => ({
    diffs: [], timeDependent: [], paritySensitive: [], notionTruncated: [], unsupported, dropped: [], mapped: [], people: { mapped: 0, placeholders: 0 }, counts: {},
    listed: { settle: [], closeDropped: 0, skippedFavorites: [], pending: [] }, uncompared: 0, compared: { rows: 0, values: 0, computed: 0, bodies: 0, shapes: 0 },
    toShare: [], states: {}, unknownNotes: [], sweep: { complete: true, reason: null },
  });

  it('an unaccepted api_unavailable item fails with exit 3 and passes once accepted.json lists each item by id', async () => {
    const r = result([item('block:button'), item('block:button', IDS.child), item('view:timeline')]);
    const before = verdict(r, readAccepted(join(dir, 'accepted.json')));
    expect(before.exitCode).toBe(3);
    expect(before.problems).toEqual(['kabul edilmemiş desteklenmeyen öğe: block:button ×2', 'kabul edilmemiş desteklenmeyen öğe: view:timeline ×1']);
    writeFileSync(
      join(dir, 'accepted.json'),
      JSON.stringify({ accepted: [{ what: 'block:button', objects: [IDS.root, IDS.child], by: 'sahip', at: '2026-12-04' }, { what: 'view:timeline', objects: [IDS.root], by: 'sahip', at: '2026-12-04' }] }),
    );
    expect(verdict(r, readAccepted(join(dir, 'accepted.json')))).toMatchObject({ exitCode: 0, problems: [] });
  });

  // P8-R99 (review 8): acceptance is per item, never per key, and never covers what was not seen.
  it('acceptance names items: "all" is refused, a new item of an accepted key fails, and a detail must match when given', () => {
    writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what: 'block:button', objects: 'all', by: 'sahip', at: '2026-12-04' }] }));
    expect(() => readAccepted(join(dir, 'accepted.json'))).toThrow(/kimlik listesi/);
    writeFileSync(
      join(dir, 'accepted.json'),
      JSON.stringify({ accepted: [{ what: 'block:unsupported', objects: [IDS.root], detail: 'drive', by: 'sahip', at: '2026-12-04' }] }),
    );
    const acc = readAccepted(join(dir, 'accepted.json'));
    const drive = { ...item('block:unsupported'), detail: 'drive' };
    expect(verdict(result([drive]), acc).exitCode).toBe(0);
    expect(verdict(result([drive, { ...item('block:unsupported', IDS.child), detail: 'drive' }]), acc).problems).toEqual(['kabul edilmemiş desteklenmeyen öğe: block:unsupported ×1']);
    expect(verdict(result([{ ...drive, detail: 'ai_block' }]), acc).exitCode).toBe(3);
  });

  // P8-R108: a Drive placeholder is mapped: neither a difference nor something to accept.
  it('a mapped drive placeholder needs no acceptance', () => {
    expect(verdict({ ...result([]), mapped: [{ ...item('block:drive'), kind: 'mapped', detail: 'drive' }] }, { accepted: [] }).exitCode).toBe(0);
  });

  // P8-R109: the one dropped key an owner may accept, by the TARGET's id, and only for a target Notion shows deleted or trashed.
  describe('mention:unmigrated by target id (P8-R109)', () => {
    const T = id(0x7b0);
    const mention = (target: string): Diff => ({ page: IDS.root, kind: 'value', notion: target, ernation: null, report: 'mention:unmigrated' });
    const accept = (objects: string[], what = 'mention:unmigrated') => {
      writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what, objects, by: 'sahip', at: '2026-12-04' }] }));
      return readAccepted(join(dir, 'accepted.json'));
    };
    const withState = (d: Diff[], states: CompareResult['states']): CompareResult => ({ ...result([]), diffs: d, states });

    it('is accepted for a target Notion answers 404 or trash for; a live or never-asked target and another id stay diffs', () => {
      const acc = accept([T]);
      for (const state of ['gone', 'trashed'] as const) expect(openDiffs(withState([mention(T)], { [T]: state }), acc)).toEqual([]);
      expect(openDiffs(withState([mention(T)], { [T]: 'live' }), acc)).toHaveLength(1);
      expect(openDiffs(withState([mention(T)], {}), acc)).toHaveLength(1);
      expect(openDiffs(withState([mention(id(0x7b1))], { [id(0x7b1)]: 'gone' }), acc)).toHaveLength(1);
      // The page holding the mention is not the target: naming it accepts nothing.
      expect(openDiffs(withState([mention(T)], { [T]: 'gone' }), accept([IDS.root]))).toHaveLength(1);
      // Nothing else is accepted through it: a relation loss to the same target stays.
      const rel: Diff = { ...mention(T), report: 'relation:target_missing' };
      expect(openDiffs(withState([rel], { [T]: 'gone' }), accept([T]))).toHaveLength(1);
    });

    it('still refuses the other dropped keys and "all"', () => {
      expect(() => accept([T], 'relation:target_missing')).toThrow(/kabul edilemez/);
      writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what: 'mention:unmigrated', objects: 'all', by: 'sahip', at: '2026-12-04' }] }));
      expect(() => readAccepted(join(dir, 'accepted.json'))).toThrow(/kimlik listesi/);
    });

    it('compare records what Notion said of each dropped target', async () => {
      const { ws } = extended();
      Object.assign(ws.pages.get(IDS.row2)!.properties, { Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: T }], has_more: false } });
      await extracted(ws);
      const r = await run(mirror(), async () => 'gone');
      expect(r.states[T]).toBe('gone');
    });
  });

  it('an accepted.json entry naming a dropped or mapped key is refused', () => {
    for (const what of ['relation:target_missing', 'formula:reads_dropped', 'option:id_mapped', 'no:such_key']) {
      writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what, objects: [IDS.root], by: 'sahip', at: '2026-12-04' }] }));
      expect(() => readAccepted(join(dir, 'accepted.json')), what).toThrow(/kabul edilemez|bilinmeyen anahtar/);
    }
  });

  // Review 14: a formula or rollup Notion gave no comparable value for is a gap --strict names.
  it('--strict fails on uncompared formulas', () => {
    const r = { ...result([]), uncompared: 2 };
    expect(verdict(r, { accepted: [] }).exitCode).toBe(0);
    expect(verdict(r, { accepted: [] }, true).problems).toEqual(['karşılaştırılamayan formül/toplama: 2 (--strict)']);
  });
});

// RELATED is the fixture's relation outside the extract (its targets are reported, never compared).
void RELATED;
