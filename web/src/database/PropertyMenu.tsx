import type { DateConfig, NumberConfig, PropertyDef, PropertyType, Schema } from '@ernation/shared';
import { ChevronRight, Sigma, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { errorText, useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { MenuItem, Popover } from '../ui/Popover';
import { startConfig, TYPE_ICONS, TYPE_ORDER } from './AddProperty';
import { DateSettings } from './DateSettings';
import { FormulaEditor } from './FormulaEditor';
import { NumberSettings } from './NumberSettings';
import { OptionsEditor } from './OptionsEditor';
import { RelationSettings, type RelationDraft } from './RelationSettings';
import { rollupComplete, RollupSettings, type RollupDraft } from './RollupSettings';

// The property menu (Plan 4 Task 11, parity §2.10), opened from a column header by people with
// `edit` on an unlocked database: the name ("Alan adı", saved on Enter, on leaving the field and
// when the menu closes), the type ("Tür": the 22 types; the title's is fixed), the type's settings
// (options, number format, date format, relation limit, rollup, formula, ID prefix) and "Alanı
// sil". A type change and a delete ask first; a type change says how values convert, and a
// relation or rollup asks for its settings in the same window. Every change is one
// PATCH /api/databases/:id/schema with the worker's ops (schema-ops.ts); a refusal is shown in the
// menu in the user's words (a conversion into options over rows the actor cannot see:
// conversion_restricted, 409; a formula that reaches itself: formula_cycle).

export type PropertyInput = { name: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string };
/** The worker's schema ops (worker/src/databases/schema-ops.ts `SchemaOp`). */
export type SchemaOp =
  | { op: 'add'; property: PropertyInput; after?: string | null }
  | { op: 'update'; id: string; name?: string; description?: string | null; config?: object }
  | { op: 'change_type'; id: string; type: PropertyType; config?: object }
  | { op: 'delete'; id: string }
  | { op: 'move'; id: string; after: string | null };

/** The database the menus edit: its schema, and `apply`, which sends ops and resolves with the new schema once the table holds it (it throws the server's refusal). */
export type DbEdit = { id: string; title: string; schema: Schema; apply(ops: SchemaOp[]): Promise<Schema | null> };

const NEEDS_SETTINGS: ReadonlySet<PropertyType> = new Set(['relation', 'rollup']);

export function PropertyMenu(props: { anchor: HTMLElement; prop: PropertyDef; db: DbEdit; openFormula?: boolean; onClose(): void }) {
  const m = useT();
  const mm = m.database.menu;
  const { prop, db } = props;
  const id = useId();
  const [name, setName] = useState(prop.name);
  const [error, setError] = useState<string | null>(null);
  const [typeMenu, setTypeMenu] = useState<HTMLElement | null>(null);
  const [changeTo, setChangeTo] = useState<PropertyType | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [formula, setFormula] = useState(!!props.openFormula && prop.type === 'formula');
  const title = prop.type === 'title';

  const apply = async (ops: Parameters<DbEdit['apply']>[0]) => {
    setError(null);
    try {
      await db.apply(ops);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  };
  const update = (config: object) => void apply([{ op: 'update', id: prop.id, config }]);

  // The name is saved when it changed, also when the menu closes without Enter or a blur.
  const sentName = useRef(prop.name);
  const commitName = () => {
    const next = name.trim();
    if (!next || next === prop.name || next === sentName.current) {
      if (!next) setName(prop.name);
      return;
    }
    sentName.current = next;
    void apply([{ op: 'update', id: prop.id, name: next }]);
  };
  const pendingName = useRef(commitName);
  pendingName.current = commitName;
  useEffect(() => () => pendingName.current(), []);
  useEffect(() => setName(prop.name), [prop.name]);

  const Icon = TYPE_ICONS[prop.type];
  return (
    <>
      <Popover anchor={props.anchor} onClose={props.onClose} label={mm.edit} className="db-popover db-prop-menu" width={300}>
        <div className="db-setting">
          <label className="field-label" htmlFor={`${id}-name`}>
            {mm.name}
          </label>
          <input
            id={`${id}-name`}
            className="text-input"
            value={name}
            autoFocus
            data-testid="property-name"
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setName(e.currentTarget.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              commitName();
            }}
          />
        </div>
        <button
          type="button"
          className="menu-item db-type-row"
          aria-haspopup="menu"
          aria-expanded={!!typeMenu}
          disabled={title}
          data-testid="property-type"
          onClick={(e) => setTypeMenu(typeMenu ? null : e.currentTarget)}
        >
          <span className="menu-icon">
            <Icon size={16} aria-hidden />
          </span>
          <span className="menu-label">{mm.type}</span>
          <span className="menu-hint">{m.database.types[prop.type]}</span>
          <ChevronRight size={14} className="db-type-chevron" aria-hidden />
        </button>
        <Settings prop={prop} db={db} update={update} onFormula={() => setFormula(true)} />
        {error && (
          <p className="form-error db-menu-error" role="alert">
            {error}
          </p>
        )}
        {!title && (
          <>
            <div className="menu-divider" role="separator" />
            <button type="button" className="menu-item danger" onClick={() => setDeleting(true)}>
              <span className="menu-icon">
                <Trash2 size={16} aria-hidden />
              </span>
              <span className="menu-label">{mm.delete}</span>
            </button>
          </>
        )}
      </Popover>
      {typeMenu && (
        <Popover anchor={typeMenu} onClose={() => setTypeMenu(null)} role="menu" label={mm.type} placement="right-start" className="db-type-menu" width={260}>
          {TYPE_ORDER.map((t) => {
            const TypeIcon = TYPE_ICONS[t];
            return (
              <MenuItem
                key={t}
                kind="radio"
                checked={t === prop.type}
                icon={<TypeIcon size={16} />}
                label={m.database.types[t]}
                disabled={t === 'title' || (t === 'unique_id' && prop.type !== 'unique_id' && db.schema.properties.some((p) => p.type === 'unique_id'))}
                onSelect={() => {
                  setTypeMenu(null);
                  if (t !== prop.type) setChangeTo(t);
                }}
              />
            );
          })}
        </Popover>
      )}
      {changeTo && (
        <TypeChange
          prop={prop}
          to={changeTo}
          db={db}
          onClose={() => setChangeTo(null)}
          onDone={(to) => {
            setChangeTo(null);
            if (to === 'formula') setFormula(true);
          }}
        />
      )}
      {deleting && (
        <Confirm
          label={mm.delete}
          text={mm.deleteText(prop.name)}
          action={mm.confirmDelete}
          danger
          onCancel={() => setDeleting(false)}
          onConfirm={async () => {
            await db.apply([{ op: 'delete', id: prop.id }]);
            props.onClose();
          }}
        />
      )}
      {formula && prop.type === 'formula' && (
        <FormulaEditor
          dbId={db.id}
          schema={db.schema}
          prop={prop}
          onClose={() => setFormula(false)}
          onSave={async (expression) => {
            await db.apply([{ op: 'update', id: prop.id, config: { expression } }]);
          }}
        />
      )}
    </>
  );
}

/** The settings of the property's type, each change sent at once. */
function Settings(props: { prop: PropertyDef; db: DbEdit; update(config: object): void; onFormula(): void }) {
  const m = useT();
  const { prop, db, update } = props;
  switch (prop.type) {
    case 'number':
      return <NumberSettings config={prop.config} onChange={(c: Partial<NumberConfig>) => update(c)} />;
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return <DateSettings config={prop.config} onChange={(c: Partial<DateConfig>) => update(c)} />;
    case 'select':
    case 'multi_select':
    case 'status':
      return <OptionsEditor prop={prop} onChange={update} />;
    case 'relation':
      return <RelationMenu prop={prop} db={db} update={update} />;
    case 'rollup':
      return <RollupMenu prop={prop} db={db} update={update} />;
    case 'unique_id':
      return <PrefixSetting prefix={prop.config.prefix} onSave={(prefix) => update({ prefix })} />;
    case 'formula':
      return (
        <button type="button" className="menu-item db-formula-open" aria-label={m.database.formula.edit} onClick={props.onFormula} data-testid="formula-open">
          <span className="menu-icon">
            <Sigma size={16} aria-hidden />
          </span>
          <code className="db-formula-preview">{prop.config.expression || m.database.formula.empty}</code>
        </button>
      );
    default:
      return null;
  }
}

function RelationMenu({ prop, db, update }: { prop: Extract<PropertyDef, { type: 'relation' }>; db: DbEdit; update(config: object): void }) {
  const value: RelationDraft = { target: prop.config.target, limit: prop.config.limit, two_way: prop.config.partner !== null };
  return <RelationSettings dbId={db.id} dbTitle={db.title} value={value} existing onChange={(next) => next.limit !== value.limit && update({ limit: next.limit })} />;
}

function RollupMenu({ prop, db, update }: { prop: Extract<PropertyDef, { type: 'rollup' }>; db: DbEdit; update(config: object): void }) {
  const [draft, setDraft] = useState<RollupDraft>(prop.config);
  const key = JSON.stringify(prop.config);
  useEffect(() => setDraft(prop.config), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <RollupSettings
      dbId={db.id}
      schema={db.schema}
      value={draft}
      onChange={(next) => {
        setDraft(next);
        if (rollupComplete(next) && JSON.stringify(next) !== key) update(next);
      }}
    />
  );
}

function PrefixSetting({ prefix, onSave }: { prefix: string | null; onSave(prefix: string | null): void }) {
  const m = useT();
  const id = useId();
  const [value, setValue] = useState(prefix ?? '');
  useEffect(() => setValue(prefix ?? ''), [prefix]);
  const commit = () => {
    const next = value.trim() || null;
    if (next !== prefix) onSave(next);
  };
  return (
    <div className="db-settings">
      <label className="db-setting" htmlFor={id}>
        <span className="field-label">{m.database.uniqueId.prefix}</span>
        <input
          id={id}
          className="text-input"
          value={value}
          maxLength={10}
          onChange={(e) => setValue(e.currentTarget.value.toUpperCase())}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            commit();
          }}
        />
      </label>
    </div>
  );
}

/** Asks before a type change (how values convert); a relation or rollup takes its settings here. */
function TypeChange(props: { prop: PropertyDef; to: PropertyType; db: DbEdit; onClose(): void; onDone(to: PropertyType): void }) {
  const m = useT();
  const mm = m.database.menu;
  const { prop, to, db } = props;
  const [relation, setRelation] = useState<RelationDraft>({ target: null, limit: null, two_way: false });
  const [rollup, setRollup] = useState<RollupDraft>({ relation: null, target: null, function: null });
  const ready = !NEEDS_SETTINGS.has(to) || (to === 'relation' ? !!relation.target : rollupComplete(rollup));
  const config = to === 'relation' ? { target: relation.target, limit: relation.limit } : to === 'rollup' ? rollup : startConfig(to, m);
  return (
    <Confirm
      label={mm.confirmType}
      text={mm.typeText(prop.name, m.database.types[to])}
      action={mm.confirmType}
      disabled={!ready}
      onCancel={props.onClose}
      onConfirm={async () => {
        await db.apply([{ op: 'change_type', id: prop.id, type: to, ...(config ? { config } : {}) }]);
        props.onDone(to);
      }}
    >
      {to === 'relation' && <RelationSettings dbId={db.id} dbTitle={db.title} value={relation} oneWay onChange={setRelation} />}
      {to === 'rollup' && <RollupSettings dbId={db.id} schema={db.schema} value={rollup} onChange={setRollup} />}
    </Confirm>
  );
}

/** A small confirm window: the question, optional fields, "Vazgeç" and the action; a refusal stays in it. */
function Confirm(props: {
  label: string;
  text: string;
  action: string;
  danger?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  onCancel(): void;
  onConfirm(): Promise<void>;
}) {
  const m = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal label={props.label} onClose={() => !busy && props.onCancel()} className="narrow">
      <div className="modal-body" data-testid="property-confirm">
        <p className="modal-text">{props.text}</p>
        {props.children}
        {error && (
          <p className="form-error db-menu-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={props.onCancel}>
            {m.database.menu.cancel}
          </button>
          <button
            type="button"
            className={`primary-button${props.danger ? ' db-danger' : ''}`}
            disabled={busy || props.disabled}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await props.onConfirm();
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {props.action}
          </button>
        </div>
      </div>
    </Modal>
  );
}
