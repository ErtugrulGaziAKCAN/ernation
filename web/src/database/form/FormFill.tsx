import { normalizeValue, visibleQuestions, type FormQuestion, type FormSettings, type Option, type PropertyDef, type Schema } from '@ernation/shared';
import { useId, useRef, useState } from 'react';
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
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const shown = visibleQuestions(form, answers).flatMap((q) => {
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
  const focusQuestion = (prop: string) => root.current?.querySelector<HTMLElement>(`[data-question="${CSS.escape(prop)}"] button, [data-question="${CSS.escape(prop)}"] input`)?.focus();

  const submit = async () => {
    const now = latest.current;
    const visible = visibleQuestions(form, now).flatMap((q) => {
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
      // A question the server found missing (the form changed meanwhile) is marked like ours.
      const named = e instanceof ApiError && e.code === 'form_required' ? visible.find(({ q, prop }) => labelOf(q, prop) === e.params?.property) : undefined;
      if (named) {
        setErrors({ [named.q.property]: mf.requiredError });
        focusQuestion(named.q.property);
      } else toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const again = () => {
    setAnswers(startAnswers(form, schema));
    setErrors({});
    setDone(false);
  };

  if (done) {
    return (
      <div className="form-fill" data-testid="form-fill">
        <div className="form-done" role="status" data-testid="form-done">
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
        return (
          <div
            key={q.property}
            className={`form-question${error ? ' invalid' : ''}`}
            role="group"
            aria-labelledby={`${id}-${q.property}`}
            aria-describedby={error ? `${id}-${q.property}-error` : undefined}
            data-testid="form-question"
            data-question={q.property}
          >
            <div className="form-question-head">
              <span className="form-question-label" id={`${id}-${q.property}`}>
                {label}
              </span>
              {q.required && <span className="form-required">{mf.required}</span>}
            </div>
            {q.description && <p className="form-question-description">{q.description}</p>}
            <div className="form-answer">{editor(prop, row, label)}</div>
            {error && (
              <p className="form-error" id={`${id}-${q.property}-error`} data-testid="form-question-error">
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
