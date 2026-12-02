import { FileText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type TemplateInfo } from '../../api';
import { errorText, useT } from '../../i18n';
import { loadPage } from '../../page/page-state';
import { PageIcon } from '../../page/PageIcon';
import { patchOffTree } from '../../shell/off-tree';
import { patchLocalPage } from '../../shell/tree-store';
import { toast } from '../../ui/toast';
import { viewerZone } from '../db-store';

// An empty row page of a database with templates (Plan 6 Task 8): "Bir şablonla başlayın" and the
// database's templates above the empty editor. Picking one fills the row's empty properties and
// writes the template's body into it (POST /api/pages/:id/apply-template); the list goes once
// the body has content.

export function EmptyRowTemplates({ rowId, dbId }: { rowId: string; dbId: string }) {
  const m = useT();
  const [list, setList] = useState<TemplateInfo[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.templates(dbId).then(
      (r) => live && setList(r.templates),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [dbId]);
  if (list.length === 0) return null;
  const apply = async (t: TemplateInfo) => {
    setBusy(true);
    try {
      const row = await api.applyTemplate(rowId, t.id, viewerZone());
      // The row page's title and icon follow (a row is not in the sidebar's tree).
      patchOffTree(rowId, { title: row.title, icon: row.icon });
      patchLocalPage(rowId, { title: row.title, icon: row.icon });
      await loadPage(rowId);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="empty-row-templates" data-testid="empty-row-templates">
      <div className="empty-row-templates-title">{m.templates.startWith}</div>
      {list.map((t) => (
        <button key={t.id} type="button" className="empty-row-template" disabled={busy} data-testid="empty-row-template" onClick={() => void apply(t)}>
          <PageIcon icon={t.icon} size={16} fallback={<FileText size={16} />} />
          {t.title || m.templates.untitled}
        </button>
      ))}
    </div>
  );
}
