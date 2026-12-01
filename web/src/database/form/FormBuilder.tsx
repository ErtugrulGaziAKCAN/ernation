import { defaultForm, isWritable, MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, type FormQuestion, type FormSettings, type FullView, type PropertyDef, type Schema, type ViewOp } from '@ernation/shared';
import { Eye, GripVertical, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { currentPlatform } from '../../editor/shortcuts';
import { errorText, useT } from '../../i18n';
import { MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import { TYPE_ICONS } from '../AddProperty';
import type { CellCtx } from '../cells';
import type { DbStore } from '../db-store';
import { reorder } from '../views/PropertiesPanel';
import { reorderKeys, reorderStep } from '../views/ViewTabs';
import { FormFill } from './FormFill';
import './form.css';

// The form view (Plan 5 Task 8). With `edit` on the database: the builder (title, description, a
// card per question with its label, description, "Zorunlu" and its "Şu durumda göster…" condition
// on an earlier choice question; "Soru ekle" from the properties not asked yet; drag, or ⌘⇧↑/↓ on
// the handle, to reorder; the submit button's text and the confirmation) and "Önizle", which shows
// the form as people fill it. Everyone else (viewers and `edit_content` included) sees only the form
// to fill (FormFill). Each change is one `update` of the view through the store (updateViews),
// texts when their field is left.

/** Properties whose answer a condition can read (the shared model's CHOICE_TYPES). */
const CHOICE = new Set(['select', 'status', 'multi_select', 'checkbox']);

/** A question asking `property`, nothing set. */
const newQuestion = (property: string): FormQuestion => ({ property, label: null, description: null, required: false, show_if: null });

/** The questions with every condition that no longer reads an earlier question dropped (after a move or a delete). */
export function keepConditions(questions: FormQuestion[]): FormQuestion[] {
  const before = new Set<string>();
  return questions.map((q) => {
    const ok = !q.show_if || before.has(q.show_if.property);
    before.add(q.property);
    return ok ? q : { ...q, show_if: null };
  });
}

/** The questions in their new order once `dragged` lands on `target`'s `side`, conditions kept valid. */
export function moveQuestion(questions: FormQuestion[], dragged: string, target: string, side: 'before' | 'after'): FormQuestion[] {
  const byId = new Map(questions.map((q) => [q.property, q]));
  return keepConditions(reorder(questions.map((q) => q.property), dragged, target, side).map((id) => byId.get(id)!));
}

/** The questions without `property`'s, and without conditions that read it. */
export const removeQuestion = (questions: FormQuestion[], property: string): FormQuestion[] =>
  questions.filter((q) => q.property !== property).map((q) => (q.show_if?.property === property ? { ...q, show_if: null } : q));

/** The choice questions before `property`'s, which its condition may read. */
export function conditionSources(questions: FormQuestion[], property: string, props: ReadonlyMap<string, PropertyDef>): FormQuestion[] {
  const at = questions.findIndex((q) => q.property === property);
  return questions.slice(0, Math.max(0, at)).filter((q) => CHOICE.has(props.get(q.property)?.type ?? ''));
}

/** The answers a condition lists for a choice property: its options, or a checkbox's ticked and unticked. */
function answerChoices(prop: PropertyDef, m: ReturnType<typeof useT>): { id: string; name: string }[] {
  if (prop.type === 'checkbox') return [{ id: 'true', name: m.database.chart.checked }, { id: 'false', name: m.database.chart.unchecked }];
  if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') return prop.config.options.map((o) => ({ id: o.id, name: o.name }));
  return [];
}

export function FormView(props: { store: DbStore; view: FullView; schema: Schema; canEdit: boolean; canAddOptions: boolean; ctx: CellCtx }) {
  const m = useT();
  const mf = m.database.form;
  const { view, schema } = props;
  const form = view.form ?? defaultForm(schema);
  const [preview, setPreview] = useState(false);
  const fill = <FormFill key={view.id} dbId={props.store.dbId} viewId={view.id} form={form} schema={schema} ctx={props.ctx} canAddOptions={props.canAddOptions} />;
  if (!props.canEdit) return <div className="form-view">{fill}</div>;
  const save = (next: FormSettings) => {
    const ops: ViewOp[] = [{ op: 'update', id: view.id, patch: { form: next } }];
    props.store.updateViews(ops).catch((e: unknown) => toast(errorText(e)));
  };
  return (
    <div className="form-view">
      <div className="form-bar">
        <button type="button" className="secondary-button form-mode" aria-pressed={preview} data-testid="form-preview" onClick={() => setPreview(!preview)}>
          {preview ? <Pencil size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
          {preview ? mf.edit : mf.preview}
        </button>
      </div>
      {preview ? fill : <FormBuilder form={form} schema={schema} onChange={save} />}
    </div>
  );
}

const DRAG_TYPE = 'application/x-ernation-question';

/** A text setting saved when its field is left (Enter leaves a one-line field); named by `label`, or by the `<label>` of `id`. */
function TextSetting(props: {
  value: string;
  onSave(v: string): void;
  id?: string;
  label?: string;
  placeholder: string;
  className?: string;
  multiline?: boolean;
  testId?: string;
  max?: number;
}) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  const commit = () => {
    if (text !== props.value) props.onSave(text);
  };
  const common = {
    id: props.id,
    className: props.className ?? 'text-input',
    value: text,
    'aria-label': props.id ? undefined : props.label,
    placeholder: props.placeholder,
    maxLength: props.max,
    'data-testid': props.testId,
    onBlur: commit,
  };
  return props.multiline ? (
    <textarea {...common} rows={2} onChange={(e) => setText(e.currentTarget.value)} />
  ) : (
    <input
      {...common}
      type="text"
      onChange={(e) => setText(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export function FormBuilder(props: { form: FormSettings; schema: Schema; onChange(next: FormSettings): void }) {
  const m = useT();
  const mf = m.database.form;
  const id = useId();
  const { form, schema } = props;
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const questions = form.questions.filter((q) => byId.has(q.property));
  const unused = schema.properties.filter((p) => isWritable(p) && !questions.some((q) => q.property === p.id));
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [condition, setCondition] = useState<{ property: string; anchor: HTMLElement } | null>(null);
  const set = (patch: Partial<FormSettings>) => props.onChange({ ...form, ...patch });
  const setQuestions = (next: FormQuestion[]) => set({ questions: next });
  const update = (property: string, patch: Partial<FormQuestion>) => setQuestions(questions.map((q) => (q.property === property ? { ...q, ...patch } : q)));

  // Dragging a question by its handle; the keyboard moves it with ⌘⇧↑/↓ (Ctrl+Shift elsewhere).
  const dragged = useRef<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const refocus = useRef<{ id: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || questions.findIndex((q) => q.property === r.id) !== r.at) return;
    refocus.current = null;
    list.current?.querySelector<HTMLElement>(`[data-question="${CSS.escape(r.id)}"] [data-testid="form-question-handle"]`)?.focus();
  });
  const sideOf = (e: DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2 ? 'before' : 'after';
  };
  const onHandleKey = (e: KeyboardEvent<HTMLElement>, property: string) => {
    const step = reorderStep(e, currentPlatform(), 'ArrowUp', 'ArrowDown');
    if (step === 0) return;
    e.preventDefault();
    const i = questions.findIndex((q) => q.property === property);
    const other = questions[i + step];
    if (!other) return;
    const next = moveQuestion(questions, property, other.property, step < 0 ? 'before' : 'after');
    refocus.current = { id: property, at: next.findIndex((q) => q.property === property) };
    setQuestions(next);
  };

  const open = condition ? questions.find((q) => q.property === condition.property) : undefined;
  const sources = open ? conditionSources(questions, open.property, byId) : [];

  return (
    <div className="form-builder" data-testid="form-builder">
      <div className="form-head">
        <TextSetting className="form-title-input" value={form.title} label={mf.title} placeholder={mf.title} max={MAX_NAME_CHARS} testId="form-title" onSave={(title) => set({ title: title.trim() })} />
        <TextSetting
          className="form-description-input"
          value={form.description}
          label={mf.addDescription}
          placeholder={mf.addDescription}
          multiline
          max={MAX_DESCRIPTION_CHARS}
          testId="form-description"
          onSave={(description) => set({ description: description.trim() })}
        />
      </div>
      {questions.length === 0 && <p className="db-empty-note">{mf.noQuestions}</p>}
      <ol className="form-cards" ref={list}>
        {questions.map((q) => {
          const prop = byId.get(q.property)!;
          const Icon = TYPE_ICONS[prop.type];
          const name = q.label ?? prop.name;
          const on = q.show_if ? byId.get(q.show_if.property) : undefined;
          const canCondition = conditionSources(questions, q.property, byId).length > 0;
          return (
            <li
              key={q.property}
              className={`form-card${drop?.id === q.property ? ` drop-${drop.side}` : ''}`}
              data-testid="form-builder-question"
              data-question={q.property}
              onDragOver={(e) => {
                if (!dragged.current || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const side = sideOf(e);
                if (drop?.id !== q.property || drop.side !== side) setDrop({ id: q.property, side });
              }}
              onDragLeave={() => setDrop((d) => (d?.id === q.property ? null : d))}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragged.current;
                const side = sideOf(e);
                dragged.current = null;
                setDrop(null);
                if (!from || from === q.property) return;
                const next = moveQuestion(questions, from, q.property, side);
                if (next.map((x) => x.property).join() !== questions.map((x) => x.property).join()) setQuestions(next);
              }}
            >
              <div className="form-card-head">
                <button
                  type="button"
                  className="form-handle"
                  draggable
                  aria-label={mf.moveQuestion(name)}
                  title={mf.moveQuestion(name)}
                  aria-keyshortcuts={reorderKeys(currentPlatform(), 'ArrowUp', 'ArrowDown')}
                  data-testid="form-question-handle"
                  onKeyDown={(e) => onHandleKey(e, q.property)}
                  onDragStart={(e) => {
                    dragged.current = q.property;
                    e.dataTransfer.setData(DRAG_TYPE, q.property);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => {
                    dragged.current = null;
                    setDrop(null);
                  }}
                >
                  <GripVertical size={14} aria-hidden />
                </button>
                <span className="form-card-prop">
                  <Icon size={14} aria-hidden />
                  <span>{prop.name}</span>
                </span>
                <label className="form-required-toggle">
                  <span aria-hidden>{mf.required}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={mf.requiredFor(prop.name)}
                    checked={q.required}
                    data-testid="form-required"
                    onChange={(e) => update(q.property, { required: e.currentTarget.checked })}
                  />
                </label>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={mf.deleteQuestion(name)}
                  title={mf.deleteQuestion(name)}
                  data-testid="form-question-delete"
                  onClick={() => setQuestions(removeQuestion(questions, q.property))}
                >
                  <Trash2 size={16} aria-hidden />
                </button>
              </div>
              <TextSetting
                className="form-label-input"
                value={q.label ?? ''}
                label={mf.questionFor(prop.name)}
                placeholder={prop.name}
                max={MAX_NAME_CHARS}
                testId="form-question-label"
                onSave={(label) => update(q.property, { label: label.trim() || null })}
              />
              <TextSetting
                className="form-question-description-input"
                value={q.description ?? ''}
                label={mf.questionDescriptionFor(prop.name)}
                placeholder={mf.addDescription}
                max={MAX_DESCRIPTION_CHARS}
                testId="form-question-description"
                onSave={(description) => update(q.property, { description: description.trim() || null })}
              />
              <div className="form-card-foot">
                {/* A condition listing no answer is none (the server prunes it, re-review N1). */}
                {q.show_if && q.show_if.any_of.length > 0 && on ? (
                  <>
                    <button type="button" className="form-condition" data-testid="form-condition" onClick={(e) => setCondition({ property: q.property, anchor: e.currentTarget })}>
                      {mf.condition(
                        questions.find((x) => x.property === on.id)?.label ?? on.name,
                        answerChoices(on, m).filter((a) => q.show_if!.any_of.includes(a.id)).map((a) => a.name).join(', ') || '—',
                      )}
                    </button>
                    <button type="button" className="icon-button" aria-label={mf.removeConditionFor(prop.name)} title={mf.removeConditionFor(prop.name)} onClick={() => update(q.property, { show_if: null })}>
                      <X size={14} aria-hidden />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="link-button form-show-when"
                    disabled={!canCondition}
                    title={canCondition ? undefined : mf.noChoice}
                    data-testid="form-show-when"
                    onClick={(e) => setCondition({ property: q.property, anchor: e.currentTarget })}
                  >
                    {mf.showWhen}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <button type="button" className="secondary-button form-add" disabled={unused.length === 0} data-testid="form-add-question" onClick={(e) => setAdding(adding ? null : e.currentTarget)}>
        <Plus size={16} aria-hidden />
        {mf.addQuestion}
      </button>
      {adding && (
        <Popover anchor={adding} onClose={() => setAdding(null)} role="menu" label={mf.addQuestion} width={260}>
          {unused.map((p) => {
            const Icon = TYPE_ICONS[p.type];
            return (
              <MenuItem
                key={p.id}
                icon={<Icon size={16} />}
                label={p.name}
                onSelect={() => {
                  setAdding(null);
                  setQuestions([...questions, newQuestion(p.id)]);
                }}
              />
            );
          })}
        </Popover>
      )}
      <div className="form-settings">
        <label className="db-setting" htmlFor={`${id}-submit`}>
          <span className="field-label">{mf.submitLabel}</span>
          <TextSetting id={`${id}-submit`} value={form.submit_label ?? ''} placeholder={mf.submit} max={MAX_NAME_CHARS} testId="form-submit-label" onSave={(v) => set({ submit_label: v.trim() || null })} />
        </label>
        <label className="db-setting" htmlFor={`${id}-confirmation`}>
          <span className="field-label">{mf.confirmation}</span>
          <TextSetting
            id={`${id}-confirmation`}
            value={form.confirmation ?? ''}
            placeholder={mf.submitted}
            multiline
            max={MAX_DESCRIPTION_CHARS}
            testId="form-confirmation"
            onSave={(v) => set({ confirmation: v.trim() || null })}
          />
        </label>
      </div>
      {condition && open && (
        <ConditionMenu
          anchor={condition.anchor}
          question={open}
          sources={sources}
          props={byId}
          onChange={(show_if) => update(open.property, { show_if })}
          onClose={() => setCondition(null)}
        />
      )}
    </div>
  );
}

/**
 * "Şu durumda göster…" of a question: the earlier choice question it reads and the answers that
 * show it. Choosing the question saves nothing; the first answer ticked saves the condition, and
 * unticking the last removes it, so no condition ever lists no answer (review M1).
 */
function ConditionMenu(props: {
  anchor: HTMLElement;
  question: FormQuestion;
  sources: FormQuestion[];
  props: ReadonlyMap<string, PropertyDef>;
  onChange(show_if: FormQuestion['show_if']): void;
  onClose(): void;
}) {
  const m = useT();
  const mf = m.database.form;
  const id = useId();
  const saved = props.question.show_if;
  const [on, setOn] = useState(saved?.property ?? '');
  const source = on ? props.props.get(on) : undefined;
  const chosen = saved && saved.property === on ? saved.any_of : [];
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={mf.showWhen} width={280} className="db-popover form-condition-menu">
      <div className="db-settings" data-testid="form-condition-menu">
        <label className="db-setting" htmlFor={`${id}-on`}>
          <span className="field-label">{mf.question}</span>
          <select
            id={`${id}-on`}
            className="text-input"
            value={on}
            data-testid="form-condition-question"
            onChange={(e) => {
              const next = e.currentTarget.value;
              setOn(next);
              if (!next && saved) props.onChange(null);
            }}
          >
            <option value="">—</option>
            {props.sources.map((s) => (
              <option key={s.property} value={s.property}>
                {s.label ?? props.props.get(s.property)!.name}
              </option>
            ))}
          </select>
        </label>
        {source && (
          <fieldset className="form-condition-answers">
            <legend className="field-label">{mf.anyOf}</legend>
            {answerChoices(source, m).map((a) => (
              <label key={a.id} className="db-toggle">
                <span>{a.name}</span>
                <input
                  type="checkbox"
                  checked={chosen.includes(a.id)}
                  data-testid="form-condition-answer"
                  onChange={(e) => {
                    const rest = chosen.filter((x) => x !== a.id);
                    const any = e.currentTarget.checked ? [...rest, a.id] : rest;
                    props.onChange(any.length ? { property: on, any_of: any } : null);
                  }}
                />
              </label>
            ))}
          </fieldset>
        )}
        {saved && (
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              props.onChange(null);
              props.onClose();
            }}
          >
            <span className="menu-icon">
              <X size={16} />
            </span>
            <span className="menu-label">{mf.removeCondition}</span>
          </button>
        )}
      </div>
    </Popover>
  );
}
