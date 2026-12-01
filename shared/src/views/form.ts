// A form view's answers (spec §7, Plan 5 Task 8): which questions show for the answers so far, and
// the check of a submission before the Workspace DO writes it as a new row (worker forms.ts). The
// browser (FormFill) and the Worker run the same rules.
import { clip } from '../database/schema';
import { MAX_NAME_CHARS, type Schema } from '../database/types';
import { normalizeValue, type ValueCtx } from '../database/values';
import type { FormQuestion, FormSettings } from './types';

/** An answer as the keys a show_if lists: a select or status option id, any multi_select id, or a checkbox's "true"/"false". */
function choiceKeys(answer: unknown): string[] {
  if (typeof answer === 'boolean') return [String(answer)];
  if (typeof answer === 'string') return [answer];
  if (Array.isArray(answer)) return answer.filter((x): x is string => typeof x === 'string');
  return [];
}

/**
 * The questions shown for `answers` (property id → answer), in the form's order: a question with
 * `show_if` shows when the earlier question it reads is shown and its answer is one of `any_of`.
 * A hidden question's answer counts for nothing, so a question reading it stays hidden too.
 */
export function visibleQuestions(form: FormSettings, answers: Record<string, unknown>): FormQuestion[] {
  const out: FormQuestion[] = [];
  const shown = new Set<string>();
  for (const q of form.questions) {
    if (q.show_if) {
      const { property, any_of } = q.show_if;
      if (!shown.has(property) || !choiceKeys(answers[property]).some((k) => any_of.includes(k))) continue;
    }
    out.push(q);
    shown.add(q.property);
  }
  return out;
}

export type FormCheck =
  | { ok: true; values: Record<string, unknown>; title: string }
  | { ok: false; code: 'form_required' | 'invalid_property_value' | 'form_unknown_question'; params?: { property: string } };

/**
 * A submission's answers (property id → value in the stored shapes; 'title' is the row's title),
 * checked against the form. A key that is no question → form_unknown_question; the answers of
 * hidden questions are dropped; each visible answer must be a valid value (normalizeValue) and a
 * required one must not be empty (no value, an empty text or an unticked checkbox) → form_required,
 * named by the question's label. A select or multi_select answer may name a new option only with
 * `canAddOptions` (`edit_content` or more, F11), and a person must be one `ctx.isUser` accepts (the
 * answerer's listable set, P4-R65/66): anything else → invalid_property_value, as is an unknown
 * status option. `values`: the visible non-empty answers as given (the row write normalizes them
 * again and adds new options); `title`: the normalized title ('' when unanswered).
 */
export function checkFormAnswers(form: FormSettings, schema: Schema, answers: Record<string, unknown>, ctx: ValueCtx & { canAddOptions: boolean }): FormCheck {
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  const asked = new Set(form.questions.map((q) => q.property));
  for (const key of Object.keys(answers)) {
    if (!asked.has(key) || !props.has(key)) return { ok: false, code: 'form_unknown_question', params: { property: props.get(key)?.name ?? clip(key, MAX_NAME_CHARS) } };
  }
  const values: Record<string, unknown> = {};
  let title = '';
  for (const q of visibleQuestions(form, answers)) {
    const prop = props.get(q.property);
    if (!prop) continue;
    const raw = answers[q.property];
    const r = normalizeValue(prop, raw, ctx);
    if (!r.ok || (r.newOptions?.length && !ctx.canAddOptions)) return { ok: false, code: 'invalid_property_value', params: { property: prop.name } };
    if (r.value === null || r.value === '' || r.value === false) {
      if (q.required) return { ok: false, code: 'form_required', params: { property: q.label ?? prop.name } };
      continue;
    }
    if (prop.type === 'title') title = r.value as string;
    else values[prop.id] = raw;
  }
  return { ok: true, values, title };
}
