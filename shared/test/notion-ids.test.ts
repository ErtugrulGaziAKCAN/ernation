import { describe, expect, it } from 'vitest';
import { parseRef, refsOfHref } from '../src/notion';

// Plan 7 Task 2: ids and links as Notion clients and the skill write them. parseRef only parses
// (P7-R14/F7); the Worker's resolveIds resolves.

const ID = '41d12a4d-760b-818c-b21e-f9ac452e877e';

describe('parseRef', () => {
  it('a UUID with or without dashes, any version and case → lowercase dashed', () => {
    expect(parseRef('41d12a4d760b818cb21ef9ac452e877e')).toEqual({ kind: 'id', id: ID });
    expect(parseRef(ID.toUpperCase())).toEqual({ kind: 'id', id: ID });
    expect(parseRef(`  ${ID}  `)).toEqual({ kind: 'id', id: ID });
  });

  it('collection://<uuid> → the lowercase id', () => {
    expect(parseRef('collection://41D12A4D-760B-818C-B21E-F9AC452E877E')).toEqual({ kind: 'id', id: ID });
    expect(parseRef('collection://41d12a4d760b818cb21ef9ac452e877e')).toEqual({ kind: 'id', id: ID });
  });

  it('notion.so and notion.site links → the id at the end of the path', () => {
    expect(parseRef('https://www.notion.so/Merkez-41d12a4d760b818cb21ef9ac452e877e?pvs=4')).toEqual({ kind: 'id', id: ID });
    expect(parseRef('https://www.notion.so/ekip/41d12a4d760b818cb21ef9ac452e877e?v=0a1b2c3d4e5f60718293a4b5c6d7e8f9')).toEqual({ kind: 'id', id: ID });
    expect(parseRef('https://ekip.notion.site/Kurallar-41d12a4d760b818cb21ef9ac452e877e')).toEqual({ kind: 'id', id: ID });
  });

  it("a notion.so peek link → its p= page, not the database its path names", () => {
    const db = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
    expect(parseRef(`https://www.notion.so/ekip/${db}?v=1a1b2c3d4e5f60718293a4b5c6d7e8f9&p=41d12a4d760b818cb21ef9ac452e877e&pm=s`)).toEqual({ kind: 'id', id: ID });
  });

  it('an ErNation /p/<uuid> link of any origin → the id', () => {
    expect(parseRef(`https://ernation.example/p/${ID}`)).toEqual({ kind: 'id', id: ID });
    expect(parseRef(`http://localhost:9081/p/${ID.toUpperCase()}#blok`)).toEqual({ kind: 'id', id: ID });
  });

  it('PREFIX-n → a unique id reference, prefix upper-cased', () => {
    expect(parseRef('GOREV-2')).toEqual({ kind: 'unique', ref: 'GOREV-2' });
    expect(parseRef('grv-012')).toEqual({ kind: 'unique', ref: 'GRV-12' });
  });

  it('a prefix with hyphens (TCH-TST-12, P7-R78): the number is after the last hyphen', () => {
    expect(parseRef('TCH-TST-12')).toEqual({ kind: 'unique', ref: 'TCH-TST-12' });
    expect(parseRef(' tch-tst-012 ')).toEqual({ kind: 'unique', ref: 'TCH-TST-12' });
    expect(parseRef('A1-2-3')).toEqual({ kind: 'unique', ref: 'A1-2-3' });
    expect(parseRef('A-B-C-D-E-1')).toEqual({ kind: 'unique', ref: 'A-B-C-D-E-1' });
    for (const s of ['-AB-1', 'AB--1', 'AB-', 'TCH-TST', 'ABCDEFGHIJK-1', 'A_B-1']) expect(parseRef(s), s).toBeNull();
    // A prefix starts with a letter (P7-R92): dates and numbers are never row addresses.
    for (const s of ['2026-11-19', '2024-12', '1AB-3', '12-5', '2026-11-19T10:00']) expect(parseRef(s), s).toBeNull();
  });

  it('anything else → null', () => {
    expect(parseRef('hello')).toBeNull();
    expect(parseRef('')).toBeNull();
    expect(parseRef('41d12a4d760b818cb21ef9ac452e877')).toBeNull();
    expect(parseRef('https://evil.example/Merkez-41d12a4d760b818cb21ef9ac452e877e')).toBeNull();
    expect(parseRef('collection://nope')).toBeNull();
  });
});

describe('refsOfHref (P7-R71)', () => {
  const O = 'https://ernation.test';
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  it('every id a link carries counts: its page, a peeked row and any other query id; a view (?v=) names no page', () => {
    expect(refsOfHref(`/p/${A}?peek=${B}`, O).sort()).toEqual([A, B]);
    expect(refsOfHref(`${O}/p/${A}?satir=${B.replace(/-/g, '')}`, O).sort()).toEqual([A, B]);
    expect(refsOfHref(`/p/${A}?v=${B}`, O)).toEqual([A]);
    expect(refsOfHref(`https://baska.test/p/${A}?peek=${B}`, O)).toEqual([]);
  });
});
