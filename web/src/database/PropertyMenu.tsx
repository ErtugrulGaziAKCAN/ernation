import { PEOPLE_NOTIFY, peopleNotify, type DateConfig, type GrantLevel, type Level, type NumberConfig, type PeopleNotify, type PropertyDef, type PropertyType, type Schema } from '@ernation/shared';
import { ChevronRight, Sigma, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { errorText, useT } from '../i18n';
import { Popover } from '../ui/Popover';
import { startConfig, TYPE_ICONS, TYPE_ORDER, TypePicker } from './AddProperty';
import { ConfirmDialog } from './ConfirmDialog';
import { MAX_SCHEMA_RETRIES, type SchemaEditBuild } from './schema-edit';
import { DateSettings } from './DateSettings';
import { FormulaEditor } from './FormulaEditor';
import { NumberSettings } from './NumberSettings';
import { applyOptionEdit, configOf, modelOf, OptionsEditor, type OptionEdit, type OptionProp } from './OptionsEditor';
import { relationSides, RelationSettings, type RelationDraft } from './RelationSettings';
import { rollupComplete, RollupSettings, type RollupDraft } from './RollupSettings';

// The property menu (Plan 4 Task 11, parity §2.10), opened from a column header by people with
// `edit` on an unlocked database: the name ("Alan adı", saved on Enter, on leaving the field and
// when the menu closes), the type ("Tür": the 22 types; the title's is fixed), the type's settings
// (options, number format, date format, relation limit, rollup, formula, ID prefix, a people
// property's "Bildirim") and "Alanı
// sil". A type change and a delete ask first; a type change says how values convert, and a
// relation or rollup asks for its settings in the same window. Every change is one
// PATCH /api/databases/:id/schema with the worker's ops (schema-ops.ts); a refusal is shown in the
// menu in the user's words (a conversion into options over rows the actor cannot see:
// conversion_restricted, 409; a formula that reaches itself: formula_cycle).

export type PropertyInput = { name: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string };
/** The worker's schema ops (worker/src/databases/schema-ops.ts `SchemaOp`). */
export type SchemaOp =
  | { op: 'add'; property: PropertyInput; after?: string | null }
  | { op: 'update'; id: string; name?: string; description?: string | null; config?: object; two_way?: boolean; partner_name?: string }
  | { op: 'change_type'; id: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string }
  | { op: 'delete'; id: string }
  | { op: 'move'; id: string; after: string | null }
  | { op: 'sub_items'; on: boolean; parent_name?: string; children_name?: string };

/**
 * The database the menus edit: its schema as rendered; `latest()`, the newest schema this window
 * knows (the store's, or the last save's answer); `apply` (schema-edit.ts), which sends ops built
 * on that schema with its version, rebuilds them on a conflict, and resolves with the new schema
 * once the table holds it (it throws the server's refusal, never a failed re-read after a saved
 * change); `enqueue`, edits one after another; `countRows`, how many rows the reader sees that
 * match a filter.
 */
export type DbEdit = {
  id: string;
  title: string;
  schema: Schema;
  /** The reader's level on the database: setting a people property's row access needs `full` (P5b-R3). */
  level: Level;
  latest(): Schema;
  apply(build: SchemaEditBuild): Promise<Schema | null>;
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  countRows(filter: object): Promise<number>;
};

const NEEDS_SETTINGS: ReadonlySet<PropertyType> = new Set(['relation', 'rollup']);

/** The rows that hold option `optionId` of `prop` (the query's filter). */
const optionFilter = (prop: OptionProp, optionId: string) => ({ property: prop.id, condition: prop.type === 'multi_select' ? 'contains' : 'equals', value: optionId });

export function PropertyMenu(props: {
  anchor: HTMLElement;
  prop: PropertyDef;
  db: DbEdit;
  openFormula?: boolean;
  /** The view's column actions under the settings (the table's "Sütunları buraya kadar dondur", Plan 5 Task 5). */
  viewItems?: ReactNode;
  onClose(): void;
}) {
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

  const apply = async (build: SchemaEditBuild) => {
    setError(null);
    try {
      await db.apply(build);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  };
  // Settings saves run one after another (a colour picked with the arrows arrives in order, N3).
  const update = (config: object) => void db.enqueue(() => apply([{ op: 'update', id: prop.id, config }]));
  // Option edits are deltas built, one after another, on the newest options this window knows
  // (P4-R79 M2, P4-R81): another person's option added meanwhile stays, the queue never undoes its
  // own earlier edit, and a save built on an old version is rebuilt on the current one.
  // An edit that the options as they are now make void (its option deleted, its new name taken
  // meanwhile) sends nothing and says so (N7).
  const editOptions = (edit: OptionEdit): Promise<boolean> =>
    db.enqueue(async () => {
      let voided = false;
      const ok = await apply((schema) => {
        const latest = schema.properties.find((p) => p.id === prop.id);
        if (!latest || (latest.type !== 'select' && latest.type !== 'multi_select' && latest.type !== 'status')) {
          voided = true;
          return null;
        }
        const before = modelOf(latest);
        const after = applyOptionEdit(before, edit);
        if (after === before) {
          voided = true;
          return null;
        }
        return [{ op: 'update', id: prop.id, config: configOf(after) }];
      });
      if (voided) setError(m.database.options.voided);
      return ok && !voided;
    });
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
        <Settings prop={prop} db={db} update={update} editOptions={editOptions} onFormula={() => setFormula(true)} />
        {error && (
          <p className="form-error db-menu-error" role="alert">
            {error}
          </p>
        )}
        {props.viewItems && (
          <>
            <div className="menu-divider" role="separator" />
            {props.viewItems}
          </>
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
        <TypePicker
          anchor={typeMenu}
          label={mm.type}
          types={TYPE_ORDER}
          current={prop.type}
          placement="right-start"
          disabled={(t) => t === 'title' || (t === 'unique_id' && prop.type !== 'unique_id' && db.schema.properties.some((p) => p.type === 'unique_id'))}
          onPick={(t) => {
            setTypeMenu(null);
            if (t !== prop.type) setChangeTo(t);
          }}
          onClose={() => setTypeMenu(null)}
        />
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
        <ConfirmDialog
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
function Settings(props: { prop: PropertyDef; db: DbEdit; update(config: object): void; editOptions(edit: OptionEdit): Promise<boolean>; onFormula(): void }) {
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
      return <OptionsEditor prop={prop} onEdit={props.editOptions} countRows={(optionId) => db.countRows(optionFilter(prop, optionId))} />;
    case 'relation':
      return <RelationMenu prop={prop} db={db} update={update} />;
    case 'rollup':
      return <RollupMenu prop={prop} db={db} update={update} />;
    case 'unique_id':
      return <PrefixSetting prefix={prop.config.prefix} onSave={(prefix) => update({ prefix })} />;
    case 'people':
      return (
        <>
          <NotifySetting value={peopleNotify(prop.config)} onChange={(notify) => update({ notify })} />
          {db.level === 'full' && <RowAccessSetting value={prop.config.row_access ?? null} onChange={(row_access) => update({ row_access })} />}
        </>
      );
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

/**
 * A people property's "Bildirim" (Plan 6 Task 6, F44): who a person added to it is told by.
 * Saved as a schema `update` op with the schema version (if_schema_version), like every setting.
 */
function NotifySetting({ value, onChange }: { value: PeopleNotify; onChange(next: PeopleNotify): void }) {
  const mm = useT().database.menu;
  const id = useId();
  return (
    <div className="db-settings" data-testid="people-notify">
      <label className="db-setting" htmlFor={`${id}-notify`}>
        <span className="field-label">{mm.notify}</span>
        <select id={`${id}-notify`} className="text-input" value={value} onChange={(e) => onChange(e.currentTarget.value as PeopleNotify)}>
          {PEOPLE_NOTIFY.map((v) => (
            <option key={v} value={v}>
              {mm.notifyChoices[v]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

const ROW_ACCESS_LEVELS: GrantLevel[] = ['full', 'edit', 'edit_content', 'comment', 'view'];

/**
 * A people property's "Satır erişimi" (Plan 5b Task 8): the level the people listed in it get on the
 * row's page. Only a reader with `full` on the database sees it (P5b-R3); it saves like any setting.
 */
function RowAccessSetting({ value, onChange }: { value: GrantLevel | null; onChange(next: GrantLevel | null): void }) {
  const m = useT();
  const id = useId();
  return (
    <div className="db-settings" data-testid="people-row-access">
      <label className="db-setting" htmlFor={`${id}-row-access`}>
        <span className="field-label">{m.database.menu.rowAccess}</span>
        <select
          id={`${id}-row-access`}
          className="text-input"
          value={value ?? ''}
          aria-describedby={`${id}-row-access-hint`}
          onChange={(e) => onChange((e.currentTarget.value || null) as GrantLevel | null)}
        >
          <option value="">{m.database.menu.rowAccessNone}</option>
          {ROW_ACCESS_LEVELS.map((l) => (
            <option key={l} value={l}>
              {m.levels[l]}
            </option>
          ))}
        </select>
      </label>
      <span className="muted" id={`${id}-row-access-hint`}>
        {m.database.menu.rowAccessHint}
      </span>
    </div>
  );
}

function RelationMenu({ prop, db, update }: { prop: Extract<PropertyDef, { type: 'relation' }>; db: DbEdit; update(config: object): void }) {
  const value: RelationDraft = { target: prop.config.target, limit: prop.config.limit, two_way: prop.config.partner !== null };
  const partner = prop.config.partner;
  return (
    <RelationSettings
      dbId={db.id}
      dbTitle={db.title}
      value={value}
      existing={{ id: prop.id, partner }}
      schema={db.schema}
      onChange={(next) => next.limit !== value.limit && update({ limit: next.limit })}
      onTwoWay={async (on, partnerName) => {
        // Task 9b: on makes the other side (named by the server, or for a self relation as typed:
        // a second property, P7-R92 F7) and fills it; off deletes it.
        await db.enqueue(() => db.apply([{ op: 'update', id: prop.id, two_way: on, ...(partnerName ? { partner_name: partnerName } : {}) }]));
      }}
      onRenamePartner={async (name, version) => {
        // The other side lives in the related database: renamed there (`edit` on it), built on the
        // version read; a rename stays the same op on a newer one (P4-R81).
        if (!partner) return;
        for (let attempt = 0; ; attempt++) {
          try {
            await api.patchSchema(prop.config.target, [{ op: 'update', id: partner, name }], version);
            return;
          } catch (e) {
            const now = e instanceof ApiError && e.code === 'schema_conflict' ? e.body?.schema_version : undefined;
            if (typeof now !== 'number' || attempt >= MAX_SCHEMA_RETRIES) throw e;
            version = now;
          }
        }
      }}
    />
  );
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
  // Into a two-way relation (Task 9b): the other side is made as "+" makes it; an empty name lets
  // the server name it (P4-R79), a self relation is its own other side or a second property (P7-R78).
  const sides = to === 'relation' ? relationSides(relation) : {};
  return (
    <ConfirmDialog
      label={mm.confirmType}
      text={mm.typeText(prop.name, m.database.types[to])}
      action={mm.confirmType}
      disabled={!ready}
      onCancel={props.onClose}
      onConfirm={async () => {
        await db.apply([{ op: 'change_type', id: prop.id, type: to, ...(config ? { config } : {}), ...sides }]);
        props.onDone(to);
      }}
    >
      {to === 'relation' && <RelationSettings dbId={db.id} dbTitle={db.title} value={relation} onChange={setRelation} />}
      {to === 'rollup' && <RollupSettings dbId={db.id} schema={db.schema} value={rollup} onChange={setRollup} />}
    </ConfirmDialog>
  );
}
