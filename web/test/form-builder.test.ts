import { describe, expect, it } from 'vitest';
import type { FormQuestion, PropertyDef, Schema } from '@ernation/shared';
import { conditionSources, keepConditions, moveQuestion, removeQuestion } from '../src/database/form/FormBuilder';
import { emptyAnswer } from '../src/database/form/FormFill';

// The form builder's edits (Plan 5 Task 8): a condition only ever reads an earlier choice
// question, so a move or a delete that breaks that drops the condition (the server would refuse
// the form as invalid_view); and which answers count as empty for "Zorunlu".

const q = (property: string, show_if: FormQuestion['show_if'] = null): FormQuestion => ({ property, label: null, description: null, required: false, show_if });
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'durum', name: 'Durum', type: 'select', config: { options: [{ id: 'eng', name: 'Engelli', color: 'red' }] } },
    { id: 'onay', name: 'Onay', type: 'checkbox', config: {} },
    { id: 'neden', name: 'Neden?', type: 'rich_text', config: {} },
  ] as PropertyDef[],
  sub_items: null,
};
const props = new Map(SCHEMA.properties.map((p) => [p.id, p]));
const LIST = [q('title'), q('durum'), q('onay'), q('neden', { property: 'durum', any_of: ['eng'] })];

describe('form builder edits', () => {
  it('moving a question above the one its condition reads drops the condition', () => {
    const up = moveQuestion(LIST, 'neden', 'durum', 'before');
    expect(up.map((x) => x.property)).toEqual(['title', 'neden', 'durum', 'onay']);
    expect(up[1]!.show_if).toBeNull();
    // A move that keeps it after its source keeps the condition.
    const kept = moveQuestion(LIST, 'neden', 'onay', 'before');
    expect(kept.map((x) => x.property)).toEqual(['title', 'durum', 'neden', 'onay']);
    expect(kept[2]!.show_if).toEqual({ property: 'durum', any_of: ['eng'] });
  });

  it('deleting a question drops the conditions that read it', () => {
    expect(removeQuestion(LIST, 'durum')).toEqual([q('title'), q('onay'), q('neden')]);
    expect(keepConditions([q('neden', { property: 'durum', any_of: ['eng'] }), q('durum')])[0]!.show_if).toBeNull();
  });

  it('a condition reads only earlier choice questions', () => {
    expect(conditionSources(LIST, 'neden', props).map((x) => x.property)).toEqual(['durum', 'onay']);
    expect(conditionSources(LIST, 'durum', props)).toEqual([]);
  });

  it('an empty answer: none, empty text, an unticked checkbox', () => {
    const p = (id: string) => props.get(id)!;
    expect(emptyAnswer(p('durum'), undefined)).toBe(true);
    expect(emptyAnswer(p('neden'), [{ type: 'text', text: '', styles: {} }])).toBe(true);
    expect(emptyAnswer(p('onay'), false)).toBe(true);
    expect(emptyAnswer(p('onay'), true)).toBe(false);
    expect(emptyAnswer(p('title'), 'Bir')).toBe(false);
    expect(emptyAnswer(p('durum'), { name: 'Yeni' })).toBe(false);
  });
});
