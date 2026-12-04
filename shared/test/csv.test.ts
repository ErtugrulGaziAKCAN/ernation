import { describe, expect, it } from 'vitest';
import { parseCsv, toCsv } from '../src/io';

describe('csv', () => {
  it('round-trips quotes, commas, CR LF and Turkish text', () => {
    const rows = [
      ['Ad', 'Not', 'Şehir'],
      ['Ayşe "Ayş" Öztürk', 'bir, iki\r\nüç', 'İstanbul'],
      ['', ' baştaki boşluk', 'sondaki boşluk '],
      ['satır\nsonu', 'çift "" tırnak', 'ğüşıöç'],
    ];
    const text = toCsv(rows);
    expect(text.endsWith('\r\n')).toBe(true);
    expect(text.split('\r\n')[0]).toBe('Ad,Not,Şehir');
    expect(text).toContain('"Ayşe ""Ayş"" Öztürk"');
    expect(text).toContain('" baştaki boşluk"');
    const back = parseCsv(text);
    expect(back.delimiter).toBe(',');
    expect(back.header).toEqual(rows[0]);
    expect(back.rows).toEqual(rows.slice(1));
    expect(toCsv([['a']], { bom: true })).toBe('﻿a\r\n');
  });

  it('sniffs ; and tab delimiters, strips a BOM, keeps quoted newlines', () => {
    const semi = parseCsv('﻿Ad;Puan;"Not; uzun"\r\nAli;3,5;"iki\nsatır"\r\nVeli;4\r\n');
    expect(semi.delimiter).toBe(';');
    expect(semi.header).toEqual(['Ad', 'Puan', 'Not; uzun']);
    // Padded to the header's width; a longer row is cut.
    expect(semi.rows).toEqual([['Ali', '3,5', 'iki\nsatır'], ['Veli', '4', '']]);
    const tab = parseCsv('a\tb\n1\t2\t3\n');
    expect(tab.delimiter).toBe('\t');
    expect(tab.header).toEqual(['a', 'b']);
    expect(tab.rows).toEqual([['1', '2']]);
    // A comma inside quotes does not count when sniffing.
    expect(parseCsv('"x,y";z\n').delimiter).toBe(';');
    expect(parseCsv('')).toEqual({ header: [], rows: [], delimiter: ',' });
  });

  it('cells starting with = are prefixed with \' on export', () => {
    const text = toCsv([['=1+2', '+90 555', '-5', '@SUM(A1)', '\tx', '\ry', 'a=b']]);
    expect(parseCsv(text).header).toEqual(["'=1+2", "'+90 555", '-5', "'@SUM(A1)", "'\tx", "'\ry", 'a=b']);
    // Plain numbers keep their sign (review M1); anything else after a sign is guarded.
    expect(parseCsv(toCsv([['-5', '+3', '-1.234,5', '12%', '-1+2', '-A1']])).header).toEqual(['-5', '+3', '-1.234,5', '12%', "'-1+2", "'-A1"]);
  });

  it('blank lines are no records; a quoted empty field is one (review M10)', () => {
    expect(parseCsv('a,b\r\n1,2\r\n\r\n3,4\n\n').rows).toEqual([['1', '2'], ['3', '4']]);
    expect(parseCsv('a\n""\n\nb\n').rows).toEqual([[''], ['b']]);
  });
});
