import { normalizeValue, visibleQuestions, type FormQuestion, type FormSettings, type Option, type PropertyDef, type Schema } from '@ernation/shared';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, type DbRow } from '../../api';
import { errorText, useT } from '../../i18n';
import { toast } from '../../ui/toast';
import { cellView, type CellCtx } from '../cells';
import { FilesCell } from '../cells/FilesCell';
import { PropertyCell } from '../cells/PropertyCell';
import { SelectCell } from '../cells/SelectCell';
import './form.css';

// The form people fill (Plan 5 Task 8): the form's title and description, then its questions as
// they show for the answers so far (shared `visibleQuestions`: a question with a condition appears
// once an earlier choice is one of its answers), each answered with the table's own cell editor.
// "Gönder" checks the required questions here first ("Bu soru zorunlu."), then sends only the
// visible answers (POST …/forms/:viewId/responses, which answers with the new row's id alone);
// then the confirmation and "Başka bir yanıt gönder". Below `edit_content` (`canAddOptions`
// false) a choice picks existing options only (F11); a files answer takes links only (its row
// does not exist yet to hold an upload).

type Answers = Record<string, unknown>;

/** A new option an answer names (`{ name }`), shown as an option of its own until the row is made. */
const PENDING = 'form-new:';
const isPending = (x: unknown): x is { name: string } => typeof x === 'object' && x !== null && typeof (x as { name?: unknown }).name === 'string';

/** A choice property with its answer's new names as options, and the answer with their ids (what the cell shows and edits). */
function shownChoice(prop: Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>, value: unknown) {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const pending: Option[] = items.filter(isPending).map((x) => ({ id: PENDING + x.name, name: x.name, color: 'default' }));
  const ids = items.map((x) => (isPending(x) ? PENDING + x.name : x));
  const shown = { ...prop, config: { ...prop.config, options: [...prop.config.options, ...pending] } } as typeof prop;
  return { prop: shown, value: Array.isArray(value) ? ids : (ids[0] ?? null) };
}
/** The answer a choice cell wrote, its new names back as `{ name }`. */
const fromShown = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(fromShown) : typeof v === 'string' && v.startsWith(PENDING) ? { name: v.slice(PENDING.length) } : v;

/** Whether an answer is empty as the server reads it: no value, an empty text or an unticked checkbox. */
export function emptyAnswer(prop: PropertyDef, value: unknown): boolean {
  const r = normalizeValue(prop, value, { newId: () => 'x', isUser: () => true });
  return !r.ok || r.value === null || r.value === '' || r.value === false;
}

/** The answers a form starts with: unticked checkboxes (a condition may read "false"). */
const startAnswers = (form: FormSettings, schema: Schema): Answers =>
  Object.fromEntries(form.questions.filter((q) => schema.properties.find((p) => p.id === q.property)?.type === 'checkbox').map((q) => [q.property, false]));

export function FormFill(props: { dbId: string; viewId: string; form: FormSettings; schema: Schema; ctx: CellCtx; canAddOptions: boolean }) {
  const m = useT();
  const mf = m.database.form;
  const { form, schema } = props;
  const id = useId();
  const [answers, setAnswers] = useState<Answers>(() => startAnswers(form, schema));
  // The latest answers (a text field's blur writes just before the button's click).
  const latest = useRef(answers);
  latest.current = answers;
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  /** After "Başka bir yanıt gönder": focus goes to the first question once it is drawn (review M2). */
  const focusFirst = useRef(false);
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const shown = visibleQuestions(form, answers, schema).flatMap((q) => {
    const prop = byId.get(q.property);
    return prop ? [{ q, prop }] : [];
  });
  const labelOf = (q: FormQuestion, prop: PropertyDef) => q.label ?? prop.name;

  const write = (prop: string, value: unknown) => {
    setAnswers((a) => ({ ...a, [prop]: value }));
    setErrors((e) => {
      if (!(prop in e)) return e;
      const { [prop]: _, ...rest } = e;
      return rest;
    });
  };
  /** The question whose control takes the focus once its error is drawn and described (review M2). */
  const focusAfter = useRef<string | null>(null);
  const focusQuestion = (prop: string) => {
    focusAfter.current = prop;
  };

  const submit = async () => {
    const now = latest.current;
    const visible = visibleQuestions(form, now, schema).flatMap((q) => {
      const prop = byId.get(q.property);
      return prop ? [{ q, prop }] : [];
    });
    const missing = Object.fromEntries(visible.filter(({ q, prop }) => q.required && emptyAnswer(prop, now[q.property])).map(({ q }) => [q.property, mf.requiredError]));
    setErrors(missing);
    const first = visible.find(({ q }) => q.property in missing);
    if (first) return focusQuestion(first.q.property);
    const sent = Object.fromEntries(visible.flatMap(({ q }) => (now[q.property] === undefined ? [] : [[q.property, now[q.property]]])));
    setBusy(true);
    try {
      await api.submitForm(props.dbId, props.viewId, sent);
      setDone(true);
    } catch (e) {
      // A refusal that names a visible question (missing since the form changed, or a value it
      // refuses) is shown on that question, preferring an empty one among same-named; else a toast (review M4).
      const named = e instanceof ApiError && (e.code === 'form_required' || e.code === 'invalid_property_value') ? e.params?.property : undefined;
      const matches = typeof named === 'string' ? visible.filter(({ q, prop }) => labelOf(q, prop) === named || prop.name === named) : [];
      const target = matches.find(({ q, prop }) => emptyAnswer(prop, now[q.property])) ?? matches[0];
      if (target) {
        setErrors({ [target.q.property]: (e as ApiError).code === 'form_required' ? mf.requiredError : errorText(e) });
        focusQuestion(target.q.property);
      } else toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const again = () => {
    setAnswers(startAnswers(form, schema));
    setErrors({});
    focusFirst.current = true;
    setDone(false);
  };
  // The confirmation takes the focus of the button that went away (review M2).
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);
  /**
   * Each answer's control carries its question's notes: "Zorunlu" and the error (aria-describedby,
   * aria-invalid on a field), however the cell editor draws it (review M2). Also on focus, for a
   * text cell's field that appears after this render.
   */
  const describe = (box: HTMLElement) => {
    const ids = box.dataset.describedby ?? '';
    const invalid = box.dataset.invalid === 'true';
    for (const el of box.querySelectorAll<HTMLElement>('button, input, textarea, [role="combobox"]')) {
      if (ids) el.setAttribute('aria-describedby', ids);
      else el.removeAttribute('aria-describedby');
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (invalid) el.setAttribute('aria-invalid', 'true');
        else el.removeAttribute('aria-invalid');
      }
    }
  };
  useLayoutEffect(() => {
    root.current?.querySelectorAll<HTMLElement>('.form-answer').forEach(describe);
    const box = root.current;
    if (focusFirst.current && box) {
      focusFirst.current = false;
      box.querySelector<HTMLElement>('.form-answer button, .form-answer input')?.focus();
    }
    const prop = focusAfter.current;
    if (prop !== null && box) {
      focusAfter.current = null;
      box.querySelector<HTMLElement>(`[data-question="${CSS.escape(prop)}"] .form-answer button, [data-question="${CSS.escape(prop)}"] .form-answer input`)?.focus();
    }
  });

  if (done) {
    return (
      <div className="form-fill" data-testid="form-fill">
        <div className="form-done" role="status" tabIndex={-1} ref={doneRef} data-testid="form-done">
          <p>{form.confirmation || mf.submitted}</p>
          <button type="button" className="secondary-button" data-testid="form-another" onClick={again}>
            {mf.another}
          </button>
        </div>
      </div>
    );
  }

  /** The answer's editor: the table's cell for its type. */
  const editor = (prop: PropertyDef, row: DbRow, label: string) => {
    const value = answers[prop.id];
    if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') {
      const c = shownChoice(prop, value);
      return (
        <SelectCell
          prop={c.prop}
          value={c.value}
          fixed={!props.canAddOptions}
          view={cellView(c.prop, { ...row, values: { [prop.id]: c.value } }, props.ctx)}
          place="page"
          label={label}
          onWrite={(v) => write(prop.id, fromShown(v))}
        />
      );
    }
    if (prop.type === 'files') return <FilesCell value={value} rowId={null} view={cellView(prop, row, props.ctx)} place="page" label={label} onWrite={(v) => write(prop.id, v)} />;
    return <PropertyCell prop={prop} row={row} ctx={props.ctx} place="page" editable onWrite={write} />;
  };
  const row: DbRow = {
    id: `form-${props.viewId}`, title: typeof answers.title === 'string' ? answers.title : '', icon: null, level: 'edit_content', position: '', parent_item: null,
    unique_id: null, created_at: 0, created_by: '', edited_at: 0, edited_by: '', props_edited_at: null, locked: false, values: answers,
  };

  return (
    <div className="form-fill" data-testid="form-fill" ref={root}>
      <header className="form-head">
        <h2 className="form-title">{form.title || m.untitled}</h2>
        {form.description && <p className="form-description">{form.description}</p>}
      </header>
      {shown.length === 0 && <p className="db-empty-note">{mf.noQuestions}</p>}
      {shown.map(({ q, prop }) => {
        const label = labelOf(q, prop);
        const error = errors[q.property];
        const base = `${id}-${q.property}`;
        // What the group and its control are described by: the description, "Zorunlu", the error.
        const notes = [q.description ? `${base}-desc` : '', q.required ? `${base}-req` : '', error ? `${base}-error` : ''].filter(Boolean).join(' ');
        return (
          <div
            key={q.property}
            className={`form-question${error ? ' invalid' : ''}`}
            role="group"
            aria-labelledby={base}
            aria-describedby={notes || undefined}
            data-testid="form-question"
            data-question={q.property}
          >
            <div className="form-question-head">
              <span className="form-question-label" id={base}>
                {label}
              </span>
              {q.required && (
                <span className="form-required" id={`${base}-req`}>
                  {mf.required}
                </span>
              )}
            </div>
            {q.description && (
              <p className="form-question-description" id={`${base}-desc`}>
                {q.description}
              </p>
            )}
            <div
              className="form-answer"
              data-describedby={[q.required ? `${base}-req` : '', error ? `${base}-error` : ''].filter(Boolean).join(' ')}
              data-invalid={error ? 'true' : undefined}
              onFocusCapture={(e) => describe(e.currentTarget)}
            >
              {editor(prop, row, label)}
            </div>
            {error && (
              <p className="form-error" id={`${base}-error`} data-testid="form-question-error">
                {error}
              </p>
            )}
          </div>
        );
      })}
      <div className="form-actions">
        <button type="button" className="primary-button" data-testid="form-submit" disabled={busy} onClick={() => void submit()}>
          {form.submit_label || mf.submit}
        </button>
      </div>
    </div>
  );
}
