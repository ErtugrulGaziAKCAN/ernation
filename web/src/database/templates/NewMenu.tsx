import type { FullView } from '@ernation/shared';
import { ChevronRight, Copy, Ellipsis, FileText, Pencil, Plus, Star, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type TemplateInfo } from '../../api';
import { errorText, useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import { openPage } from '../../shell/actions';
import { MenuDivider, MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import { ConfirmDialog } from '../ConfirmDialog';

// The "Yeni ▾" menu of a database's view bar (Plan 6 Task 8, parity §2.15 "Veritabanı şablonu"):
// the database's templates (the default one tagged "Varsayılan"), "Boş sayfa" and, with `edit` on
// the database, "+ Yeni şablon" and each template's "⋯" (Varsayılan yap › Tüm görünümler için / Bu
// görünüm için, Düzenle, Çoğalt, Sil). Using a template needs only the right to add rows.

export function NewMenu(props: {
  anchor: HTMLElement;
  dbId: string;
  /** The view shown: "Bu görünüm için" sets its default; its default wins over the database's. */
  view: FullView | null;
  /** `edit` on the database: making, changing and deleting templates. */
  canEdit: boolean;
  onUse(template: string | 'none'): void;
  /** A view default was set: the view set is read again. */
  onViewsChanged(): void;
  onClose(): void;
}) {
  const m = useT();
  const mt = m.templates;
  const [list, setList] = useState<TemplateInfo[] | null>(null);
  const [dbDefault, setDbDefault] = useState<string | null>(null);
  const [options, setOptions] = useState<{ tpl: TemplateInfo; anchor: HTMLElement } | null>(null);
  const [defaults, setDefaults] = useState<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState<TemplateInfo | null>(null);
  const [viewDefault, setViewDefault] = useState<string | null>(props.view?.default_template ?? null);

  const load = () =>
    api.templates(props.dbId).then(
      (r) => {
        setList(r.templates);
        setDbDefault(r.default_template);
      },
      (e: unknown) => {
        setList([]);
        toast(errorText(e));
      },
    );
  useEffect(() => {
    void load();
    // Once per opening.
  }, []);

  const ids = new Set((list ?? []).map((t) => t.id));
  const shownDefault = viewDefault && ids.has(viewDefault) ? viewDefault : dbDefault;
  const run = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (e) {
      toast(errorText(e));
    }
  };
  const closeOptions = () => {
    setOptions(null);
    setDefaults(null);
  };

  return (
    <>
      <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={mt.title} placement="bottom-end" width={260} className="db-new-menu">
        <div data-testid="db-new-menu">
          {list && list.length > 0 && <div className="menu-heading">{mt.title}</div>}
          {(list ?? []).map((t) => (
            <div key={t.id} className="db-template-row" data-testid="db-template">
              <MenuItem
                icon={<PageIcon icon={t.icon} size={16} fallback={<FileText size={16} />} />}
                label={t.title || mt.untitled}
                hint={t.id === shownDefault ? mt.default : undefined}
                onSelect={() => {
                  props.onClose();
                  props.onUse(t.id);
                }}
              />
              {props.canEdit && (
                <button
                  type="button"
                  role="menuitem"
                  className="icon-button db-template-more"
                  aria-label={mt.options}
                  title={mt.options}
                  aria-haspopup="menu"
                  data-testid="db-template-options"
                  onClick={(e) => setOptions({ tpl: t, anchor: e.currentTarget })}
                >
                  <Ellipsis size={16} aria-hidden />
                </button>
              )}
            </div>
          ))}
          {list && list.length > 0 && <MenuDivider />}
          <MenuItem
            icon={<FileText size={16} />}
            label={mt.empty}
            onSelect={() => {
              props.onClose();
              props.onUse('none');
            }}
          />
          {props.canEdit && (
            <MenuItem
              icon={<Plus size={16} />}
              label={mt.newTemplate}
              onSelect={() =>
                void run(async () => {
                  const t = await api.createTemplate(props.dbId);
                  props.onClose();
                  openPage(t.id);
                })
              }
            />
          )}
        </div>
      </Popover>
      {options && (
        <Popover anchor={options.anchor} onClose={closeOptions} role="menu" label={mt.options} placement="right-start" width={220}>
          <div data-testid="db-template-menu">
            <MenuItem icon={<Star size={16} />} label={mt.setDefault} hint="›" onSelect={() => setDefaults(defaults ? null : options.anchor)} />
            <MenuItem
              icon={<Pencil size={16} />}
              label={mt.edit}
              onSelect={() => {
                props.onClose();
                openPage(options.tpl.id);
              }}
            />
            <MenuItem
              icon={<Copy size={16} />}
              label={mt.duplicate}
              onSelect={() =>
                void run(async () => {
                  await api.createTemplate(props.dbId, { from: options.tpl.id });
                  closeOptions();
                  await load();
                })
              }
            />
            <MenuItem
              icon={<Trash2 size={16} />}
              label={mt.delete}
              danger
              onSelect={() => {
                setDeleting(options.tpl);
                closeOptions();
              }}
            />
          </div>
        </Popover>
      )}
      {options && defaults && (
        <Popover anchor={defaults} onClose={() => setDefaults(null)} role="menu" label={mt.setDefault} placement="right-start" width={220}>
          <div data-testid="db-template-defaults">
            <MenuItem
              icon={<ChevronRight size={16} />}
              label={mt.forAllViews}
              onSelect={() =>
                void run(async () => {
                  await api.setDefaultTemplate(props.dbId, options.tpl.id);
                  setDbDefault(options.tpl.id);
                  closeOptions();
                })
              }
            />
            {props.view && (
              <MenuItem
                icon={<ChevronRight size={16} />}
                label={mt.forThisView}
                onSelect={() =>
                  void run(async () => {
                    await api.setDefaultTemplate(props.dbId, options.tpl.id, props.view!.id);
                    setViewDefault(options.tpl.id);
                    props.onViewsChanged();
                    closeOptions();
                  })
                }
              />
            )}
          </div>
        </Popover>
      )}
      {deleting && (
        <ConfirmDialog
          label={mt.delete}
          text={mt.deleteConfirm}
          action={mt.delete}
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            await api.trashPage(deleting.id);
            setDeleting(null);
            await load();
          }}
        />
      )}
    </>
  );
}
