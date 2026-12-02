import { boardGroupProperty, normalizeForSearch, randomId, type PropertyType, type Schema, type StatusConfig } from '@ernation/shared';
import {
  AlignLeft,
  Check,
  ArrowUpRight,
  AtSign,
  Calendar,
  CircleChevronDown,
  CircleDashed,
  CircleUser,
  Clock,
  Fingerprint,
  Hash,
  Link,
  List,
  MapPin,
  Paperclip,
  Phone,
  Search,
  Sigma,
  SquareCheck,
  Type,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useId, useState } from 'react';
import { errorText, useT, type Messages } from '../i18n';
import { Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import type { DbEdit, SchemaOp } from './PropertyMenu';
import { RelationSettings, useRelationTargets, type RelationDraft } from './RelationSettings';
import { rollupComplete, RollupSettings, type RollupDraft } from './RollupSettings';

// "+" at the end of the table's header (Plan 4 Task 11, parity §2.10): every property type but
// the title, in the parity table's order. A relation first asks for its database (and limit and
// sides) and a rollup for its relation, property and calculation, then "Alan ekle" adds it; any
// other type is added at once with its type's name ("Sayı", "Sayı 2" …) and default settings (a
// status with its three default options) and the table opens its property menu to name it.

export const TYPE_ICONS: Record<PropertyType, LucideIcon> = {
  title: Type,
  rich_text: AlignLeft,
  number: Hash,
  select: CircleChevronDown,
  multi_select: List,
  status: CircleDashed,
  date: Calendar,
  people: Users,
  files: Paperclip,
  checkbox: SquareCheck,
  url: Link,
  email: AtSign,
  phone: Phone,
  formula: Sigma,
  relation: ArrowUpRight,
  rollup: Search,
  created_time: Clock,
  created_by: CircleUser,
  last_edited_time: Clock,
  last_edited_by: CircleUser,
  unique_id: Fingerprint,
  place: MapPin,
};

/** The 22 types in the order of Notion's type menu (the brief's copy table, P4-R79). */
export const TYPE_ORDER: readonly PropertyType[] = [
  'title', 'rich_text', 'number', 'select', 'multi_select', 'status', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone',
  'formula', 'relation', 'rollup', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'unique_id', 'place',
];
/** What "+" offers: every type but the title (a database has exactly one). */
export const ADDABLE_TYPES: readonly PropertyType[] = TYPE_ORDER.filter((t) => t !== 'title');

/** The types whose name in the reader's language holds `query` (case and accents ignored), in their order. */
export function filterTypes(types: readonly PropertyType[], query: string, m: Messages): PropertyType[] {
  const q = normalizeForSearch(query.trim());
  return q ? types.filter((t) => normalizeForSearch(m.database.types[t]).includes(q)) : [...types];
}

/** `base`, or "base 2", "base 3" … when a property already has that name (the server refuses a taken one). */
export function uniqueName(taken: Iterable<string>, base: string): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}

/** A new status's config: its three default options in the reader's language, one per group, the first the default. */
export function defaultStatus(m: Messages): StatusConfig {
  const colors = ['default', 'blue', 'green'] as const;
  const options = m.database.status.defaults.map((name, i) => ({ id: randomId(), name, color: colors[i]! }));
  return {
    options,
    groups: (['to_do', 'in_progress', 'complete'] as const).map((id, i) => ({ id, option_ids: [options[i]!.id] })),
    default: options[0]!.id,
  };
}

/**
 * A new Board on a database with nothing to group it by (Plan 6 Task 13): as in Notion, a status
 * property named for its type ("Durum" / "Status", numbered when taken) with the three default
 * options in their groups. Null when a status, select, multi-select or people property is there
 * (the board groups by the first, shared `boardGroupProperty`).
 */
export function boardStatusOps(schema: Schema, m: Messages): SchemaOp[] | null {
  if (boardGroupProperty(schema)) return null;
  const name = uniqueName(schema.properties.map((p) => p.name), m.database.types.status);
  return [{ op: 'add', property: { name, type: 'status', config: defaultStatus(m) } }];
}

/**
 * The property a new Board groups by: the database's own, else a status added through the schema
 * writer (`edit`: only with the right to change the schema of an unlocked database; the server
 * checks the same and the write retries on a schema conflict). Null without a writer: the board
 * then says it is not grouped. Throws the server's refusal.
 */
export async function ensureBoardGroup(edit: DbEdit | null, m: Messages): Promise<string | null> {
  if (!edit) return null;
  const found = boardGroupProperty(edit.latest());
  if (found) return found;
  const schema = await edit.apply((s) => boardStatusOps(s, m));
  return boardGroupProperty(schema ?? edit.latest());
}

/** The config a type starts with when the user picks no settings (the server fills the rest). */
export function startConfig(type: PropertyType, m: Messages): object | undefined {
  if (type === 'status') return defaultStatus(m);
  if (type === 'formula') return { expression: '' };
  return undefined;
}

/** The id of the property `after` has and `before` had not. */
export const addedId = (before: Schema, after: Schema | null) => after?.properties.find((p) => !before.properties.some((q) => q.id === p.id))?.id ?? null;

export function AddProperty(props: { anchor: HTMLElement; db: DbEdit; onAdded(propId: string, type: PropertyType): void; onClose(): void }) {
  const m = useT();
  const { db } = props;
  const [step, setStep] = useState<'types' | 'relation' | 'rollup'>('types');
  const [relation, setRelation] = useState<RelationDraft>({ target: null, limit: null, two_way: false });
  const [rollup, setRollup] = useState<RollupDraft>({ relation: null, target: null, function: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = db.schema.properties.map((p) => p.name);
  const hasUid = db.schema.properties.some((p) => p.type === 'unique_id');
  const targets = useRelationTargets(db.id, db.title);

  const add = async (type: PropertyType, input: { name?: string; config?: object; two_way?: boolean; partner_name?: string } = {}) => {
    setBusy(true);
    setError(null);
    const config = input.config ?? startConfig(type, m);
    try {
      const schema = await db.apply([
        {
          op: 'add',
          property: {
            name: input.name ?? uniqueName(names, m.database.types[type]),
            type,
            ...(config ? { config } : {}),
            ...(input.two_way ? { two_way: true } : {}),
            ...(input.partner_name ? { partner_name: input.partner_name } : {}),
          },
        },
      ]);
      const id = addedId(db.schema, schema);
      props.onClose();
      if (id) props.onAdded(id, type);
    } catch (e) {
      setBusy(false);
      if (step === 'types') {
        props.onClose();
        toast(errorText(e));
      } else setError(errorText(e));
    }
  };

  if (step === 'relation') {
    const target = relation.target;
    return (
      <Popover anchor={props.anchor} onClose={props.onClose} label={m.database.types.relation} className="db-popover db-prop-menu" width={300}>
        <div className="db-menu-title">{m.database.types.relation}</div>
        <RelationSettings dbId={db.id} dbTitle={db.title} value={relation} onChange={setRelation} />
        {error && <p className="form-error db-menu-error">{error}</p>}
        <div className="db-menu-actions">
          <button
            type="button"
            className="primary-button"
            disabled={!target || busy}
            onClick={() => {
              const targetTitle = target === db.id ? db.title : (targets.find((t) => t.id === target)?.title ?? '');
              // The other side's name is the server's (this database's title, numbered when taken)
              // unless the user typed one (P4-R79 I1); a self relation's two-way side is itself.
              const partner = relation.partner_name?.trim();
              void add('relation', {
                name: uniqueName(names, targetTitle || m.database.types.relation),
                config: { target, limit: relation.limit },
                two_way: relation.two_way,
                ...(relation.two_way && target !== db.id && partner ? { partner_name: partner } : {}),
              });
            }}
          >
            {m.database.menu.add}
          </button>
        </div>
      </Popover>
    );
  }
  if (step === 'rollup') {
    return (
      <Popover anchor={props.anchor} onClose={props.onClose} label={m.database.types.rollup} className="db-popover db-prop-menu" width={300}>
        <div className="db-menu-title">{m.database.types.rollup}</div>
        <RollupSettings dbId={db.id} schema={db.schema} value={rollup} onChange={setRollup} />
        {error && <p className="form-error db-menu-error">{error}</p>}
        <div className="db-menu-actions">
          <button type="button" className="primary-button" disabled={!rollupComplete(rollup) || busy} onClick={() => void add('rollup', { config: rollup })}>
            {m.database.menu.add}
          </button>
        </div>
      </Popover>
    );
  }
  return (
    <TypePicker
      anchor={props.anchor}
      label={m.database.menu.add}
      types={ADDABLE_TYPES}
      placement="bottom-end"
      disabled={(t) => busy || (t === 'unique_id' && hasUid)}
      onPick={(t) => {
        if (t === 'relation' || t === 'rollup') setStep(t);
        else void add(t);
      }}
      onClose={props.onClose}
    />
  );
}

/**
 * A list of property types with a search field on top ("Alan türü ara", as Notion's type menu):
 * typing filters by the name in the reader's language, the arrows move through the types left,
 * Enter picks one (a combobox over a listbox, as the option picker). `current` is checked.
 */
export function TypePicker(props: {
  anchor: HTMLElement;
  label: string;
  types: readonly PropertyType[];
  current?: PropertyType;
  placement?: 'bottom-start' | 'bottom-end' | 'right-start';
  disabled?(t: PropertyType): boolean;
  onPick(t: PropertyType): void;
  onClose(): void;
}) {
  const m = useT();
  const listId = useId();
  const [query, setQuery] = useState('');
  const shown = filterTypes(props.types, query, m);
  const enabled = shown.filter((t) => !props.disabled?.(t));
  const [active, setActive] = useState<PropertyType | null>(props.current ?? null);
  const at = active && enabled.includes(active) ? active : (enabled[0] ?? null);
  const move = (by: number) => {
    if (!enabled.length) return;
    const i = at ? enabled.indexOf(at) : -1;
    setActive(enabled[(i + by + enabled.length) % enabled.length]!);
  };
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={props.label} placement={props.placement} className="db-popover db-type-menu" width={260}>
      <input
        className="text-input db-search"
        value={query}
        placeholder={m.database.menu.search}
        aria-label={m.database.menu.search}
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={at ? `${listId}-${at}` : undefined}
        autoFocus
        data-testid="type-search"
        onChange={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') move(1);
          else if (e.key === 'ArrowUp') move(-1);
          else if (e.key === 'Home' && enabled[0]) setActive(enabled[0]);
          else if (e.key === 'End' && enabled.length) setActive(enabled.at(-1)!);
          else if (e.key === 'Enter' && at) props.onPick(at);
          else return;
          e.preventDefault();
        }}
      />
      <div className="db-options db-types" role="listbox" id={listId} aria-label={props.label}>
        {shown.map((t) => {
          const Icon = TYPE_ICONS[t];
          const off = !!props.disabled?.(t);
          return (
            <div
              key={t}
              id={`${listId}-${t}`}
              role="option"
              aria-selected={t === props.current}
              aria-disabled={off || undefined}
              className={`db-option${t === at ? ' active' : ''}${off ? ' disabled' : ''}`}
              onMouseEnter={() => !off && setActive(t)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => !off && props.onPick(t)}
            >
              <Icon size={16} className="db-type-icon" aria-hidden />
              <span className="db-option-text">{m.database.types[t]}</span>
              {t === props.current && <Check size={14} className="db-option-check" aria-hidden />}
            </div>
          );
        })}
        {shown.length === 0 && <div className="menu-empty">{m.database.noResults}</div>}
      </div>
    </Popover>
  );
}
