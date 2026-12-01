import {
  compileFormula,
  createTypeEnv,
  newEvalCtx,
  normalizeForSearch,
  type Compiled,
  type FormulaError,
  type FType,
  type PropertyDef,
  type Schema,
} from '@ernation/shared';
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { errorText, useT, type Messages } from '../i18n';
import { menuMove } from '../ui/menu-keys';
import { Modal } from '../ui/Modal';
import { TYPE_ICONS } from './AddProperty';
import { formulaErrorText } from './cells';
import { viewerZone } from './db-store';
import { FUNCTION_GROUPS, tokensForOverlay, wordAt, type FunctionGroup, type OverlayToken } from './formula-overlay';
import { schemasOf, useDatabases } from './RelationSettings';

// The formula editor (Plan 4 Task 11, parity §2.13): a <textarea> over a mirrored overlay that
// draws the same text with `prop("…")` as name chips (formula-overlay.ts). Enter saves ("Bitti"),
// Shift+Enter is a new line, Tab indents two spaces, Esc cancels. Every change is compiled with the
// shared engine (compileFormula: parse and type check, walking its AST: no eval, no new Function,
// so it runs under the CSP) against the schemas this window can read: this database and the
// databases its relations reach. Under the box: the error in the user's words, else the result
// type. A dry run with every property empty also catches a refused regular expression and a
// formula past the step budget. "Alanlar" and "Fonksiyonlar" (the registry's names, filtered by
// the name being typed) insert at the caret; the help shows the syntax of the one pointed at.

/** Relation hops followed for the schemas a formula may read (`prop("Rel").map(current.prop("…"))`). */
const MAX_LINKED = 20;

/** The schemas of `dbId` and the databases its relations reach (as far as the reader can open them). */
function useLinkedSchemas(dbId: string, schema: Schema): Map<string, Schema> {
  const [ids, setIds] = useState<string[]>([]);
  const linked = useDatabases(ids);
  const schemas = useMemo(() => schemasOf(dbId, schema, linked), [dbId, schema, linked]);
  useLayoutEffect(() => {
    const want = new Set(ids);
    for (const s of schemas.values()) {
      // A database the reader cannot see comes without its id (target null, P4-R83 m1).
      for (const p of s.properties) if (p.type === 'relation' && p.config.target && p.config.target !== dbId && want.size < MAX_LINKED) want.add(p.config.target);
    }
    if (want.size !== ids.length) setIds([...want]);
  }, [schemas, ids, dbId]);
  return schemas;
}

/** A result type in words: "sayı", "liste (metin)", "sayfa". */
export function typeLabel(m: Messages, t: FType): string {
  const names = m.database.formula.types;
  if (typeof t === 'string') return names[t] ?? t;
  if ('page' in t) return names.page!;
  return `${names.list} (${typeLabel(m, t.list)})`;
}

/** A refusal only a run shows (a pattern the regex engine refuses, a run past its budget), with every property empty. */
function dryRun(formula: Compiled, db: string): FormulaError | null {
  try {
    const v = formula.run(
      newEvalCtx({ row: { id: '', db }, now: Date.now(), tz: viewerZone(), page: () => null, user: () => null, email: () => null, propValue: () => ({ t: 'empty' }) }),
    );
    return v.t === 'error' && (v.code === 'regex_unsupported' || v.code === 'too_complex') ? { code: v.code } : null;
  } catch {
    return null;
  }
}

/** A name as a formula string literal. */
const quoted = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
const NO_ARGS = new Set(['pi', 'e', 'now', 'today']);

type Help = { kind: 'fn'; name: string } | { kind: 'prop'; prop: PropertyDef };

export function FormulaEditor(props: {
  dbId: string;
  schema: Schema;
  prop: Extract<PropertyDef, { type: 'formula' }>;
  /** Saves the expression; throws the server's refusal (formula_cycle …). */
  onSave(expression: string): Promise<void>;
  onClose(): void;
}) {
  const m = useT();
  const f = m.database.formula;
  const [src, setSrc] = useState(props.prop.config.expression);
  const [caret, setCaret] = useState(src.length);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [help, setHelp] = useState<Help | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const statusId = useId();
  const nextCaret = useRef<number | null>(null);
  const schemas = useLinkedSchemas(props.dbId, props.schema);
  const env = useMemo(() => createTypeEnv(props.dbId, schemas), [props.dbId, schemas]);
  // A bare prop() names this database's properties; a dot call any readable database's (M5).
  const own = useMemo(() => new Set(props.schema.properties.map((p) => p.name)), [props.schema]);
  const names = useMemo(() => new Set([...schemas.values()].flatMap((s) => s.properties.map((p) => p.name))), [schemas]);
  const tokens = useMemo(() => tokensForOverlay(src, own, names), [src, own, names]);

  const result = useMemo((): { error: FormulaError } | { type: FType } | null => {
    if (!src.trim()) return null;
    const c = compileFormula(src, env);
    if (!c.ok) return { error: c.error };
    const late = dryRun(c.formula, props.dbId);
    return late ? { error: late } : { type: c.formula.type };
  }, [src, env, props.dbId]);
  const error = result && 'error' in result ? formulaErrorText(m, { t: 'error', code: result.error.code, ...(result.error.params ? { params: result.error.params } : {}) }) : null;

  // The caret after an insertion, once the new text is in the box.
  useLayoutEffect(() => {
    const at = nextCaret.current;
    if (at === null || !input.current) return;
    nextCaret.current = null;
    input.current.focus();
    input.current.setSelectionRange(at, at);
    setCaret(at);
  });

  const edit = (next: string, at: number) => {
    setSrc(next);
    setRefused(null);
    nextCaret.current = at;
  };
  /** Replaces the selection, or the name being typed when `word`, with `text`; the caret goes `back` before its end. */
  const insert = (text: string, opts: { word?: boolean; back?: number } = {}) => {
    const el = input.current;
    const end = el ? el.selectionEnd : caret;
    const start = opts.word ? wordAt(src, end).start : el ? el.selectionStart : caret;
    edit(src.slice(0, start) + text + src.slice(end), start + text.length - (opts.back ?? 0));
  };

  const save = async () => {
    if (saving || error) return;
    if (src === props.prop.config.expression) {
      props.onClose();
      return;
    }
    setSaving(true);
    try {
      await props.onSave(src);
      props.onClose();
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      setRefused(code === 'formula_cycle' ? m.database.formulaErrors.cycle : errorText(e));
      setSaving(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void save();
    } else if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      insert('  ');
    }
  };

  const typed = wordAt(src, caret).word;
  const q = normalizeForSearch(typed);
  const fields = props.schema.properties.filter((p) => p.id !== props.prop.id && (!q || normalizeForSearch(p.name).includes(q)));
  const groups = (Object.keys(FUNCTION_GROUPS) as FunctionGroup[])
    .map((g) => [g, (FUNCTION_GROUPS[g] as readonly string[]).filter((n) => !typed || n.toLowerCase().startsWith(typed.toLowerCase()))] as const)
    .filter(([, list]) => list.length > 0);
  const shown: Help | null = help ?? (groups[0] ? { kind: 'fn', name: groups[0][1][0]! } : fields[0] ? { kind: 'prop', prop: fields[0] } : null);
  const status = refused ?? error;

  return (
    <Modal label={f.title} onClose={props.onClose} className="db-formula-modal">
      <div className="modal-body db-fx" data-testid="formula-editor">
        <div className="db-fx-box">
          <div className="db-fx-overlay" aria-hidden="true">
            {tokens.map((t, i) => (
              <OverlayRun key={i} token={t} />
            ))}
            {/* Keeps a trailing new line's height. */}
            {'​'}
          </div>
          <textarea
            ref={input}
            className="db-fx-input"
            aria-label={f.title}
            aria-describedby={statusId}
            aria-invalid={!!status || undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={src}
            data-testid="formula-input"
            onChange={(e) => {
              setSrc(e.currentTarget.value);
              setCaret(e.currentTarget.selectionEnd);
              setRefused(null);
              setHelp(null);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionEnd)}
            onKeyDown={onKeyDown}
          />
        </div>
        <p id={statusId} className={`db-fx-status${status ? ' error' : ''}`} role="status" data-testid="formula-status">
          {status ?? (result && 'type' in result ? f.result(typeLabel(m, result.type)) : '')}
        </p>
        <div className="db-fx-lists">
          <div className="db-fx-pick">
            {fields.length > 0 && (
              <ListGroup title={f.properties}>
                {fields.map((p) => {
                  const Icon = TYPE_ICONS[p.type];
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className="menu-item db-fx-item"
                      data-key={`p:${p.id}`}
                      onMouseEnter={() => setHelp({ kind: 'prop', prop: p })}
                      onFocus={() => setHelp({ kind: 'prop', prop: p })}
                      onClick={() => insert(`prop(${quoted(p.name)})`, { word: true })}
                    >
                      <span className="menu-icon">
                        <Icon size={16} aria-hidden />
                      </span>
                      <span className="db-fx-item-label">{p.name}</span>
                    </button>
                  );
                })}
              </ListGroup>
            )}
            {groups.length > 0 && (
              <ListGroup title={f.functions}>
                {groups.map(([g, list]) => (
                  <div key={g} role="group" aria-label={f.groups[g]}>
                    <div className="menu-heading">{f.groups[g]}</div>
                    {list.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className="menu-item db-fx-item"
                        data-key={`f:${name}`}
                        onMouseEnter={() => setHelp({ kind: 'fn', name })}
                        onFocus={() => setHelp({ kind: 'fn', name })}
                        onClick={() => (NO_ARGS.has(name) ? insert(`${name}()`, { word: true }) : insert(`${name}()`, { word: true, back: 1 }))}
                      >
                        <span className="db-fx-item-label db-fx-code">{name}</span>
                      </button>
                    ))}
                  </div>
                ))}
              </ListGroup>
            )}
            {fields.length === 0 && groups.length === 0 && <p className="menu-empty">{f.noMatch}</p>}
          </div>
          <div className="db-fx-help" data-testid="formula-help">
            {shown?.kind === 'fn' && f.help[shown.name] && (
              <>
                <code className="db-fx-code db-fx-syntax">{f.help[shown.name]![0]}</code>
                <p className="db-fx-desc">{f.help[shown.name]![1]}</p>
              </>
            )}
            {shown?.kind === 'prop' && (
              <>
                <code className="db-fx-code db-fx-syntax">{`prop(${quoted(shown.prop.name)})`}</code>
                <p className="db-fx-desc">{`${m.database.types[shown.prop.type]} · ${typeLabel(m, env.propType(props.dbId, shown.prop))}`}</p>
              </>
            )}
          </div>
        </div>
        <div className="db-fx-foot">
          <button type="button" className="primary-button" disabled={saving || !!error} onClick={() => void save()}>
            {f.done}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * "Alanlar" or "Fonksiyonlar": one tab stop (the item used last, else the first); the arrows,
 * Home and End move between its items (M4: ~98 functions are not 98 tab stops).
 */
function ListGroup({ title, children }: { title: string; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  const active = useRef<string | null>(null);
  const items = () => [...(box.current?.querySelectorAll<HTMLElement>('.db-fx-item') ?? [])];
  useLayoutEffect(() => {
    const list = items();
    const current = list.find((b) => b.dataset.key === active.current) ?? list[0];
    for (const b of list) b.tabIndex = b === current ? 0 : -1;
  });
  return (
    <section
      ref={box}
      className="db-fx-group"
      aria-label={title}
      onFocus={(e) => {
        const key = (e.target as HTMLElement).dataset.key;
        if (key === undefined) return;
        active.current = key;
        for (const b of items()) b.tabIndex = b === e.target ? 0 : -1;
      }}
      onKeyDown={(e) => {
        const list = items();
        const to = menuMove(e.key, list.indexOf(document.activeElement as HTMLElement), list.length);
        if (to === null) return;
        e.preventDefault();
        list[to]?.focus();
      }}
    >
      <h3 className="db-fx-heading">{title}</h3>
      {children}
    </section>
  );
}

function OverlayRun({ token }: { token: OverlayToken }) {
  if (token.kind === 'plain') return <>{token.text}</>;
  if (token.kind === 'prop' || token.kind === 'error') {
    // The name between the quotes is the chip; the call around it stays, so the text keeps its place.
    const open = token.text.indexOf('"');
    const close = token.text.lastIndexOf('"');
    return (
      <span className={token.kind === 'prop' ? 'db-fx-chip' : 'db-fx-bad'}>
        {token.text.slice(0, open + 1)}
        <span className="db-fx-chip-name">{token.text.slice(open + 1, close)}</span>
        {token.text.slice(close)}
      </span>
    );
  }
  return <span className={`db-fx-${token.kind}`}>{token.text}</span>;
}
