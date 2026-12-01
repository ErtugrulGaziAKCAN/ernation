import { type Condition, type Filter, type PropertyDef } from '@ernation/shared';
import { Ellipsis, ListFilterPlus, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../../i18n';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../../ui/Popover';
import { TYPE_ICONS } from '../AddProperty';
import { addGroup, addRule, canAddGroup, canAddRule, isGroup, itemsOf, joinOf, newRule, removeAt, replaceAt, setJoin, turnIntoGroup, type Join, type Path } from '../filter-model';
import { FilterRule, type RuleEnv } from './FilterRule';

// The filter menu (Plan 5 Task 4, parity §2.12 "Basit filtre", "Gelişmiş filtre"): "Filtre"
// lists the properties to filter by and "Gelişmiş filtre ekle"; the advanced editor shows the whole
// filter as rows ("Nerede", then "Ve"/"Veya", the join chosen on the second row of each group), each
// rule with "⋯" (Filtreyi sil, Gruba dönüştür) and each group with "Kural ekle" and "Filtre grubu
// ekle" (disabled at the third level: no fourth, parity "arayüzde 3 seviye iç içe"). Every change
// is the reader's draft (the caller's `onChange`).

/** "Filtre" and "Sıralama ekle": the properties to pick from; with `onAdvanced`, "Gelişmiş filtre ekle" after them. */
export function PropertyMenu(props: { anchor: Anchor; label: string; properties: readonly PropertyDef[]; onPick(prop: PropertyDef): void; onAdvanced?: () => void; onClose(): void }) {
  const m = useT();
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={props.label} width={260} className="db-property-menu">
      <div className="db-menu-scroll">
        {props.properties.map((p) => {
          const Icon = TYPE_ICONS[p.type];
          return <MenuItem key={p.id} icon={<Icon size={16} />} label={p.name} onSelect={() => props.onPick(p)} />;
        })}
      </div>
      {props.onAdvanced && (
        <>
          <MenuDivider />
          <MenuItem icon={<ListFilterPlus size={16} />} label={m.database.filters.addAdvanced} onSelect={props.onAdvanced} />
        </>
      )}
    </Popover>
  );
}

/** A nested group's "⋯": Filtreyi sil (the group and its rules). */
function FilterGroupMenu({ onRemove }: { onRemove(): void }) {
  const m = useT();
  const f = m.database.filters;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button type="button" className="icon-button db-rule-more" aria-label={f.groupMenu} title={f.groupMenu} aria-haspopup="menu" aria-expanded={!!anchor} onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}>
        <Ellipsis size={16} aria-hidden />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={f.groupMenu} placement="bottom-end" width={220}>
          <MenuItem
            icon={<Trash2 size={16} />}
            label={f.delete}
            danger
            onSelect={() => {
              setAnchor(null);
              onRemove();
            }}
          />
        </Popover>
      )}
    </>
  );
}

function GroupRows(props: { env: RuleEnv; root: Filter; node: Filter; path: Path; first: PropertyDef; onChange(f: Filter | null): void }) {
  const m = useT();
  const f = m.database.filters;
  const { env, root, node, path } = props;
  if (!isGroup(node)) return null;
  const join = joinOf(node);
  const items = itemsOf(node);
  const label = (j: Join) => (j === 'or' ? f.or : f.and);
  const level = path.length + 1;
  return (
    <div className={`db-filter-group level-${level}`} role="group" aria-label={level === 1 ? m.database.views.filter : label(join)} data-testid="db-filter-group" data-level={level}>
      {items.map((item, i) => {
        const at = [...path, i];
        return (
          <div className="db-filter-row" key={i}>
            <div className="db-filter-lead">
              {i === 0 ? (
                <span>{f.where}</span>
              ) : i === 1 ? (
                <select className="text-input db-rule-select" aria-label={f.join} data-testid="db-filter-join" value={join} onChange={(e) => props.onChange(setJoin(root, path, e.currentTarget.value as Join))}>
                  <option value="and">{f.and}</option>
                  <option value="or">{f.or}</option>
                </select>
              ) : (
                <span>{label(join)}</span>
              )}
            </div>
            {isGroup(item) ? (
              <div className="db-filter-nested">
                <GroupRows {...props} node={item} path={at} />
                <FilterGroupMenu onRemove={() => props.onChange(removeAt(root, at))} />
              </div>
            ) : (
              <FilterRule
                env={env}
                condition={item as Condition}
                layout="row"
                onChange={(c) => props.onChange(replaceAt(root, at, c))}
                onRemove={() => props.onChange(removeAt(root, at))}
                onTurnIntoGroup={() => props.onChange(turnIntoGroup(root, at))}
                canTurnIntoGroup={turnIntoGroup(root, at) !== root}
                onProperty={(p) => props.onChange(replaceAt(root, at, newRule(p, env.types.get(p.id))))}
              />
            )}
          </div>
        );
      })}
      <div className="db-filter-actions">
        <button
          type="button"
          className="link-button db-filter-add"
          data-testid="db-filter-add-rule"
          disabled={!canAddRule(root)}
          onClick={() => props.onChange(addRule(root, path, newRule(props.first, env.types.get(props.first.id))))}
        >
          <Plus size={14} aria-hidden />
          {f.addRule}
        </button>
        <button
          type="button"
          className="link-button db-filter-add"
          data-testid="db-filter-add-group"
          disabled={!canAddGroup(root, path)}
          onClick={() => props.onChange(addGroup(root, path, newRule(props.first, env.types.get(props.first.id))))}
        >
          <Plus size={14} aria-hidden />
          {f.addGroup}
        </button>
      </div>
    </div>
  );
}

/** The advanced editor: the whole filter as nested rows. Removing its last rule leaves no filter. */
export function AdvancedFilter(props: { anchor: Anchor; env: RuleEnv; filter: Filter | null; onChange(f: Filter | null): void; onClose(): void }) {
  const m = useT();
  const first = props.env.properties[0];
  if (!first) return null;
  // The root is always a group here: a bare condition shows as the first row of an "and".
  const root: Filter = props.filter === null ? { and: [] } : isGroup(props.filter) ? props.filter : { and: [props.filter] };
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={m.database.views.filter} width={720} className="db-popover db-filter-advanced">
      <GroupRows env={props.env} root={root} node={root} path={[]} first={first} onChange={(f) => props.onChange(f && isGroup(f) && itemsOf(f).length === 0 ? null : f)} />
    </Popover>
  );
}
