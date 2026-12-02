import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useT } from '../../i18n';
import { openPage } from '../../shell/actions';
import { treeModel } from '../../shell/tree-store';

// The banner over a database template's page (Plan 6 Task 8, parity §2.15 "Şablon düzenleme"):
// "Şablonu düzenliyorsunuz: {database}" and "Geri dön" to the database. A template follows its
// database's sharing, so the page's share menu is closed (Topbar).

export function TemplateBanner({ dbId }: { dbId: string }) {
  const m = useT();
  const [title, setTitle] = useState<string>(() => treeModel()?.byId.get(dbId)?.title ?? '');
  useEffect(() => {
    if (title) return;
    let live = true;
    api.database(dbId).then(
      (d) => live && setTitle(d.title),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [dbId]);
  return (
    <div className="template-banner" role="note" data-testid="template-banner">
      <span>{m.templates.editing(title || m.page.titlePlaceholder)}</span>
      <button type="button" className="secondary-button" data-testid="template-back" onClick={() => openPage(dbId)}>
        {m.templates.back}
      </button>
    </div>
  );
}
