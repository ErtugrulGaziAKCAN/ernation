import { markdownToBlocks, writeBlocks, type Block } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

// Spec §12 (F3): how large one version snapshot is (gzip of the room's whole Yjs state,
// PageRoom.runDueNow), measured on a typed page, so the history growth estimate rests on a
// number. "Typical": a 40-block page of mixed text (about 6,000 characters) typed in small
// increments by two people over several sessions, with some text deleted and retyped. "Large":
// a page near the D1 copy cap (about 1.7 MB of block JSON).

async function gzipSize(data: Uint8Array): Promise<number> {
  const stream = new Response(data).body!.pipeThrough(new CompressionStream('gzip'));
  return (await new Response(stream).arrayBuffer()).byteLength;
}

// Words built from Turkish syllables by a fixed pseudo-random sequence: text that compresses
// about as well as prose does (a short repeated word list would compress far better).
const SYLLABLES = 'ka ra la ma na sa ta ya ba da ge le me ne se te ye ki li mi ni si ti yi ko lo mo no so to yo ku lu mu nu su tu yu ar er ır ol ün ış ğı çe şa ön'.split(' ');
let seed = 12345;
const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
const word = () => Array.from({ length: 1 + rand(3) }, () => SYLLABLES[rand(SYLLABLES.length)]).join('');
const sentence = (_i: number, n: number) => Array.from({ length: n }, word).join(' ') + '.';

/** Every text node of the fragment, in document order. */
function texts(doc: Y.Doc): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  const walk = (n: Y.XmlElement | Y.XmlFragment) => {
    for (const c of n.toArray()) {
      if (c instanceof Y.XmlText) out.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(doc.getXmlFragment('blocknote'));
  return out;
}

describe('version snapshot size (spec §12)', () => {
  it('a typical typed page and a large page', async () => {
    // Typical: the page's structure, then its text typed 1–4 characters at a time by two clients.
    const kinds = ['# Başlık', '## Alt başlık', '- madde', '1. adım', '[ ] yapılacak', '> alıntı', ''];
    const skeleton = Array.from({ length: 40 }, (_, i) => `${kinds[i % kinds.length]} x`).join('\n\n');
    const a = new Y.Doc();
    writeBlocks(a, markdownToBlocks(skeleton, () => crypto.randomUUID()), 'replace');
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const nodes = (d: Y.Doc) => texts(d);
    let typed = 0;
    for (let session = 0; session < 4; session++) {
      for (const [who, doc] of [[0, a], [1, b]] as const) {
        nodes(doc).forEach((t, i) => {
          if ((i + session + who) % 2) return;
          const s = ' ' + sentence(i + session * 40, 6 + ((i + session) % 5));
          for (let at = 0; at < s.length; at += 1 + ((at + i) % 4)) {
            const piece = s.slice(at, at + 1 + ((at + i) % 4));
            t.insert(t.length, piece);
            typed += piece.length;
          }
          // Some of it deleted and retyped.
          if (i % 5 === 0 && t.length > 12) {
            t.delete(t.length - 10, 8);
            t.insert(t.length, 'düzeltme');
          }
        });
        Y.applyUpdate(doc === a ? b : a, Y.encodeStateAsUpdate(doc));
      }
    }
    const typicalState = Y.encodeStateAsUpdate(a);
    const typical = await gzipSize(typicalState);

    // Large: about 1.7 MB of block JSON (paragraphs of varied words).
    const blocks: Block[] = markdownToBlocks(Array.from({ length: 2100 }, (_, i) => sentence(i, 120)).join('\n\n'), () => crypto.randomUUID());
    const json = JSON.stringify(blocks).length;
    const big = new Y.Doc();
    writeBlocks(big, blocks, 'replace');
    const large = await gzipSize(Y.encodeStateAsUpdate(big));

    // Measured 2026-11-30 (spec §12): typical ≈ 5.4 KB gzip (18 KB raw state, ~6,500 typed
    // characters); large ≈ 230 KB gzip for 1.71 MB of block JSON. Pinned to ranges around them.
    expect(typed).toBeGreaterThan(5_000);
    expect(typicalState.byteLength).toBeGreaterThan(typical);
    expect(typical).toBeGreaterThan(3_000);
    expect(typical).toBeLessThan(10_000);
    expect(json).toBeGreaterThan(1_600_000);
    expect(json).toBeLessThan(1_800_000);
    expect(large).toBeGreaterThan(150_000);
    expect(large).toBeLessThan(400_000);
  });
});

// Database versions (P4-R44, spec §12): a version of a database is gzip JSON of its schema, views
// and live rows' titles, icons, positions, unique numbers and stored values (versions.ts
// `snapshotJson`), measured on 500- and 3,000-row databases of mixed property types.
describe('database version size (P4-R44, spec §12)', () => {
  it('snapshot bytes of a 500-row and a 3,000-row database', async () => {
    const { snapshotJson, gzipText } = await import('../src/databases/versions');
    const opt = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `o${i}`, name: `Seçenek ${i}`, color: 'blue' }));
    const schema = {
      properties: [
        { id: 'title', name: 'Ad', type: 'title', config: {} },
        { id: 'num', name: 'Puan', type: 'number', config: { format: 'number' } },
        { id: 'sel', name: 'Durum', type: 'select', config: { options: opt(6) } },
        { id: 'tags', name: 'Etiketler', type: 'multi_select', config: { options: opt(12) } },
        { id: 'date', name: 'Tarih', type: 'date', config: {} },
        { id: 'chk', name: 'Bitti', type: 'checkbox', config: {} },
        { id: 'txt', name: 'Not', type: 'rich_text', config: {} },
        { id: 'who', name: 'Sorumlu', type: 'people', config: {} },
        { id: 'rel', name: 'Proje', type: 'relation', config: { target: crypto.randomUUID(), partner: null, limit: null } },
        { id: 'url', name: 'Bağlantı', type: 'url', config: {} },
        { id: 'uid', name: 'Kod', type: 'unique_id', config: { prefix: 'GRV' } },
      ],
      sub_items: null,
    };
    const people = Array.from({ length: 10 }, () => crypto.randomUUID());
    const projects = Array.from({ length: 40 }, () => crypto.randomUUID());
    const fixture = (n: number) => ({
      schema,
      views: [{ id: crypto.randomUUID(), name: '', type: 'table', filter: null, sorts: [], group_by: null }],
      version: 1,
      rows: Array.from({ length: n }, (_, i) => ({
        id: crypto.randomUUID(), title: `${word()} ${word()} ${i}`, icon: i % 7 === 0 ? '📌' : null, position: `a${i.toString(36)}`, unique_num: i + 1,
        acl_id: 'c:db',
        values: {
          num: rand(10_000), sel: `o${rand(6)}`, tags: [`o${rand(12)}`, `o${rand(12)}`], date: { start: `2026-${1 + rand(12)}-${1 + rand(28)}`, end: null },
          chk: i % 2 === 0, txt: [{ type: 'text', text: sentence(i, 4 + rand(8)), styles: {} }], who: [people[rand(10)]],
          rel: [projects[rand(40)]], ...(i % 3 === 0 ? { url: `https://ornek.test/${word()}` } : {}),
        },
      })),
    });
    const sizes: Record<number, number> = {};
    for (const n of [500, 3000]) sizes[n] = (await gzipText(snapshotJson(fixture(n) as never))).byteLength;
    console.log(`DB snapshot gzip bytes: 500 rows ${sizes[500]}, 3,000 rows ${sizes[3000]}`);
    expect(sizes[500]).toBeGreaterThan(5_000);
    expect(sizes[3000]).toBeGreaterThan(sizes[500]!);
    expect(sizes[3000]).toBeLessThanOrEqual(1_800_000);
  });
});
