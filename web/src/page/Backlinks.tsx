import { ArrowUpRight, Database, FileText, Rows3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type BacklinkPage, type PageDetail } from '../api';
import { errorText, useT } from '../i18n';
import { openPage } from '../shell/actions';
import { Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import { PageIcon } from './PageIcon';
import { setBacklinks } from './page-state';
import './backlinks.css';

// Backlinks under a page's title (Plan 6 Task 6, parity §2.5 "Geri bağlantılar"): the pages whose
// body links to this one that the reader can see. GET /api/pages/:id brings the count and the newest
// 20 (F35); the full list (≤ 200) is read when it is opened. The count stops at 100 (P6-R78): "99+".
// At that cap the server's first 20 are the newest of the 100 it counted, not of all, so neither mode
// shows them: the lists stay newest-first, from the full list (P6-R79). "Sayfayı özelleştir" picks the mode:
// - 'popover': "{n} geri bağlantı" opening the list;
// - 'expanded': the first 20 under the title, "Tümünü göster" reads the rest;
// - 'off': nothing.
// A page nobody (visible) links to shows nothing either way, as Notion.

const KIND_ICON = { page: FileText, database: Database, row: Rows3 } as const;

function Item({ page, onOpen }: { page: BacklinkPage; onOpen?: () => void }) {
  const m = useT();
  const Icon = KIND_ICON[page.kind] ?? FileText;
  return (
    <li>
      <button
        type="button"
        className="backlink-item"
        data-testid="backlink-item"
        onClick={() => {
          onOpen?.();
          openPage(page.id, { title: page.title, icon: page.icon });
        }}
      >
        <ArrowUpRight size={14} className="backlink-arrow" aria-hidden />
        <span className="backlink-icon">
          <PageIcon icon={page.icon} size={16} fallback={<Icon size={16} aria-hidden />} hidden />
        </span>
        <span className="backlink-title">{page.title || m.untitled}</span>
      </button>
    </li>
  );
}

/** The full list, read when shown; null while it loads. */
function useFullList(pageId: string, wanted: boolean): BacklinkPage[] | null {
  const [pages, setPages] = useState<BacklinkPage[] | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    api.backlinks(pageId).then(
      (list) => {
        if (!live) return;
        setPages(list);
        setBacklinks(pageId, list);
      },
      (e: unknown) => live && toast(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [pageId, wanted]);
  return pages;
}

export function Backlinks({ pageId, backlinks }: { pageId: string; backlinks: PageDetail['backlinks'] }) {
  const m = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [all, setAll] = useState(false);
  const mode = backlinks?.mode ?? 'popover';
  // A mode switched on from 'off' (no count read on open): page-state reads the detail again once the
  // save landed (savePage) or the room said so (applyRoomMeta), never racing the PATCH.
  const full = useFullList(pageId, all || !!anchor);
  if (!backlinks || mode === 'off') return null;
  const count = backlinks.count ?? 0;
  if (count === 0) return null;
  const first = count > 99 ? [] : (backlinks.first ?? []);

  if (mode === 'popover') {
    return (
      <div className="backlinks" data-testid="backlinks">
        <button
          type="button"
          className="backlinks-count"
          aria-haspopup="dialog"
          aria-expanded={!!anchor}
          data-testid="backlinks-count"
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        >
          <ArrowUpRight size={14} aria-hidden />
          {m.backlinks.count(count)}
        </button>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)} label={m.backlinks.title} className="backlinks-popover" width={320}>
            <ul className="backlinks-list" data-testid="backlinks-popover">
              {(full ?? first).map((p) => (
                <Item key={p.id} page={p} onOpen={() => setAnchor(null)} />
              ))}
            </ul>
          </Popover>
        )}
      </div>
    );
  }

  const shown = all && full ? full : first;
  return (
    <section className="backlinks expanded" aria-label={m.backlinks.title} data-testid="backlinks">
      <h2 className="backlinks-heading">
        {m.backlinks.title} <span className="backlinks-n">{count > 99 ? '99+' : count}</span>
      </h2>
      <ul className="backlinks-list" data-testid="backlinks-expanded">
        {shown.map((p) => (
          <Item key={p.id} page={p} />
        ))}
      </ul>
      {!all && count > shown.length && (
        <button type="button" className="backlinks-more" data-testid="backlinks-show-all" onClick={() => setAll(true)}>
          {m.backlinks.showAll}
        </button>
      )}
    </section>
  );
}
