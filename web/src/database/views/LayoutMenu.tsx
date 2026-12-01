import { defaultView, LOAD_LIMITS, SUB_ITEM_DISPLAYS, VIEW_TYPES, type FullView, type Schema, type ViewType } from '@ernation/shared';
import { useId, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../../ui/Popover';
import { VIEW_ICONS } from './ViewTabs';

// "⋯ › Düzen" of a view (Plan 5 Task 3, `edit`): the view's type, where its rows open ("Sayfaları
// şurada aç": side peek, center peek, full page; Task 9 opens them) and its load limit (10, 25, 50,
// 100 or "Tümü"). Each choice is one `update` of the view. The type-specific sections (table,
// board, gallery, calendar, chart, form) are added by their renderer tasks. A table's (Task 5):
// "Bütün sütunları kaydır", "Dikey çizgileri göster" and, with sub-items on the database, how they
// show ("Alt öğeler": İç içe, Düz, Kapalı).

/**
 * The patch that turns `view` into a view of `type`: the type, and what that type cannot be without
 * when the view lacks it (a board's and a chart's group, a chart's and a form's settings; a first
 * chart's "Boş grupları gizle").
 */
export function typePatch(view: FullView, type: ViewType, schema: Schema): Partial<FullView> {
  const d = defaultView(type, schema, { id: view.id, name: view.name });
  return {
    type,
    ...((type === 'board' || type === 'chart') && !view.group_by && d.group_by ? { group_by: d.group_by } : {}),
    // A first chart hides empty groups through the group settings, as a new chart does (re-review N2).
    ...(type === 'chart' && !view.chart
      ? { chart: d.chart, group_settings: { ...view.group_settings, hide_empty: true }, sub_group_settings: { ...view.sub_group_settings, hide_empty: true } }
      : {}),
    ...(type === 'form' && !view.form ? { form: d.form } : {}),
  };
}

/** A titled group of a menu's radio items. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <>
      <div className="menu-heading" id={id}>
        {title}
      </div>
      <div role="group" aria-labelledby={id}>
        {children}
      </div>
    </>
  );
}

export function LayoutMenu(props: { anchor: Anchor; view: FullView; schema: Schema; onClose(): void; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mv = m.database.views;
  const { view } = props;
  const set = (patch: Partial<FullView>) => props.onPatch(patch);
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={mv.layout} width={260} className="db-layout-menu">
      <Section title={mv.viewType}>
      {VIEW_TYPES.map((t) => {
        const Icon = VIEW_ICONS[t];
        return (
          <MenuItem
            key={t}
            kind="radio"
            icon={<Icon size={16} />}
            label={mv.types[t]}
            checked={view.type === t}
            onSelect={() => view.type !== t && set(typePatch(view, t, props.schema))}
          />
        );
      })}
      </Section>
      <MenuDivider />
      <Section title={mv.openIn}>
      {(
        [
          ['side', mv.openSide],
          ['center', mv.openCenter],
          ['full', mv.openFull],
        ] as const
      ).map(([v, label]) => (
        <MenuItem key={v} kind="radio" label={label} checked={view.open_in === v} onSelect={() => view.open_in !== v && set({ open_in: v })} />
      ))}
      </Section>
      <MenuDivider />
      <Section title={mv.loadLimit}>
      {[...LOAD_LIMITS, null].map((n) => (
        <MenuItem key={n ?? 'all'} kind="radio" label={n === null ? mv.all : String(n)} checked={view.load_limit === n} onSelect={() => view.load_limit !== n && set({ load_limit: n })} />
      ))}
      </Section>
      {view.type === 'table' && <TableSection view={view} schema={props.schema} onPatch={set} />}
    </Popover>
  );
}

/** A table's own settings (Plan 5 Task 5). */
function TableSection({ view, schema, onPatch }: { view: FullView; schema: Schema; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mt = m.database.tableView;
  const t = view.table;
  return (
    <>
      <MenuDivider />
      <MenuItem kind="checkbox" label={mt.wrap} checked={t.wrap} onSelect={() => onPatch({ table: { ...t, wrap: !t.wrap } })} />
      <MenuItem kind="checkbox" label={mt.verticalLines} checked={t.vertical_lines} onSelect={() => onPatch({ table: { ...t, vertical_lines: !t.vertical_lines } })} />
      {schema.sub_items && (
        <>
          <MenuDivider />
          <Section title={mt.subItems}>
            {SUB_ITEM_DISPLAYS.map((d) => (
              <MenuItem key={d} kind="radio" label={mt.subItemModes[d]} checked={t.sub_items === d} onSelect={() => t.sub_items !== d && onPatch({ table: { ...t, sub_items: d } })} />
            ))}
          </Section>
        </>
      )}
    </>
  );
}
