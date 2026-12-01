import { describe, expect, it } from 'vitest';
import type { PropertyDef, Schema } from '../src/database';
import { checkFormAnswers, defaultView, normalizeStoredViews, normalizeView, pruneViews, visibleQuestions, type FormQuestion, type FormSettings } from '../src/views';

// The form view (Plan 5 Task 8): which questions show for the answers so far (show_if), and the
// check of a submission: only visible questions, required ones answered, options and people as
// the answerer may write them (F11, P4-R65/66).

const ME = '1b0c5a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21';
const STRANGER = '2b0c5a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21';
const PROPS: PropertyDef[] = [
  { id: 'title', name: 'Ad', type: 'title', config: {} },
  {
    id: 'durum', name: 'Durum', type: 'status',
    config: {
      options: [{ id: 'bsl', name: 'Başlanmadı', color: 'default' }, { id: 'eng', name: 'Engelli', color: 'red' }],
      groups: [{ id: 'to_do', option_ids: ['bsl'] }, { id: 'in_progress', option_ids: ['eng'] }, { id: 'complete', option_ids: [] }],
      default: 'bsl',
    },
  },
  { id: 'neden', name: 'Neden?', type: 'rich_text', config: {} },
  { id: 'etiket', name: 'Etiket', type: 'select', config: { options: [{ id: 'kirmizi', name: 'Kırmızı', color: 'red' }] } },
  { id: 'etiketler', name: 'Etiketler', type: 'multi_select', config: { options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }] } },
  { id: 'onay', name: 'Onay', type: 'checkbox', config: {} },
  { id: 'sorumlu', name: 'Sorumlu', type: 'people', config: { limit: null } },
  { id: 'sayi', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
  { id: 'formul', name: 'Formül', type: 'formula', config: { expression: '1' } },
];
const SCHEMA: Schema = { properties: PROPS, sub_items: null };

const q = (property: string, more: Partial<FormQuestion> = {}): FormQuestion => ({ property, label: null, description: null, required: false, show_if: null, ...more });
const formOf = (questions: FormQuestion[]): FormSettings => ({ title: 'Talep formu', description: '', questions, submit_label: null, confirmation: null });
const FORM = formOf([
  q('title'),
  q('durum', { required: true }),
  q('neden', { label: 'Neden engelli?', required: true, show_if: { property: 'durum', any_of: ['eng'] } }),
  q('etiket'),
  q('etiketler'),
  q('sayi', { show_if: { property: 'etiketler', any_of: ['b'] } }),
  q('onay'),
  q('sorumlu', { show_if: { property: 'onay', any_of: ['true'] } }),
]);

let n = 0;
const ctx = (canAddOptions: boolean) => ({ newId: () => `yeni${++n}`, isUser: (id: string) => id === ME, canAddOptions });
const text = (s: string) => [{ type: 'text', text: s, styles: {} }];
const shown = (answers: Record<string, unknown>) => visibleQuestions(FORM, answers).map((x) => x.property);

describe('visibleQuestions', () => {
  it('a question with show_if hides until its answer matches', () => {
    expect(shown({})).toEqual(['title', 'durum', 'etiket', 'etiketler', 'onay']);
    expect(shown({ durum: 'bsl' })).not.toContain('neden');
    expect(shown({ durum: 'eng' })).toContain('neden');
    // Any one of a multi_select's options; a checkbox by "true"/"false".
    expect(shown({ etiketler: ['a'] })).not.toContain('sayi');
    expect(shown({ etiketler: ['a', 'b'] })).toContain('sayi');
    expect(shown({ onay: false })).not.toContain('sorumlu');
    expect(shown({ onay: true })).toContain('sorumlu');
  });

  it('a question whose condition reads a hidden question stays hidden', () => {
    const chain = formOf([q('onay'), q('durum', { show_if: { property: 'onay', any_of: ['true'] } }), q('neden', { show_if: { property: 'durum', any_of: ['eng'] } })]);
    expect(visibleQuestions(chain, { onay: false, durum: 'eng' }).map((x) => x.property)).toEqual(['onay']);
    expect(visibleQuestions(chain, { onay: true, durum: 'eng' }).map((x) => x.property)).toEqual(['onay', 'durum', 'neden']);
  });
});

describe('conditions on raw and stored answers (review M1, M7)', () => {
  it('a condition with no answers listed is no condition: the question shows', () => {
    const open = formOf([q('durum'), q('neden', { show_if: { property: 'durum', any_of: [] } })]);
    expect(visibleQuestions(open, {}).map((x) => x.property)).toEqual(['durum', 'neden']);
  });

  it('an option named by name matches the condition on its id, as the row stores it', () => {
    expect(visibleQuestions(FORM, { durum: { name: 'Engelli' } }, SCHEMA).map((x) => x.property)).toContain('neden');
    expect(visibleQuestions(FORM, { etiketler: [{ name: 'B' }] }, SCHEMA).map((x) => x.property)).toContain('sayi');
    // A new name matches nothing; the server check reads the same way.
    expect(visibleQuestions(FORM, { durum: { name: 'Yeni' } }, SCHEMA).map((x) => x.property)).not.toContain('neden');
    // The server keeps the answer of a question shown that way.
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'bsl', etiketler: [{ name: 'B' }], sayi: 3 }, ctx(false))).toEqual({ ok: true, title: '', values: { durum: 'bsl', etiketler: [{ name: 'B' }], sayi: 3 } });
  });
});

describe('a condition whose options are all deleted (re-review N1)', () => {
  const view = () => ({
    ...defaultView('form', SCHEMA, { id: 'f', name: 'Form' }),
    form: { title: '', description: '', submit_label: null, confirmation: null, questions: [q('durum'), q('neden', { required: true, show_if: { property: 'durum', any_of: ['eng'] } })] },
  });
  it('pruning after the schema change clears it: the question has no condition left', () => {
    const durum = PROPS.find((p) => p.id === 'durum')! as Extract<PropertyDef, { type: 'status' }>;
    const without = { ...durum, config: { ...durum.config, options: durum.config.options.filter((o) => o.id !== 'eng'), groups: durum.config.groups.map((g) => ({ ...g, option_ids: g.option_ids.filter((x) => x !== 'eng') })) } };
    const schema: Schema = { ...SCHEMA, properties: PROPS.map((p) => (p.id === 'durum' ? without : p)) as PropertyDef[] };
    const [pruned] = pruneViews(schema, [view()], { changed: new Set(['durum']), formulaTypes: new Map() });
    expect(pruned!.form!.questions[1]!.show_if).toBeNull();
    // A stored condition listing nothing reads as none too.
    const stored = { ...view(), form: { ...view().form, questions: [q('durum'), q('neden', { show_if: { property: 'durum', any_of: [] } })] } };
    const r = normalizeView(SCHEMA, stored, new Map());
    expect(r.ok && r.view.form!.questions[1]!.show_if).toBeNull();
  });
});

describe('option names in conditions are cleaned as the row write cleans them (re-review N2)', () => {
  it('a name with spaces or another Unicode form opens the question its option does', () => {
    expect(visibleQuestions(FORM, { durum: 'bsl', etiketler: [{ name: '  B ' }] }, SCHEMA).map((x) => x.property)).toContain('sayi');
    const decomposed = formOf([q('etiket'), q('sayi', { show_if: { property: 'etiket', any_of: ['kirmizi'] } })]);
    expect(visibleQuestions(decomposed, { etiket: { name: 'Kırmızı'.normalize('NFD') } }, SCHEMA).map((x) => x.property)).toEqual(['etiket', 'sayi']);
  });
});

describe('a stored form that no longer validates (review M5)', () => {
  it('keeps only the questions that validate, never the default form', () => {
    const view = {
      ...defaultView('form', SCHEMA, { id: 'f', name: 'Form' }),
      form: {
        title: 'Talep formu', description: '', submit_label: null, confirmation: null,
        questions: [
          q('durum', { required: true }),
          { property: 'etiket', label: 42, description: null, required: false, show_if: null },
          q('neden', { show_if: { property: 'durum', any_of: ['eng'] } }),
        ],
      },
    };
    const [out] = normalizeStoredViews(SCHEMA, [view], new Map());
    expect(out!.form).toEqual({
      title: 'Talep formu', description: '', submit_label: null, confirmation: null,
      questions: [q('durum', { required: true }), q('neden', { show_if: { property: 'durum', any_of: ['eng'] } })],
    });
    // Not an object at all: no questions, not every writable property.
    const [broken] = normalizeStoredViews(SCHEMA, [{ ...view, form: 'bozuk' }], new Map());
    expect(broken!.form!.questions).toEqual([]);
  });
});

describe('checkFormAnswers', () => {
  it('a hidden required question is not required, and its answer is dropped', () => {
    const r = checkFormAnswers(FORM, SCHEMA, { title: 'Bir talep', durum: 'bsl', neden: text('gizli kalmalı') }, ctx(false));
    expect(r).toEqual({ ok: true, title: 'Bir talep', values: { durum: 'bsl' } });
  });

  it('a missing required answer → form_required {property}', () => {
    expect(checkFormAnswers(FORM, SCHEMA, { title: 'Bir talep' }, ctx(false))).toEqual({ ok: false, code: 'form_required', params: { property: 'Durum' } });
    // The question's own label names it; an empty text is no answer.
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'eng', neden: text('') }, ctx(false))).toEqual({ ok: false, code: 'form_required', params: { property: 'Neden engelli?' } });
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'eng', neden: text('Bekliyor') }, ctx(false))).toEqual({ ok: true, title: '', values: { durum: 'eng', neden: text('Bekliyor') } });
    // A required checkbox must be ticked.
    const consent = formOf([q('onay', { required: true })]);
    expect(checkFormAnswers(consent, SCHEMA, { onay: false }, ctx(false))).toEqual({ ok: false, code: 'form_required', params: { property: 'Onay' } });
    expect(checkFormAnswers(consent, SCHEMA, { onay: true }, ctx(false))).toEqual({ ok: true, title: '', values: { onay: true } });
  });

  it('an answer to a property that is not a question → form_unknown_question', () => {
    const narrow = formOf([q('title')]);
    expect(checkFormAnswers(narrow, SCHEMA, { title: 'x', sayi: 3 }, ctx(true))).toEqual({ ok: false, code: 'form_unknown_question', params: { property: 'Sayı' } });
    // A computed property, or no property at all.
    expect(checkFormAnswers(narrow, SCHEMA, { formul: 1 }, ctx(true))).toEqual({ ok: false, code: 'form_unknown_question', params: { property: 'Formül' } });
    expect(checkFormAnswers(narrow, SCHEMA, { yok: 1 }, ctx(true))).toEqual({ ok: false, code: 'form_unknown_question', params: { property: 'yok' } });
  });

  it('a new select name creates an option when canAddOptions', () => {
    const r = checkFormAnswers(FORM, SCHEMA, { durum: 'bsl', etiket: { name: 'Sarı' }, etiketler: ['a', { name: 'C' }] }, ctx(true));
    // The answers go to the row write as given: it adds the options.
    expect(r).toEqual({ ok: true, title: '', values: { durum: 'bsl', etiket: { name: 'Sarı' }, etiketler: ['a', { name: 'C' }] } });
    // Naming an existing option is not a new one.
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'bsl', etiket: { name: 'Kırmızı' } }, ctx(false))).toMatchObject({ ok: true });
  });

  it('a new select name without canAddOptions → invalid_property_value', () => {
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'bsl', etiket: { name: 'Sarı' } }, ctx(false))).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Etiket' } });
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'bsl', etiketler: ['a', { name: 'C' }] }, ctx(false))).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Etiketler' } });
    // An unknown status option reads the same.
    expect(checkFormAnswers(FORM, SCHEMA, { durum: 'nope' }, ctx(true))).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Durum' } });
  });

  it('a person outside the listable set → invalid_property_value', () => {
    const answers = (id: string) => ({ durum: 'bsl', onay: true, sorumlu: [id] });
    expect(checkFormAnswers(FORM, SCHEMA, answers(STRANGER), ctx(true))).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Sorumlu' } });
    expect(checkFormAnswers(FORM, SCHEMA, answers(ME), ctx(true))).toEqual({ ok: true, title: '', values: { durum: 'bsl', onay: true, sorumlu: [ME] } });
  });
});
