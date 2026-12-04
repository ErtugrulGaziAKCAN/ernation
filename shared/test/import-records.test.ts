import { describe, expect, it } from 'vitest';
import { MAX_CONTENT_JSON_BYTES } from '../src/blocks/spec';
import {
  estimateStatements,
  IMPORT_MAX_BATCH_BYTES,
  IMPORT_MAX_RECORD_BYTES,
  IMPORT_MAX_RECORDS,
  IMPORT_CUSTOMIZE_STATEMENTS,
  IMPORT_MAX_STATEMENTS,
  IMPORT_MOVE_STATEMENTS,
  importRecordKey,
  packBatches,
  recordLineBytes,
  validateImportRecord,
  type ImportRecord,
} from '../src/import';

// Import records of the Notion import (Plan 8 Task 3): the shape the CLI sends and the DO checks,
// and the batch packing both sides agree on. Every value is invented.

const HASH = 'a'.repeat(64);
const AYSE = '11111111-1111-4111-8111-111111111111';
const TS = '22222222-2222-4222-8222-222222222222';
const DB = '33333333-3333-4333-8333-333333333333';
const PROJELER = '44444444-4444-4444-8444-444444444444';
const ROW = '55555555-5555-4555-8555-555555555555';
const PAGE = '6666abcd-6666-4666-8666-66666666beef';
/** A Notion id of version 1 (Notion's ids are not always v4). */
const V1 = '8f2c1a40-1d2b-11ef-9c1b-0242ac120002';

const meta = (id: string) => ({
  id, title: 'Başlık', icon: null, cover: null, position: 'a0', created_by: AYSE, created_at: 1_764_000_000_000,
  edited_by: AYSE, edited_at: 1_764_000_100_000, locked: false, hash: HASH,
});
const paragraph = (text: string, id = 'b1') => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const page = (more: Record<string, unknown> = {}) => ({ kind: 'page', ...meta(PAGE), parent: { kind: 'teamspace', id: TS }, acl: 'inherit', content: [paragraph('Merhaba')], ...more });
const database = (more: Record<string, unknown> = {}) => ({
  kind: 'database', ...meta(DB), parent: { kind: 'teamspace', id: TS }, acl: 'inherit', data_source_id: V1, inline: false,
  schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'puan', type: 'number', name: 'Puan' }, { id: 'grv', type: 'unique_id', name: 'No', config: { prefix: 'GRV' } }], sub_items: null },
  views: [{ id: 'v1', name: '', type: 'table' }], uid_prefix: 'GRV', next_unique_id: 13, content: null, ...more,
});
const row = (more: Record<string, unknown> = {}) => ({ kind: 'row', ...meta(ROW), db: DB, props: { puan: 3 }, unique_num: 1, content: null, ...more });
const schemas = () => ({
  kind: 'schemas', id: `schemas:${DB}`, hash: HASH,
  schemas: [
    { db: DB, schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'proje', type: 'relation', name: 'Proje', config: { target: PROJELER } }] }, views: [] },
    { db: PROJELER, schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }] }, views: [] },
  ],
});
const linked = () => ({ kind: 'linked_view', id: '77777777-7777-5777-8777-777777777777', host: PAGE, block: 'blok-1', database: DB, views: [{ id: 'v1', type: 'table', name: '' }], hash: HASH });

const reasonOf = (input: unknown) => {
  const r = validateImportRecord(input);
  return r.ok ? null : r.reason;
};

describe('validateImportRecord', () => {
  it('a valid page, database, schemas, row and linked_view record pass', () => {
    for (const input of [page(), database(), schemas(), row(), linked()]) {
      const r = validateImportRecord(input);
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
    const db = validateImportRecord(database());
    if (!db.ok || db.record.kind !== 'database') throw new Error('database');
    // The Phase A schema comes back validated (defaults filled).
    expect(db.record.schema.properties.find((p) => p.id === 'puan')?.config).toMatchObject({ format: 'number' });
    expect(validateImportRecord({ kind: 'teamspace', id: TS, source_id: V1, mode: 'new', name: 'Takım', icon: null, access: 'open', is_default: false, members: [{ user: AYSE, role: 'owner' }], hash: HASH }).ok).toBe(true);
    expect(validateImportRecord({ kind: 'favorite', user: AYSE, page: PAGE, position: 'a1', hash: HASH }).ok).toBe(true);
    expect(validateImportRecord({ kind: 'trash', id: PAGE, hash: HASH }).ok).toBe(true);
    expect(validateImportRecord({ kind: 'share', page: PAGE, grants: [{ principal: `u:${AYSE}`, level: 'edit' }, { principal: `t:${TS}`, level: 'view' }], hash: HASH }).ok).toBe(true);
    expect(validateImportRecord(page({ parent: { kind: 'private', owner: AYSE }, acl: { grants: [{ principal: `u:${AYSE}`, level: 'full' }] } })).ok).toBe(true);
  });

  it('an uppercase id, a negative time, a body over MAX_CONTENT_JSON_BYTES and a record over IMPORT_MAX_RECORD_BYTES are refused with a reason', () => {
    expect(reasonOf(page({ id: PAGE.toUpperCase() }))).toBe('id:id');
    expect(reasonOf(page({ created_at: -1 }))).toBe('created_at:time');
    expect(reasonOf(row({ edited_at: 1.5 }))).toBe('edited_at:time');
    // A body whose JSON is over the limit while the record still fits a line.
    const big = 'x'.repeat(MAX_CONTENT_JSON_BYTES + 10_000);
    expect(JSON.stringify(page({ content: [paragraph(big)] })).length).toBeLessThan(IMPORT_MAX_RECORD_BYTES);
    expect(reasonOf(page({ content: [paragraph(big)] }))).toBe('content_too_large');
    expect(reasonOf(page({ content: [paragraph('x'.repeat(IMPORT_MAX_RECORD_BYTES))] }))).toBe('record_too_large');
    // Other refusals name their field.
    expect(reasonOf(page({ hash: 'abc' }))).toBe('hash');
    expect(reasonOf(page({ position: '' }))).toBe('position');
    expect(reasonOf(page({ content: [{ id: 'c', type: 'column' }] }))).toBe('content');
    expect(reasonOf(database({ schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'r', type: 'relation', name: 'R', config: { target: DB } }] } }))).toBe('schema:phase_a_relation');
    // An import never grants row access (Plan 5b Task 5: the grant cap has no import path): a granting people property is refused.
    expect(reasonOf(database({ schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'kisi', type: 'people', name: 'Kişi', config: { row_access: 'view' } }] } }))).toBe('schema:row_access');
    expect(() => database({ schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'kisi', type: 'people', name: 'Kişi', config: { row_access: null } }] } })).not.toThrow();
    expect(reasonOf(database({ uid_prefix: 'XYZ' }))).toBe('uid_prefix');
    expect(reasonOf({ ...schemas(), id: `schemas:${PROJELER}` })).toBe('id');
    expect(reasonOf({ kind: 'share', page: PAGE, grants: [{ principal: 'w', level: 'view' }], hash: HASH })).toBe('grants');
    expect(reasonOf({ kind: 'nope' })).toBe('kind');
    expect(reasonOf('x')).toBe('kind');
  });

  it('a database description (Plan 7 Task 9b) is optional inline content; an empty one is null, a string is refused', () => {
    const desc = [{ type: 'text', text: 'Açıklama', styles: {} }];
    const r = validateImportRecord(database({ description: desc }));
    expect(r.ok && r.record.kind === 'database' ? r.record.description : 'x').toEqual(desc);
    const none = validateImportRecord(database());
    expect(none.ok && none.record.kind === 'database' ? none.record.description : 'x').toBeNull();
    const empty = validateImportRecord(database({ description: [{ type: 'text', text: '', styles: {} }] }));
    expect(empty.ok && empty.record.kind === 'database' ? empty.record.description : 'x').toBeNull();
    expect(reasonOf(database({ description: 'düz metin' }))).toBe('description');
  });

  it('a Notion id that is not UUID v4 passes', () => {
    const r = validateImportRecord(page({ id: V1, parent: { kind: 'page', id: V1.replace('8f2c', '9f2c') } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(importRecordKey(r.record)).toBe(V1);
  });
});

describe('batches', () => {
  it('packBatches keeps ≤ 25 records, ≤ 2,000,000 bytes and ≤ 40 statements', () => {
    // 60 rows of 30 KB each: statements (3 a row) bind first.
    const rows = Array.from({ length: 60 }, (_, i) => {
      const r = validateImportRecord(row({ id: `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`, content: [paragraph('ç'.repeat(15_000))] }));
      if (!r.ok) throw new Error(r.reason);
      return r.record;
    });
    expect(recordLineBytes(rows[0]!)).toBeGreaterThan(30_000);
    const batches = packBatches(rows);
    expect(batches.flat()).toEqual(rows);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(IMPORT_MAX_RECORDS);
      expect(b.reduce((n, r) => n + recordLineBytes(r), 0)).toBeLessThanOrEqual(IMPORT_MAX_BATCH_BYTES);
      expect(b.reduce((n, r) => n + estimateStatements(r), 0)).toBeLessThanOrEqual(IMPORT_MAX_STATEMENTS);
    }
    expect(batches.map((b) => b.length)).toEqual([13, 13, 13, 13, 8]);
    // Records, then bytes: 30 favorites make two batches by count; 3 bodies of 900 KB make two by bytes.
    const fav = (i: number): ImportRecord => ({ kind: 'favorite', user: AYSE, page: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`, position: 'a0', hash: HASH });
    expect(packBatches(Array.from({ length: 30 }, (_, i) => fav(i))).map((b) => b.length)).toEqual([25, 5]);
    expect(packBatches(Array.from({ length: 30 }, (_, i) => fav(i)), 10).map((b) => b.length)).toEqual([10, 10, 10]);
    const heavy = [0, 1, 2].map((i) => {
      const r = validateImportRecord(page({ id: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`, content: [paragraph('x'.repeat(900_000))] }));
      if (!r.ok) throw new Error(r.reason);
      return r.record;
    });
    expect(packBatches(heavy).map((b) => b.length)).toEqual([2, 1]);
  });

  it('estimateStatements of a row is 3 and of an existing page with a changed body is 4', () => {
    const parse = (input: unknown) => {
      const r = validateImportRecord(input);
      if (!r.ok) throw new Error(r.reason);
      return r.record;
    };
    expect(estimateStatements(parse(row()))).toBe(3);
    expect(estimateStatements(parse(page()), { bodyChanged: true })).toBe(4);
    expect(estimateStatements(parse(page()))).toBe(3);
    expect(estimateStatements(parse(page({ acl: { grants: [{ principal: `u:${AYSE}`, level: 'edit' }] } })))).toBe(4);
    expect(estimateStatements(parse(database()))).toBe(4);
    // Multi-row inserts count once per chunk of IMPORT_LIST_CHUNK (P8-R82): two schemas are one statement, 45 members two.
    expect(estimateStatements(parse(schemas()))).toBe(2);
    const members = Array.from({ length: 45 }, (_, i) => ({ user: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`, role: 'member' }));
    expect(estimateStatements(parse({ kind: 'teamspace', id: TS, source_id: V1, mode: 'new', name: 'Takım', icon: null, access: 'open', is_default: false, members, hash: HASH }))).toBe(4);
    expect(estimateStatements(parse(linked()))).toBe(1);
    // One move and one own-ACL share a batch carry their statement sets (P8-R85, N6).
    expect(estimateStatements(parse(page()), { moved: true })).toBe(3 + IMPORT_MOVE_STATEMENTS);
    expect(estimateStatements(parse({ kind: 'share', page: PAGE, grants: [{ principal: `u:${AYSE}`, level: 'view' }], hash: HASH }), { customized: true })).toBe(2 + IMPORT_CUSTOMIZE_STATEMENTS);
    expect(estimateStatements(parse({ kind: 'trash', id: PAGE, hash: HASH }))).toBe(2);
  });
});

describe('thread records (Task 4, F17)', () => {
  const comment = (i: number, body: unknown = [paragraph(`Yorum ${i}`, `c${i}`)]) => ({
    id: `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`, author: AYSE, body, created_at: 1_764_000_000_000 + i, edited_at: null,
  });
  const thread = (more: Record<string, unknown> = {}) => ({
    kind: 'thread', id: V1, page: PAGE, anchor: { kind: 'block', block: 'b1' }, resolved_at: null, comments: [comment(1), comment(2)], hash: HASH, ...more,
  });

  it('a Notion discussion keeps its id, comment ids, authors and times; its key is the discussion id; it costs 1 statement and 1 room call', () => {
    const r = validateImportRecord(thread());
    expect(r.ok, r.ok ? '' : r.reason).toBe(true);
    if (!r.ok) return;
    expect(r.record).toMatchObject({ kind: 'thread', id: V1, page: PAGE, anchor: { kind: 'block', block: 'b1' }, resolved_at: null });
    expect(r.record.kind === 'thread' && r.record.comments.map((c) => [c.id, c.author, c.created_at])).toEqual([
      [comment(1).id, AYSE, 1_764_000_000_001], [comment(2).id, AYSE, 1_764_000_000_002],
    ]);
    expect(importRecordKey(r.record)).toBe(V1);
    expect(estimateStatements(r.record)).toBe(2);
    expect(validateImportRecord(thread({ anchor: { kind: 'page' }, resolved_at: 1_764_000_000_500 })).ok).toBe(true);
  });

  it('comments over Plan 6’s caps, duplicate comment ids, a bad anchor or no comment are refused with a reason', () => {
    const refused = (input: unknown) => {
      const r = validateImportRecord(input);
      return r.ok ? null : r.reason;
    };
    expect(refused(thread({ comments: [comment(1, [paragraph('ç'.repeat(10_001))])] }))).toBe('comment_too_large');
    expect(refused(thread({ comments: [comment(1, [{ id: 'h', type: 'heading', props: {}, content: [], children: [] }])] }))).toBe('comment');
    expect(refused(thread({ comments: [comment(1), comment(1)] }))).toBe('comments');
    expect(refused(thread({ comments: [] }))).toBe('comments');
    expect(refused(thread({ comments: Array.from({ length: 201 }, (_, i) => comment(i)) }))).toBe('comments');
    expect(refused(thread({ anchor: { kind: 'property', property: 'puan' } }))).toBe('anchor');
    expect(refused(thread({ page: 'Sayfa' }))).toBe('page:id');
  });
});
