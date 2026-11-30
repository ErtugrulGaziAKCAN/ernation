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
