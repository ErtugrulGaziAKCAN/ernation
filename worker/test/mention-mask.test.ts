import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { dbHelpers, json, ops } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, send, type Who } from './helpers';

// Rich text cells on /api (backport of Plan 7 Task 9b, P7-R92 F5 / P7-R101): a page mention of a
// page the reader cannot see, or a relative `/p/<id>` link to one, never gives them that page's id
// or title, in a query, a row read or a write's answer. The mention reads as an id-less one with
// the inaccessible label; the link keeps only its text. The writer still reads the value whole.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let misafir: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@bahsetme.test');
  ali = await newUser(owner, 'ali@bahsetme.test', 'member');
  bea = await newUser(owner, 'bea@bahsetme.test', 'member');
  misafir = await newUser(owner, 'misafir@bahsetme.test', 'guest');
  ts = await createTeamspace(owner, 'Bahsetme alanı', 'closed');
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label } });

describe('hidden page mentions in rich text cells on /api', () => {
  it('a query, a row read and a write answer give a web session neither the id nor the title of a page it cannot see', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const open = await pageFor([[ali, 'full'], [bea, 'view']], 'Kurallar');
    const { id: db, schema } = await newDb(ali, 'Notlar', [{ name: 'Not', type: 'rich_text' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const value = [text('Bkz. '), mention(open, 'Kurallar'), text(', '), mention(secret, 'Gizli plan'), text(' ve '), { type: 'link', href: `/p/${secret}`, content: [text('plan')] }];
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [note]: value } }] });
    expect(made.status, await made.clone().text()).toBe(201);
    const row = (await json(made)).rows[0].id as string;
    // Plan 7's masking (P7-R72, P7-R99; it wins over this backport's): a hidden link reads as an id-less page mention with its text.
    const shown = [text('Bkz. '), mention(open, 'Kurallar'), text(', '), mention('', 'Erişilemeyen sayfa'), text(' ve '), mention('', 'plan')];

    const q = await send('POST', `/api/databases/${db}/query`, bea, {});
    const qText = await q.text();
    expect(q.status, qText).toBe(200);
    expect(qText).not.toContain(secret);
    expect(qText).not.toContain('Gizli plan');
    expect((JSON.parse(qText) as { rows: { id: string; values: Record<string, unknown> }[] }).rows.find((r) => r.id === row)!.values[note]).toEqual(shown);

    const r = await send('GET', `/api/pages/${row}/properties`, bea);
    const rText = await r.text();
    expect(r.status, rText).toBe(200);
    expect(rText).not.toContain(secret);
    expect(rText).not.toContain('Gizli plan');
    expect((JSON.parse(rText) as { row: { values: Record<string, unknown> } }).row.values[note]).toEqual(shown);

    // A write by bea answers with the masked row (the value she writes leaves the hidden mention out, as any text edit does today).
    const w = await send('PATCH', `/api/pages/${row}/properties`, ali, { values: { [note]: value } });
    expect(w.status).toBe(200);
    const bw = await send('PATCH', `/api/pages/${row}`, bea, { title: 'Satır 2' });
    expect(bw.status).toBe(200);
    const answer = await send('PATCH', `/api/pages/${row}/properties`, bea, { values: { title: 'Satır 3' } });
    const aText = await answer.text();
    expect(answer.status, aText).toBe(200);
    expect(aText).not.toContain(secret);
    expect(aText).not.toContain('Gizli plan');
    expect((JSON.parse(aText) as { row: { values: Record<string, unknown> } }).row.values[note]).toEqual(shown);

    // The writer, who sees both pages, reads it whole; the stored value is untouched.
    expect((await json(await send('GET', `/api/pages/${row}/properties`, ali))).row.values[note]).toEqual(value);
    const stored = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first<string>('props'))!) as Record<string, unknown>;
    expect(stored[note]).toEqual(value);
  });
});

describe('mentions masked by real access, not by the export rule (P6-R79 C)', () => {
  it('a guest who can view the mentioned page, and a member mentioning a template, see the mention whole', async () => {
    const shared = await pageFor([[ali, 'full'], [misafir, 'view'], [bea, 'view']], 'Misafirin gördüğü');
    const tpl = await pageFor([[ali, 'full'], [bea, 'view'], [misafir, 'view']], 'Şablon sayfa');
    await e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(tpl).run();
    const { id: db, schema } = await newDb(ali, 'Misafir notları', [{ name: 'Not', type: 'rich_text' }], [[misafir, 'view'], [bea, 'view']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const value = [text('Bkz. '), mention(shared, 'Misafirin gördüğü'), text(' ve '), mention(tpl, 'Şablon sayfa')];
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [note]: value } }] });
    expect(made.status, await made.clone().text()).toBe(201);
    const row = (await json(made)).rows[0].id as string;
    for (const who of [misafir, bea]) {
      const q = await send('POST', `/api/databases/${db}/query`, who, {});
      expect(q.status).toBe(200);
      expect(((await q.json()) as { rows: { id: string; values: Record<string, unknown> }[] }).rows.find((r) => r.id === row)!.values[note]).toEqual(value);
      expect((await json(await send('GET', `/api/pages/${row}/properties`, who))).row.values[note]).toEqual(value);
    }
  });
});

describe('computed values over hidden page mentions (backport of P7-R103)', () => {
  it('a formula over a rich text cell that mentions a hidden page is restricted for an outsider and shown to whom sees the page', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db, schema } = await newDb(ali, 'Formüllü', [{ name: 'Not', type: 'rich_text' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const s2 = await ops(ali, db, [
      { op: 'add', property: { name: 'Metin', type: 'formula', config: { expression: 'prop("Not") + "!"' } } },
      { op: 'add', property: { name: 'Uzunluk', type: 'formula', config: { expression: 'prop("Not").length()' } } },
    ]);
    const f = s2.properties.find((p) => p.name === 'Metin')!.id;
    const g = s2.properties.find((p) => p.name === 'Uzunluk')!.id;
    const made = await send('POST', `/api/databases/${db}/rows`, ali, {
      rows: [
        { title: 'Gizli', values: { [note]: [text('Bkz. '), mention(secret, 'Gizli plan')] } },
        { title: 'Göreli', values: { [note]: [text('Bkz. '), { type: 'link', href: `/p/${secret}`, content: [text('plan')] }] } },
        { title: 'Düz', values: { [note]: [text('düz metin')] } },
      ],
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const [hidden, linked, plain] = (await json(made)).rows as { id: string }[];
    // The writer sees the page: the value is shown.
    expect((await json(await send('GET', `/api/pages/${hidden!.id}/properties`, ali))).row.values[f]).toEqual({ t: 'text', v: 'Bkz. Gizli plan!' });
    // The outsider: restricted on a query and a row read, neither the title nor the id anywhere.
    const restricted = { t: 'error', code: 'restricted' };
    const q = await send('POST', `/api/databases/${db}/query`, bea, {});
    const qText = await q.text();
    expect(q.status, qText).toBe(200);
    expect(qText).not.toContain('Gizli plan');
    expect(qText).not.toContain(secret);
    const byId = new Map((JSON.parse(qText) as { rows: { id: string; values: Record<string, unknown> }[] }).rows.map((r) => [r.id, r.values]));
    expect(byId.get(hidden!.id)![f]).toEqual(restricted);
    expect(byId.get(hidden!.id)![g]).toEqual(restricted);
    expect(byId.get(linked!.id)![f]).toEqual(restricted);
    // A value naming no hidden page is shown as it is.
    expect(byId.get(plain!.id)![f]).toEqual({ t: 'text', v: 'düz metin!' });
    const r = await send('GET', `/api/pages/${hidden!.id}/properties`, bea);
    const rText = await r.text();
    expect(rText).not.toContain('Gizli plan');
    expect((JSON.parse(rText) as { row: { values: Record<string, unknown> } }).row.values[f]).toEqual(restricted);
  });
});

