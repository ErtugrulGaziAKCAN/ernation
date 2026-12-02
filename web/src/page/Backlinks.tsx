import { ArrowUpRight, Database, FileText, Rows3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type BacklinkPage, type PageDetail } from '../api';
import { errorText, useT } from '../i18n';
import { openPage } from '../shell/actions';
import { Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import { PageIcon } from './PageIcon';
import { loadPage, setBacklinks } from './page-state';
import './backlinks.css';

// Backlinks under a page's title (Plan 6 Task 6, parity §2.5 "Geri bağlantılar"): the pages whose
// body links to this one that the reader can see. GET /api/pages/:id brings the count and the newest
// 20 (F35); the full list (≤ 200) is read when it is opened. "Sayfayı özelleştir" picks the mode:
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
  // The mode changed from 'off' here (no count read on open): the page's detail is read again
  // (its exact visible count and first 20; the list is capped at 200).
  const stale = !!backlinks?.stale && mode !== 'off';
  useEffect(() => {
    if (stale) void loadPage(pageId);
  }, [pageId, stale]);
  const full = useFullList(pageId, all || !!anchor);
  if (!backlinks || mode === 'off') return null;
  const count = backlinks.count ?? 0;
  if (count === 0) return null;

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
              {(full ?? backlinks.first ?? []).map((p) => (
                <Item key={p.id} page={p} onOpen={() => setAnchor(null)} />
              ))}
            </ul>
          </Popover>
        )}
      </div>
    );
  }

  const shown = all && full ? full : (backlinks.first ?? []);
  return (
    <section className="backlinks expanded" aria-label={m.backlinks.title} data-testid="backlinks">
      <h2 className="backlinks-heading">
        {m.backlinks.title} <span className="backlinks-n">{count}</span>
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
