import { describe, expect, it } from 'vitest';
import { markdownToBlocks } from '../src/blocks';
import { escapeText } from '../src/blocks/markdown-inline';
import type { Schema } from '../src/database';
import { csvImportPlan, readCsv, textToMarkdown } from '../src/io';

// CSV and text import (Task 10): the plan that maps a CSV's columns to properties, by position
// (P5-R77 I2), and the text-to-Markdown step of a .txt file.

const schema = (props: { id: string; name: string; type: string }[]): Schema =>
  ({ properties: props.map((p) => ({ ...p, config: {} })), sub_items: null }) as unknown as Schema;

describe('csvImportPlan', () => {
  it('new database plan: first column is the title, duplicates "Ad 2", empty "Sütun 3"', () => {
    const plan = csvImportPlan(['Ad', 'ad', '', 'Not', 'Not'], null);
    expect(plan.title).toBe(0);
    expect(plan.columns).toEqual([
      { index: 0, property: null, name: 'Ad' },
      { index: 1, property: null, name: 'ad 2' },
      { index: 2, property: null, name: 'Sütun 3' },
      { index: 3, property: null, name: 'Not' },
      { index: 4, property: null, name: 'Not 2' },
    ]);
    // An empty first header is the title "Ad"; names are cleaned as the server cleans them.
    expect(csvImportPlan(['', ' Ro​l '], null).columns.map((c) => c.name)).toEqual(['Ad', 'Rol']);
    // English names for an English interface.
    expect(csvImportPlan(['', ''], null, { title: 'Name', column: (n) => `Column ${n}` }).columns.map((c) => c.name)).toEqual(['Name', 'Column 2']);
  });

  it('merge plan matches "durum" to "Durum" and never a formula or relation', () => {
    const target = schema([
      { id: 'title', name: 'Ad', type: 'title' },
      { id: 'p1', name: 'Durum', type: 'status' },
      { id: 'p2', name: 'Hesap', type: 'formula' },
      { id: 'p3', name: 'Proje', type: 'relation' },
      { id: 'p4', name: 'Bitiş tarihi', type: 'date' },
      { id: 'p5', name: 'No', type: 'unique_id' },
      { id: 'p6', name: 'Oluşturan', type: 'created_by' },
    ]);
    const plan = csvImportPlan(['durum', 'AD', 'Hesap', 'Proje', 'bitis  TARIHI', 'No', 'Oluşturan', 'Bilinmeyen', 'Durum'], target);
    expect(plan.title).toBe(1);
    expect(plan.columns).toEqual([
      { index: 0, property: 'p1', name: 'durum' },
      { index: 1, property: 'title', name: 'AD' },
      { index: 2, property: null, name: 'Hesap' },
      { index: 3, property: null, name: 'Proje' },
      { index: 4, property: 'p4', name: 'bitis  TARIHI' },
      { index: 5, property: null, name: 'No' },
      { index: 6, property: null, name: 'Oluşturan' },
      { index: 7, property: null, name: 'Bilinmeyen' },
      // A property is filled by one column only: the first that matches.
      { index: 8, property: null, name: 'Durum' },
    ]);
    // No title column: -1.
    expect(csvImportPlan(['Durum'], target).title).toBe(-1);
  });

  it('textToMarkdown escapes "# not a heading" and keeps empty lines', () => {
    const text = '# not a heading\n\n- not a list\r\n1. not a number\n  indented *star* [x]\n';
    const md = textToMarkdown(text);
    expect(md.split('\n')[0]).toBe(escapeText('# not a heading'));
    expect(md.split('\n')[1]).toBe('<empty-block/>');
    const blocks = markdownToBlocks(md, () => crypto.randomUUID());
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'paragraph', 'paragraph', 'paragraph']);
    const texts = blocks.map((b) => (b.content as { text: string }[]).map((c) => c.text).join(''));
    expect(texts).toEqual(['# not a heading', '', '- not a list', '1. not a number', '  indented *star* [x]']);
    expect(textToMarkdown('')).toBe('');
  });
});

describe('readCsv', () => {
  it('sniffs ; and tab delimiters, strips a BOM, keeps quoted newlines', () => {
    expect(readCsv('﻿Ad;Not\r\nA;"çok\r\nsatır"\r\nB;"a;b"\r\n')).toEqual({ header: ['Ad', 'Not'], rows: [['A', 'çok\r\nsatır'], ['B', 'a;b']], delimiter: ';', lines: [2, 4], wide: [] });
    expect(readCsv('Ad\tNot\nA\t"x ""tırnak"""\n')).toEqual({ header: ['Ad', 'Not'], rows: [['A', 'x "tırnak"']], delimiter: '\t', lines: [2], wide: [] });
    // Commas inside quotes in the header do not count as delimiters.
    expect(readCsv('"a,b";c;d\n1;2;3').delimiter).toBe(';');
  });

  it('rows are padded or cut to the header width (a cut row is listed); blank lines are skipped and counted', () => {
    const read = readCsv('a,b,c\n1\n\n1,2,3,4\n');
    expect(read.rows).toEqual([
      ['1', '', ''],
      ['1', '2', '3'],
    ]);
    expect(read.wide).toEqual([1]);
    expect(read.lines).toEqual([2, 4]);
    expect(readCsv('')).toEqual({ header: [], rows: [], delimiter: ',', lines: [], wide: [] });
  });

  it('a line holding only "" is a row with one empty cell (review m1)', () => {
    expect(readCsv('a\n""\nb').rows).toEqual([[''], ['b']]);
    expect(readCsv('a\n""').rows).toEqual([['']]);
  });
});
