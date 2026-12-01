import { randomId, type PropertyType, type Schema, type StatusConfig } from '@ernation/shared';
import {
  AlignLeft,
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
import { useState } from 'react';
import { errorText, useT, type Messages } from '../i18n';
import { MenuItem, Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import type { DbEdit } from './PropertyMenu';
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

/** The 22 types in the order of parity §2.10's table (the type menu's order). */
export const TYPE_ORDER: readonly PropertyType[] = [
  'title', 'rich_text', 'number', 'select', 'multi_select', 'status', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone',
  'formula', 'relation', 'rollup', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by', 'unique_id', 'place',
];
/** What "+" offers: every type but the title (a database has exactly one). */
export const ADDABLE_TYPES: readonly PropertyType[] = TYPE_ORDER.filter((t) => t !== 'title');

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
            ...(input.two_way ? { two_way: true, partner_name: input.partner_name } : {}),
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
              void add('relation', {
                name: uniqueName(names, targetTitle || m.database.types.relation),
                config: { target, limit: relation.limit },
                two_way: relation.two_way && target !== db.id,
                partner_name: db.title || m.untitled,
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
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={m.database.menu.add} placement="bottom-end" className="db-type-menu" width={260}>
      {ADDABLE_TYPES.map((t) => {
        const Icon = TYPE_ICONS[t];
        return (
          <MenuItem
            key={t}
            icon={<Icon size={16} />}
            label={m.database.types[t]}
            disabled={busy || (t === 'unique_id' && hasUid)}
            onSelect={() => {
              if (t === 'relation' || t === 'rollup') setStep(t);
              else void add(t);
            }}
          />
        );
      })}
    </Popover>
  );
}
