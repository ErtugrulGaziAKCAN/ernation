import { OPTION_COLORS, randomId, type Option, type OptionColor, type PropertyDef, type SelectConfig, type StatusConfig, type StatusGroupId } from '@ernation/shared';
import { Check, GripVertical, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import { tagClass } from './cells';
import { colorName } from './NumberSettings';

// The options of a select, multi-select or status (Plan 4 Task 11, parity §2.10 "Seçim", "Durum"):
// add ("Seçenek ekle"), rename, one of the 10 colours, drag to reorder (the order is the sort order
// of the property), delete. A status keeps its three fixed groups (Yapılacak, Sürüyor,
// Tamamlandı); options move between them by dragging, and one option is the default ("Varsayılan")
// a new row starts with. Each change is shown at once and sent as the property's whole options
// (with a status's groups and default); the server keeps the ids, so cells keep their tags, and
// clears the cells of a deleted option. The grip also moves an option with the arrow keys.

type OptionProp = Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>;
type Model = { options: Option[]; groups: { id: StatusGroupId; option_ids: string[] }[] | null; default: string | null };

const modelOf = (p: OptionProp): Model =>
  p.type === 'status'
    ? { options: p.config.options, groups: p.config.groups.map((g) => ({ ...g, option_ids: [...g.option_ids] })), default: p.config.default }
    : { options: p.config.options, groups: null, default: null };

/** The config the server takes: options in list order (a status's group by group), groups and default. */
function configOf(m: Model): SelectConfig | StatusConfig {
  if (!m.groups) return { options: m.options };
  const byId = new Map(m.options.map((o) => [o.id, o]));
  const ordered = m.groups.flatMap((g) => g.option_ids.map((id) => byId.get(id)!).filter(Boolean));
  const dflt = m.default && byId.has(m.default) ? m.default : (m.groups.find((g) => g.option_ids.length)?.option_ids[0] ?? ordered[0]!.id);
  return { options: ordered, groups: m.groups, default: dflt };
}

/** Option names hold no comma (the server refuses them): the full-width comma looks the same. */
const cleanOption = (s: string) => s.trim().replace(/,/g, '，');

export function OptionsEditor({ prop, onChange }: { prop: OptionProp; onChange(config: SelectConfig | StatusConfig): void }) {
  const m = useT();
  const o = m.database.options;
  const id = useId();
  const [model, setModel] = useState<Model>(() => modelOf(prop));
  // The server's answer (or another person's change) replaces what this editor shows.
  const serverKey = JSON.stringify(prop.config);
  useEffect(() => setModel(modelOf(prop)), [serverKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [adding, setAdding] = useState<StatusGroupId | 'all' | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const dragged = useRef<string | null>(null);

  const change = (next: Model) => {
    setModel(next);
    onChange(configOf(next));
  };
  const sections: { group: StatusGroupId | null; ids: string[] }[] = model.groups
    ? model.groups.map((g) => ({ group: g.id, ids: g.option_ids }))
    : [{ group: null, ids: model.options.map((x) => x.id) }];
  const byId = new Map(model.options.map((x) => [x.id, x]));

  const add = (group: StatusGroupId | 'all') => {
    const name = cleanOption(draft);
    setDraft('');
    if (!name || model.options.some((x) => x.name === name)) return;
    const option: Option = { id: randomId(), name, color: model.groups ? 'default' : OPTION_COLORS[(model.options.length + 1) % OPTION_COLORS.length]! };
    const groups = model.groups && group !== 'all' ? model.groups.map((g) => (g.id === group ? { ...g, option_ids: [...g.option_ids, option.id] } : g)) : model.groups;
    change({ ...model, options: [...model.options, option], groups });
  };
  const update = (optId: string, patch: Partial<Option>) => change({ ...model, options: model.options.map((x) => (x.id === optId ? { ...x, ...patch } : x)) });
  const remove = (optId: string) => {
    setEditing(null);
    change({
      options: model.options.filter((x) => x.id !== optId),
      groups: model.groups?.map((g) => ({ ...g, option_ids: g.option_ids.filter((x) => x !== optId) })) ?? null,
      default: model.default === optId ? null : model.default,
    });
  };
  /** Moves option `optId` into `group` (null: the one list) before index `at` of that list. */
  const move = (optId: string, group: StatusGroupId | null, at: number) => {
    if (!model.groups) {
      const list = model.options.filter((x) => x.id !== optId);
      const from = model.options.findIndex((x) => x.id === optId);
      const to = Math.max(0, Math.min(list.length, from < at ? at - 1 : at));
      list.splice(to, 0, byId.get(optId)!);
      if (list.every((x, i) => x.id === model.options[i]!.id)) return;
      change({ ...model, options: list });
      return;
    }
    const before = model.groups.find((g) => g.option_ids.includes(optId));
    const groups = model.groups.map((g) => {
      const ids = g.option_ids.filter((x) => x !== optId);
      if (g.id !== group) return { ...g, option_ids: ids };
      const from = g.option_ids.indexOf(optId);
      const to = Math.max(0, Math.min(ids.length, from >= 0 && from < at ? at - 1 : at));
      ids.splice(to, 0, optId);
      return { ...g, option_ids: ids };
    });
    if (before && before.id === group && JSON.stringify(groups) === JSON.stringify(model.groups)) return;
    change({ ...model, groups });
  };

  const onDrop = (e: DragEvent, group: StatusGroupId | null, at: number) => {
    const optId = dragged.current ?? e.dataTransfer.getData('text/plain');
    dragged.current = null;
    if (!optId || !byId.has(optId)) return;
    e.preventDefault();
    e.stopPropagation();
    move(optId, group, at);
  };
  const onGripKey = (e: KeyboardEvent<HTMLButtonElement>, group: StatusGroupId | null, ids: string[], optId: string) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const i = ids.indexOf(optId);
    const to = e.key === 'ArrowUp' ? i - 1 : i + 2;
    if (to < 0 || to > ids.length) return;
    move(optId, group, to);
    const target = e.currentTarget;
    requestAnimationFrame(() => target.isConnected && target.focus());
  };

  const editingOption = editing ? byId.get(editing.id) : undefined;
  return (
    <div className="db-options-editor" data-testid="options-editor">
      {sections.map(({ group, ids }) => {
        const label = group ? m.database.status.groups[group] : o.title;
        const addKey = group ?? 'all';
        return (
          <section key={group ?? 'all'} className="db-opt-section" aria-labelledby={`${id}-${addKey}`}>
            <div className="db-opt-head">
              <span className="field-label" id={`${id}-${addKey}`}>
                {label}
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label={group ? `${o.add}: ${label}` : o.add}
                title={o.add}
                onClick={() => {
                  setDraft('');
                  setAdding(adding === addKey ? null : addKey);
                }}
              >
                <Plus size={16} aria-hidden />
              </button>
            </div>
            <ul className="db-opt-list" onDragOver={(e) => e.preventDefault()} onDrop={(e) => onDrop(e, group, ids.length)}>
              {ids.map((optId, i) => {
                const opt = byId.get(optId);
                if (!opt) return null;
                return (
                  <li
                    key={optId}
                    className="db-opt-row"
                    data-option={opt.name}
                    draggable
                    onDragStart={(e) => {
                      dragged.current = optId;
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', optId);
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      onDrop(e, group, e.clientY < r.top + r.height / 2 ? i : i + 1);
                    }}
                  >
                    <button type="button" className="db-opt-grip" aria-label={o.drag(opt.name)} title={o.drag(opt.name)} onKeyDown={(e) => onGripKey(e, group, ids, optId)}>
                      <GripVertical size={14} aria-hidden />
                    </button>
                    <span className="db-opt-tag">
                      <span className={tagClass(opt.color)}>{opt.name}</span>
                      {model.default === optId && <span className="db-opt-default">{o.default}</span>}
                    </span>
                    <button
                      type="button"
                      className="icon-button db-opt-more"
                      aria-label={o.edit(opt.name)}
                      title={o.edit(opt.name)}
                      aria-haspopup="dialog"
                      aria-expanded={editing?.id === optId}
                      onClick={(e) => setEditing(editing?.id === optId ? null : { id: optId, anchor: e.currentTarget })}
                    >
                      <MoreHorizontal size={16} aria-hidden />
                    </button>
                  </li>
                );
              })}
            </ul>
            {adding === addKey && (
              <input
                className="text-input db-opt-new"
                aria-label={o.newName}
                placeholder={o.newName}
                value={draft}
                autoFocus
                onChange={(e) => setDraft(e.currentTarget.value)}
                onBlur={() => {
                  add(addKey);
                  setAdding(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    add(addKey);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setDraft('');
                    setAdding(null);
                  }
                }}
              />
            )}
          </section>
        );
      })}
      {editing && editingOption && (
        <OptionMenu
          key={editing.id}
          option={editingOption}
          anchor={editing.anchor}
          isDefault={model.default === editing.id}
          status={!!model.groups}
          last={model.options.length === 1 && !!model.groups}
          onRename={(name) => {
            const clean = cleanOption(name);
            if (clean && clean !== editingOption.name && !model.options.some((x) => x.name === clean)) update(editing.id, { name: clean });
          }}
          onColor={(color) => update(editing.id, { color })}
          onDefault={() => change({ ...model, default: editing.id })}
          onRemove={() => remove(editing.id)}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function OptionMenu(props: {
  option: Option;
  anchor: HTMLElement;
  isDefault: boolean;
  status: boolean;
  /** The status's only option (a status needs one). */
  last: boolean;
  onRename(name: string): void;
  onColor(c: OptionColor): void;
  onDefault(): void;
  onRemove(): void;
  onClose(): void;
}) {
  const m = useT();
  const o = m.database.options;
  const [name, setName] = useState(props.option.name);
  const id = useId();
  const commit = () => props.onRename(name);
  // The name is kept when the menu closes without Enter or a blur (Escape, a press outside).
  const pending = useRef(commit);
  pending.current = commit;
  useEffect(() => () => pending.current(), []);
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={o.edit(props.option.name)} className="db-popover db-opt-menu" width={240}>
      <input
        className="text-input db-opt-name"
        aria-label={o.newName}
        value={name}
        autoFocus
        onChange={(e) => setName(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          commit();
          props.onClose();
        }}
      />
      <button type="button" className="menu-item danger" disabled={props.last} onClick={props.onRemove}>
        <span className="menu-icon">
          <Trash2 size={16} aria-hidden />
        </span>
        <span className="menu-label">{o.remove}</span>
      </button>
      {props.status && !props.isDefault && (
        <button type="button" className="menu-item" onClick={props.onDefault}>
          <span className="menu-icon">
            <Check size={16} aria-hidden />
          </span>
          <span className="menu-label">{o.makeDefault}</span>
        </button>
      )}
      <div className="menu-divider" role="separator" />
      <div className="menu-heading" id={`${id}-colors`}>
        {o.colors}
      </div>
      <div role="radiogroup" aria-labelledby={`${id}-colors`}>
        {OPTION_COLORS.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={props.option.color === c} className="menu-item" onClick={() => props.onColor(c)}>
            <span className="menu-icon">
              <span className={`db-swatch small tag-${c}`} aria-hidden />
            </span>
            <span className="menu-label">{colorName(m, c)}</span>
            <span className="menu-check">{props.option.color === c && <Check size={16} aria-hidden />}</span>
          </button>
        ))}
      </div>
    </Popover>
  );
}

