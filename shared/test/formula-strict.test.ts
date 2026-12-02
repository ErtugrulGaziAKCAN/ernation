import { describe, expect, it } from 'vitest';
import { strictFormulaCheck, type Schema } from '../src';

// Plan 8 F14: the strict check names what a formula would show as a cell error, by construct.

const schema: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'n', name: 'Not', type: 'rich_text', config: {} },
    { id: 'k', name: 'Kaç', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
  ],
  sub_items: null,
};
const env = { db: 'db', schemas: new Map([['db', schema]]) };

describe('strictFormulaCheck', () => {
  it('passes what ErNation runs and names each construct it cannot', () => {
    expect(strictFormulaCheck('if(prop("Kaç") > 2, prop("Ad"), "az")', env)).toEqual({ ok: true });
    expect(strictFormulaCheck('prop("Kaç") +', env)).toEqual({ ok: false, construct: 'syntax' });
    expect(strictFormulaCheck('< 3', env)).toEqual({ ok: false, construct: 'syntax' });
    expect(strictFormulaCheck('1 < prop("Kaç") < 3', env)).toEqual({ ok: false, construct: 'chained_comparison' });
    expect(strictFormulaCheck('(1 < prop("Kaç")) == true', env)).toEqual({ ok: true });
    expect(strictFormulaCheck('frobnicate(1)', env)).toEqual({ ok: false, construct: 'unknown_function' });
    expect(strictFormulaCheck('prop("Yok")', env)).toEqual({ ok: false, construct: 'unknown_property' });
    expect(strictFormulaCheck('prop("Kaç") + true', env)).toEqual({ ok: false, construct: 'type' });
    expect(strictFormulaCheck('test(prop("Not"), "(a)\\\\1")', env)).toEqual({ ok: false, construct: 'regex_unsupported' });
    expect(strictFormulaCheck('test(prop("Not"), "(?=a)b")', env)).toEqual({ ok: false, construct: 'regex_unsupported' });
    expect(strictFormulaCheck('test(prop("Not"), "^a+$")', env)).toEqual({ ok: true });
  });
});
