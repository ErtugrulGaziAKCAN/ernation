import { defaultView, isDateLike, LOAD_LIMITS, SUB_ITEM_DISPLAYS, VIEW_TYPES, type CardPreview, type CardSize, type FType, type FullView, type Schema, type ViewType } from '@ernation/shared';
import { useId, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../../ui/Popover';
import { VIEW_ICONS } from './ViewTabs';

// "⋯ › Düzen" of a view (Plan 5 Task 3, `edit`): the view's type, where its rows open ("Sayfaları
// şurada aç": side peek, center peek, full page; Task 9 opens them) and its load limit (10, 25, 50,
// 100 or "Tümü"). Each choice is one `update` of the view. The type-specific sections (table,
// board, gallery, calendar, chart, form) are added by their renderer tasks. A table's (Task 5):
// "Bütün sütunları kaydır", "Dikey çizgileri göster" and, with sub-items on the database, how they
// show ("Alt öğeler": İç içe, Düz, Kapalı). A board's (Task 6): "Kart önizlemesi" (Yok, Sayfa kapağı,
// Sayfa içeriği, Dosyalar ve medya, and which files property), "Kart boyutu", "Görseli sığdır",
// "Renkli sütunlar" and "Sütun hesabı" (Yok or a count; a column's "⋯ › Hesapla" picks any). A list
// shows sub-items as a table does. A calendar's (Task 13): "Takvimi şuna göre göster" (its
// date-like properties; with none, "Tarih alanı ekle"), "Varsayılan görünüm" (Ay, Hafta) and "Hafta
// sonlarını göster".
// A gallery's (Task 12): "Kart önizlemesi" (Yok, Sayfa kapağı, Sayfa içeriği, and "Dosyalar ve medya:
// <alan>" for each files property), "Kart boyutu", "Görseli sığdır" and "Sayfa adını göster".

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
    // A calendar needs a date property: the first date one, as a new calendar starts.
    ...(type === 'calendar' && !view.calendar.date_property && d.calendar.date_property ? { calendar: { ...view.calendar, date_property: d.calendar.date_property } } : {}),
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

export function LayoutMenu(props: {
  anchor: Anchor;
  view: FullView;
  schema: Schema;
  /** The formulas' result types (db-store `formulaTypesOf`): a calendar may show by a date formula. */
  types?: ReadonlyMap<string, FType>;
  onClose(): void;
  onPatch(patch: Partial<FullView>): void;
  /** A calendar's "Tarih alanı ekle" (adds a date property through the schema writer, F17). */
  onAddDateProperty?: () => void;
}) {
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
      {view.type === 'gallery' && <GallerySection view={view} schema={props.schema} onPatch={set} />}
      {view.type === 'list' && props.schema.sub_items && <SubItemsSection view={view} onPatch={set} />}
      {view.type === 'board' && <BoardSection view={view} schema={props.schema} onPatch={set} />}
      {view.type === 'calendar' && (
        <CalendarSection
          view={view}
          schema={props.schema}
          types={props.types ?? new Map()}
          onPatch={set}
          onAddDateProperty={
            props.onAddDateProperty &&
            (() => {
              props.onClose();
              props.onAddDateProperty!();
            })
          }
        />
      )}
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

/** How a list shows sub-items (the table's setting, Task 6). */
function SubItemsSection({ view, onPatch }: { view: FullView; onPatch(patch: Partial<FullView>): void }) {
  const mt = useT().database.tableView;
  const t = view.table;
  return (
    <>
      <MenuDivider />
      <Section title={mt.subItems}>
        {SUB_ITEM_DISPLAYS.map((d) => (
          <MenuItem key={d} kind="radio" label={mt.subItemModes[d]} checked={t.sub_items === d} onSelect={() => t.sub_items !== d && onPatch({ table: { ...t, sub_items: d } })} />
        ))}
      </Section>
    </>
  );
}

const PREVIEWS: readonly CardPreview[] = ['none', 'cover', 'content', 'files'];
const SIZES: readonly CardSize[] = ['small', 'medium', 'large'];

/** A board's own settings (Plan 5 Task 6). */
function BoardSection({ view, schema, onPatch }: { view: FullView; schema: Schema; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mb = m.database.boardView;
  const b = view.board;
  const set = (patch: Partial<FullView['board']>) => onPatch({ board: { ...b, ...patch } });
  const files = schema.properties.filter((p) => p.type === 'files');
  const calc = b.column_calc;
  const counting = calc?.fn === 'count' && calc.property === 'title';
  const calcProp = calc ? schema.properties.find((p) => p.id === calc.property) : undefined;
  return (
    <>
      <MenuDivider />
      <Section title={mb.preview}>
        {PREVIEWS.map((p) => (
          <MenuItem key={p} kind="radio" label={mb.previews[p]} checked={b.preview === p} onSelect={() => b.preview !== p && set({ preview: p })} />
        ))}
      </Section>
      {b.preview === 'files' && files.length > 1 && (
        <Section title={mb.filesProperty}>
          {files.map((p, i) => {
            const on = b.files_property === p.id || (b.files_property === null && i === 0);
            return <MenuItem key={p.id} kind="radio" label={p.name} checked={on} onSelect={() => !on && set({ files_property: p.id })} />;
          })}
        </Section>
      )}
      <MenuDivider />
      <Section title={mb.size}>
        {SIZES.map((x) => (
          <MenuItem key={x} kind="radio" label={mb.sizes[x]} checked={b.size === x} onSelect={() => b.size !== x && set({ size: x })} />
        ))}
      </Section>
      <MenuDivider />
      <MenuItem kind="checkbox" label={mb.fitImage} checked={b.fit_image} onSelect={() => set({ fit_image: !b.fit_image })} />
      <MenuItem
        kind="checkbox"
        label={mb.colored}
        checked={view.group_settings.colored}
        onSelect={() => onPatch({ group_settings: { ...view.group_settings, colored: !view.group_settings.colored } })}
      />
      <MenuDivider />
      <Section title={mb.columnCalc}>
        <MenuItem kind="radio" label={mb.none} checked={!calc} onSelect={() => calc && set({ column_calc: null })} />
        <MenuItem kind="radio" label={m.database.rollup.functions.count} checked={counting} onSelect={() => !counting && set({ column_calc: { fn: 'count', property: 'title' } })} />
        {calc && !counting && calcProp && <MenuItem kind="radio" label={`${m.database.rollup.functions[calc.fn]} · ${calcProp.name}`} checked onSelect={() => undefined} />}
      </Section>
    </>
  );
}

/** A calendar's own settings (Plan 5 Task 13). */
function CalendarSection(props: { view: FullView; schema: Schema; types: ReadonlyMap<string, FType>; onPatch(patch: Partial<FullView>): void; onAddDateProperty?: () => void }) {
  const m = useT();
  const mc = m.database.calendar;
  const c = props.view.calendar;
  const dateLike = props.schema.properties.filter((p) => isDateLike(p, props.types));
  return (
    <>
      <MenuDivider />
      <Section title={mc.showBy}>
        {dateLike.map((p) => (
          <MenuItem key={p.id} kind="radio" label={p.name} checked={c.date_property === p.id} onSelect={() => c.date_property !== p.id && props.onPatch({ calendar: { ...c, date_property: p.id } })} />
        ))}
        {dateLike.length === 0 && props.onAddDateProperty && <MenuItem label={mc.addDateProperty} onSelect={props.onAddDateProperty} />}
      </Section>
      <MenuDivider />
      <Section title={mc.defaultView}>
        {(['month', 'week'] as const).map((mode) => (
          <MenuItem key={mode} kind="radio" label={mode === 'month' ? mc.month : mc.week} checked={c.mode === mode} onSelect={() => c.mode !== mode && props.onPatch({ calendar: { ...c, mode } })} />
        ))}
      </Section>
      <MenuDivider />
      <MenuItem kind="checkbox" label={mc.showWeekends} checked={c.show_weekends} onSelect={() => props.onPatch({ calendar: { ...c, show_weekends: !c.show_weekends } })} />
    </>
  );
}

/** A gallery's own settings (Plan 5 Task 12). */
function GallerySection({ view, schema, onPatch }: { view: FullView; schema: Schema; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mg = m.database.galleryView;
  const g = view.gallery;
  const set = (patch: Partial<FullView['gallery']>) => onPatch({ gallery: { ...g, ...patch } });
  const files = schema.properties.filter((p) => p.type === 'files');
  // "Dosyalar ve medya" without a property shows the first files property.
  const filesShown = g.preview === 'files' ? (g.files_property ?? files[0]?.id ?? null) : null;
  return (
    <>
      <MenuDivider />
      <Section title={mg.preview}>
        {(
          [
            ['none', mg.none],
            ['cover', mg.cover],
            ['content', mg.content],
          ] as const
        ).map(([v, label]) => (
          <MenuItem key={v} kind="radio" label={label} checked={g.preview === v} onSelect={() => g.preview !== v && set({ preview: v })} />
        ))}
        {files.map((p) => (
          <MenuItem key={p.id} kind="radio" label={mg.files(p.name)} checked={filesShown === p.id} onSelect={() => filesShown !== p.id && set({ preview: 'files', files_property: p.id })} />
        ))}
      </Section>
      <MenuDivider />
      <Section title={mg.size}>
        {SIZES.map((size) => (
          <MenuItem key={size} kind="radio" label={mg.sizes[size]} checked={g.size === size} onSelect={() => g.size !== size && set({ size })} />
        ))}
      </Section>
      <MenuDivider />
      <MenuItem kind="checkbox" label={mg.fitImage} checked={g.fit_image} onSelect={() => set({ fit_image: !g.fit_image })} />
      <MenuItem kind="checkbox" label={mg.showTitle} checked={g.show_title} onSelect={() => set({ show_title: !g.show_title })} />
    </>
  );
}
