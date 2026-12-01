import { MAX_PINNED, MAX_SECTION_NAME, MAX_SECTIONS, normalizeLayout, type LayoutVisibility, type PropertyDef, type RowLayout, type Schema } from '@ernation/shared';
import { Pin, PinOff, Plus, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../api';
import { errorText, useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { toast } from '../ui/toast';
import { PropertyName } from './Table';

// "Sayfa düzeni" (Plan 5 Task 9, the database settings menu, `edit` on an unlocked database): one
// layout for every row page of the database, like Notion's "Customize page". Each property can be
// pinned to the header (at most 4), put in a section, shown always, only when it holds a value, or
// never; a relation shows as chips or as a table. Sections are added, named and removed here; the
// properties in no section form the first one. Every change is saved at once (PATCH
// /api/databases/:id/layout); a refusal is said in a toast and the editor goes back.

/** The layout with `id` moved: pinned, or into `section` (null: the first, unnamed one). */
export function placeProperty(layout: RowLayout, id: string, to: { pinned: true } | { section: string | null }): RowLayout {
  const sections = layout.sections.map((s) => ({ ...s, properties: s.properties.filter((p) => p !== id) }));
  const pinned = layout.pinned.filter((p) => p !== id);
  if ('pinned' in to) return { ...layout, pinned: [...pinned, id], sections };
  return { ...layout, pinned, sections: sections.map((s) => (s.id === to.section ? { ...s, properties: [...s.properties, id] } : s)) };
}

export function RowLayoutEditor(props: { dbId: string; schema: Schema; layout: unknown; onClose(): void; onSaved?(layout: RowLayout): void }) {
  const m = useT();
  const ml = m.database.rowLayout;
  const id = useId();
  const [layout, setLayout] = useState<RowLayout>(() => normalizeLayout(props.schema, props.layout));
  const properties = props.schema.properties.filter((p) => p.type !== 'title');

  /** Shows `next` at once and saves it; a refusal puts the layout back. */
  const save = (next: RowLayout) => {
    const before = layout;
    const clean = normalizeLayout(props.schema, next);
    setLayout(clean);
    api.setLayout(props.dbId, clean).then(
      (r) => {
        setLayout((now) => (now === clean ? r.layout : now));
        props.onSaved?.(r.layout);
      },
      (e: unknown) => {
        setLayout((now) => (now === clean ? before : now));
        toast(errorText(e));
      },
    );
  };

  const sectionOf = (p: PropertyDef) => layout.sections.find((s) => s.properties.includes(p.id))?.id ?? '';
  const visibility = (p: PropertyDef): LayoutVisibility => layout.visibility[p.id] ?? 'show';
  const setVisibility = (p: PropertyDef, v: LayoutVisibility) => {
    const next = { ...layout.visibility };
    if (v === 'show') delete next[p.id];
    else next[p.id] = v;
    save({ ...layout, visibility: next });
  };
  const setDisplay = (p: PropertyDef, table: boolean) => {
    const next = { ...layout.relations };
    if (table) next[p.id] = 'table';
    else delete next[p.id];
    save({ ...layout, relations: next });
  };
  const rename = (sectionId: string, name: string) => {
    const s = layout.sections.find((x) => x.id === sectionId);
    if (!s || s.name === name) return;
    save({ ...layout, sections: layout.sections.map((x) => (x.id === sectionId ? { ...x, name } : x)) });
  };

  const row = (p: PropertyDef) => {
    const pinned = layout.pinned.includes(p.id);
    const full = !pinned && layout.pinned.length >= MAX_PINNED;
    return (
      <li key={p.id} className="db-layout-row" data-testid="layout-row" data-property={p.id}>
        <span className="db-layout-name">
          <PropertyName prop={p} />
        </span>
        <button
          type="button"
          className={`icon-button db-layout-pin${pinned ? ' active' : ''}`}
          aria-pressed={pinned}
          aria-label={`${pinned ? ml.unpin : ml.pin}: ${p.name}`}
          title={pinned ? ml.unpin : ml.pin}
          disabled={full}
          data-testid="layout-pin"
          onClick={() => save(pinned ? placeProperty(layout, p.id, { section: null }) : placeProperty(layout, p.id, { pinned: true }))}
        >
          {pinned ? <PinOff size={16} aria-hidden /> : <Pin size={16} aria-hidden />}
        </button>
        <select
          className="text-input db-layout-select"
          aria-label={`${ml.visibility}: ${p.name}`}
          data-testid="layout-visibility"
          value={visibility(p)}
          onChange={(e) => setVisibility(p, e.currentTarget.value as LayoutVisibility)}
        >
          <option value="show">{ml.show}</option>
          <option value="hide_empty">{ml.hideEmpty}</option>
          <option value="hidden">{ml.hide}</option>
        </select>
        {!pinned && layout.sections.length > 0 && (
          <select
            className="text-input db-layout-select"
            aria-label={`${ml.section}: ${p.name}`}
            data-testid="layout-section"
            value={sectionOf(p)}
            onChange={(e) => save(placeProperty(layout, p.id, { section: e.currentTarget.value || null }))}
          >
            <option value="">{ml.firstSection}</option>
            {layout.sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || ml.newSection}
              </option>
            ))}
          </select>
        )}
        {p.type === 'relation' && (
          <select
            className="text-input db-layout-select"
            aria-label={`${ml.relationView}: ${p.name}`}
            data-testid="layout-relation"
            value={layout.relations[p.id] === 'table' ? 'table' : 'chips'}
            onChange={(e) => setDisplay(p, e.currentTarget.value === 'table')}
          >
            <option value="chips">{ml.asChips}</option>
            <option value="table">{ml.asTable}</option>
          </select>
        )}
      </li>
    );
  };

  const pinned = layout.pinned.flatMap((pid) => properties.find((p) => p.id === pid) ?? []);
  const rest = properties.filter((p) => !layout.pinned.includes(p.id));
  return (
    <Modal label={ml.title} onClose={props.onClose} className="db-layout-editor">
      <div className="db-layout-body" data-testid="row-layout-editor">
        <p className="db-layout-note">{ml.note}</p>
        {pinned.length > 0 && (
          <>
            <h3 className="db-menu-title" id={`${id}-pinned`}>
              {ml.pinned}
            </h3>
            <ul className="db-layout-list" aria-labelledby={`${id}-pinned`}>
              {pinned.map(row)}
            </ul>
          </>
        )}
        <ul className="db-layout-list" aria-label={m.database.properties}>
          {rest.map(row)}
        </ul>
        <div className="db-layout-sections">
          {layout.sections.map((s) => (
            <div key={s.id} className="db-layout-section" data-testid="layout-section-row">
              <SectionName
                name={s.name}
                label={ml.sectionName}
                onSave={(name) => rename(s.id, name)}
              />
              <button
                type="button"
                className="icon-button"
                aria-label={`${ml.removeSection}: ${s.name || ml.newSection}`}
                title={ml.removeSection}
                onClick={() => save({ ...layout, sections: layout.sections.filter((x) => x.id !== s.id) })}
              >
                <Trash2 size={16} aria-hidden />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="secondary-button db-layout-add"
            disabled={layout.sections.length >= MAX_SECTIONS}
            data-testid="layout-add-section"
            onClick={() => save({ ...layout, sections: [...layout.sections, { id: crypto.randomUUID().slice(0, 8), name: ml.newSection, properties: [] }] })}
          >
            <Plus size={16} aria-hidden />
            {ml.addSection}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** A section's name: saved on Enter and on leaving the field. */
function SectionName({ name, label, onSave }: { name: string; label: string; onSave(name: string): void }) {
  const [text, setText] = useState(name);
  return (
    <input
      className="text-input db-layout-section-name"
      aria-label={label}
      maxLength={MAX_SECTION_NAME}
      value={text}
      onChange={(e) => setText(e.currentTarget.value)}
      onBlur={() => onSave(text.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
    />
  );
}
