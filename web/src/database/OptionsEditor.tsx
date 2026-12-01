import { OPTION_COLORS, randomId, type Option, type OptionColor, type PropertyDef, type SelectConfig, type StatusConfig, type StatusGroupId } from '@ernation/shared';
import { Check, GripVertical, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import { tagClass } from './cells';
import { ConfirmDialog } from './ConfirmDialog';
import { colorKeys, colorName } from './NumberSettings';

// The options of a select, multi-select or status (Plan 4 Task 11, parity §2.10 "Seçim", "Durum"):
// add ("Seçenek ekle"), rename, one of the 10 colours, drag to reorder (the order is the sort order
// of the property), delete. A status keeps its three fixed groups (Yapılacak, Sürüyor,
// Tamamlandı); options move between them by dragging or with the grip's arrows past a group's end,
// and one option is the default ("Varsayılan") a new row starts with.
// Each change is an edit (`OptionEdit`): shown here at once until its save answers, and sent by
// the menu, one after another, as the edit applied to the newest options known, with the version
// they came from (P4-R79 M2, P4-R81: a save built on an old version is rebuilt on the current one,
// so another person's change made meanwhile stays); a refused edit disappears. The server keeps the ids, so cells
// keep their tags, and clears the cells of a deleted option: a delete asks first, saying how many
// rows lose it (I2).

export type OptionProp = Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>;
type Group = { id: StatusGroupId; option_ids: string[] };
export type OptionModel = { options: Option[]; groups: Group[] | null; default: string | null };

/** One change to a property's options. `move`: before option `before` of `group` (null: the one list), or last. */
export type OptionEdit =
  | { k: 'add'; option: Option; group: StatusGroupId | null }
  | { k: 'update'; id: string; patch: Partial<Pick<Option, 'name' | 'color'>> }
  | { k: 'remove'; id: string }
  | { k: 'move'; id: string; group: StatusGroupId | null; before: string | null }
  | { k: 'default'; id: string };

export const modelOf = (p: OptionProp): OptionModel =>
  p.type === 'status'
    ? { options: p.config.options, groups: p.config.groups.map((g) => ({ ...g, option_ids: [...g.option_ids] })), default: p.config.default }
    : { options: p.config.options, groups: null, default: null };

/** The config the server takes: options in list order (a status's group by group), groups and default. */
export function configOf(m: OptionModel): SelectConfig | StatusConfig {
  if (!m.groups) return { options: m.options };
  const byId = new Map(m.options.map((o) => [o.id, o]));
  const ordered = m.groups.flatMap((g) => g.option_ids.flatMap((id) => byId.get(id) ?? []));
  const dflt = m.default && byId.has(m.default) ? m.default : (m.groups.find((g) => g.option_ids.length)?.option_ids[0] ?? ordered[0]?.id ?? '');
  return { options: ordered, groups: m.groups, default: dflt };
}

/** `ids` with `id` placed before `before` (last when `before` is null or gone). */
function placed(ids: string[], id: string, before: string | null): string[] {
  const out = ids.filter((x) => x !== id);
  const at = before === null ? -1 : out.indexOf(before);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

/** `edit` applied to `m` (pure). An edit of an option that is gone changes nothing. */
export function applyOptionEdit(m: OptionModel, edit: OptionEdit): OptionModel {
  const has = (id: string) => m.options.some((o) => o.id === id);
  switch (edit.k) {
    case 'add': {
      if (has(edit.option.id) || m.options.some((o) => o.name === edit.option.name)) return m;
      const groups = m.groups?.map((g) => (g.id === (edit.group ?? 'to_do') ? { ...g, option_ids: [...g.option_ids, edit.option.id] } : g)) ?? null;
      return { ...m, options: [...m.options, edit.option], groups };
    }
    case 'update': {
      if (!has(edit.id)) return m;
      if (edit.patch.name !== undefined && m.options.some((o) => o.name === edit.patch.name && o.id !== edit.id)) return m;
      return { ...m, options: m.options.map((o) => (o.id === edit.id ? { ...o, ...edit.patch } : o)) };
    }
    case 'remove':
      return {
        options: m.options.filter((o) => o.id !== edit.id),
        groups: m.groups?.map((g) => ({ ...g, option_ids: g.option_ids.filter((x) => x !== edit.id) })) ?? null,
        default: m.default === edit.id ? null : m.default,
      };
    case 'move': {
      if (!has(edit.id)) return m;
      if (!m.groups) {
        const order = placed(m.options.map((o) => o.id), edit.id, edit.before);
        const byId = new Map(m.options.map((o) => [o.id, o]));
        return { ...m, options: order.map((id) => byId.get(id)!) };
      }
      const to = edit.group ?? 'to_do';
      return { ...m, groups: m.groups.map((g) => (g.id === to ? { ...g, option_ids: placed(g.option_ids, edit.id, edit.before) } : { ...g, option_ids: g.option_ids.filter((x) => x !== edit.id) })) };
    }
    case 'default':
      return has(edit.id) ? { ...m, default: edit.id } : m;
  }
}

/** Option names hold no comma (the server refuses them): the full-width comma looks the same. */
const cleanOption = (s: string) => s.trim().replace(/,/g, '，');

export function OptionsEditor(props: {
  prop: OptionProp;
  /** Sends one edit; false when it was refused (the editor then shows the property as the server has it). */
  onEdit(edit: OptionEdit): Promise<boolean>;
  /** How many rows (that the reader sees) hold an option. */
  countRows(optionId: string): Promise<number>;
}) {
  const { prop } = props;
  const m = useT();
  const o = m.database.options;
  const id = useId();
  // What shows: the property as the store holds it, with the edits whose save has not answered yet
  // on top (N2: a first edit's answer never hides a second one still on its way). An answered
  // edit leaves the list: by then the store holds it, or it was refused and is gone.
  const [pending, setPending] = useState<{ n: number; edit: OptionEdit }[]>([]);
  const counter = useRef(0);
  const model = useMemo(() => pending.reduce((m, p) => applyOptionEdit(m, p.edit), modelOf(prop)), [prop, pending]);
  const [adding, setAdding] = useState<StatusGroupId | 'all' | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const [removing, setRemoving] = useState<{ option: Option; rows: number | null } | null>(null);
  const dragged = useRef<string | null>(null);

  const change = (edit: OptionEdit) => {
    const n = ++counter.current;
    setPending((list) => [...list, { n, edit }]);
    void props.onEdit(edit).finally(() => setPending((list) => list.filter((p) => p.n !== n)));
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
    change({ k: 'add', option, group: group === 'all' ? null : group });
  };
  const askRemove = (option: Option) => {
    setEditing(null);
    setRemoving({ option, rows: null });
    props.countRows(option.id).then(
      (rows) => setRemoving((r) => (r?.option.id === option.id ? { ...r, rows } : r)),
      () => setRemoving((r) => (r?.option.id === option.id ? { ...r, rows: -1 } : r)),
    );
  };
  /** Moves `optId` into `group` before position `at` of that group's list as shown. */
  const move = (optId: string, group: StatusGroupId | null, at: number) => {
    const ids = sections.find((s) => s.group === group)?.ids ?? [];
    const before = ids.slice(at).find((x) => x !== optId) ?? null;
    const from = sections.find((s) => s.ids.includes(optId));
    if (from?.group === group && (ids[ids.indexOf(optId) + 1] ?? null) === before) return;
    change({ k: 'move', id: optId, group, before });
  };

  const onDrop = (e: DragEvent, group: StatusGroupId | null, at: number) => {
    const optId = dragged.current ?? e.dataTransfer.getData('text/plain');
    dragged.current = null;
    if (!optId || !byId.has(optId)) return;
    e.preventDefault();
    e.stopPropagation();
    move(optId, group, at);
  };
  /** The grip's arrows: up or down in the list; past a status group's end into the next group. */
  const onGripKey = (e: KeyboardEvent<HTMLButtonElement>, group: StatusGroupId | null, ids: string[], optId: string) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const up = e.key === 'ArrowUp';
    const i = ids.indexOf(optId);
    const g = sections.findIndex((s) => s.group === group);
    if (up && i > 0) move(optId, group, i - 1);
    else if (!up && i < ids.length - 1) move(optId, group, i + 2);
    else if (up && g > 0) move(optId, sections[g - 1]!.group, sections[g - 1]!.ids.length);
    else if (!up && g < sections.length - 1) move(optId, sections[g + 1]!.group, 0);
    else return;
    // The row is drawn again in its new place: its grip takes the focus back.
    const root = e.currentTarget.closest('[data-testid="options-editor"]');
    requestAnimationFrame(() => root?.querySelector<HTMLElement>(`[data-grip="${CSS.escape(optId)}"]`)?.focus());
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
                    <button type="button" className="db-opt-grip" data-grip={optId} aria-label={o.drag(opt.name)} title={o.drag(opt.name)} onKeyDown={(e) => onGripKey(e, group, ids, optId)}>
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
            if (clean && clean !== editingOption.name && !model.options.some((x) => x.name === clean)) change({ k: 'update', id: editing.id, patch: { name: clean } });
          }}
          onColor={(color) => change({ k: 'update', id: editing.id, patch: { color } })}
          onDefault={() => change({ k: 'default', id: editing.id })}
          onRemove={() => askRemove(editingOption)}
          onClose={() => setEditing(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          label={o.removeTitle}
          text={o.removeText(removing.option.name, removing.rows !== null && removing.rows >= 0 ? removing.rows : null)}
          action={o.remove}
          danger
          disabled={removing.rows === null}
          onCancel={() => setRemoving(null)}
          onConfirm={async () => {
            // A refusal shows in the property menu, which stays open under this window.
            await props.onEdit({ k: 'remove', id: removing.option.id });
            setRemoving(null);
          }}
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
      <div role="radiogroup" aria-labelledby={`${id}-colors`} onKeyDown={(e) => colorKeys(e, props.option.color, props.onColor)}>
        {OPTION_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={props.option.color === c}
            tabIndex={props.option.color === c ? 0 : -1}
            className="menu-item"
            onClick={() => props.onColor(c)}
          >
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
