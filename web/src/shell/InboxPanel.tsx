import { Archive, CheckCheck, DatabaseBackup, Inbox, MoreHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, type InboxItem, type InboxKind, type InboxView, type User } from '../api';
import { useT } from '../i18n';
import { groupByPage, inbox, KIND_GROUPS, hiddenKinds, useInbox, withKinds, type KindGroup } from '../inbox/inbox-store';
import { InboxItemRow } from '../inbox/InboxItem';
import '../inbox/inbox.css';
import { updateMe } from '../me';
import { PageIcon } from '../page/PageIcon';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { toast } from '../ui/toast';

// Gelen Kutusu (Plan 6 Task 7; parity §2.16): a 420 px panel beside the sidebar, at most the
// window's height − 80 px. Header "Gelen Kutusu" with "⋯" (Tümünü okundu say, Okunanları arşivle,
// Tümünü arşivle, and the kinds to show: prefs.inbox_hidden); tabs Gelen Kutusu / Arşiv and a
// "Yalnız okunmamış" toggle; items grouped by page (icon, title, the parent's title when the
// reader sees the parent), newest first. More items load as the list scrolls to its end.

const KIND_LABEL: Record<KindGroup, (m: ReturnType<typeof useT>) => string> = {
  mention: (m) => m.inbox.kinds.mention,
  comments: (m) => m.inbox.kinds.comments,
  assigned: (m) => m.inbox.kinds.assigned,
  share: (m) => m.inbox.kinds.share,
};

export function InboxPanel({ anchor, user, onClose }: { anchor: Anchor; user: User; onClose: () => void }) {
  const m = useT();
  const [view, setView] = useState<InboxView>('inbox');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const showId = useId();
  const state = useInbox();
  const items = inbox.items(view, unreadOnly);
  const list = state.list;
  const now = Date.now();

  useEffect(() => {
    void inbox.open(view, unreadOnly);
  }, [view, unreadOnly]);
  useEffect(() => () => inbox.close(), []);

  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = end.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void inbox.more());
    watch.observe(el);
    return () => watch.disconnect();
  }, [items === null]);

  const hidden = hiddenKinds(user.prefs?.inbox_hidden);
  const toggleKind = async (group: KindGroup) => {
    const next = withKinds(hidden, group, hidden.has(KIND_GROUPS[group][0]!));
    const value = next.length ? next.join(',') : null;
    try {
      await api.patchUser(user.id, { prefs: { inbox_hidden: value } });
      const prefs = { ...user.prefs };
      if (value) prefs.inbox_hidden = value;
      else delete prefs.inbox_hidden;
      updateMe({ prefs });
      await Promise.all([inbox.open(view, unreadOnly), inbox.start()]);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const run = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };

  const groups = items ? groupByPage(items) : [];
  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" width={420} label={m.inbox.title} sheet="full" className="inbox-panel">
      <div className="inbox-head">
        <span className="inbox-title">{m.inbox.title}</span>
        <button
          type="button"
          className="icon-button"
          aria-label={m.inbox.options}
          title={m.inbox.options}
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onClick={(e) => {
            const el = e.currentTarget;
            setMenu((cur) => (cur ? null : el));
          }}
        >
          <MoreHorizontal size={18} />
        </button>
      </div>
      <div className="inbox-tabs">
        <div role="tablist" aria-label={m.inbox.title} className="inbox-tablist">
          {(['inbox', 'archive'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              className={`inbox-tab${view === v ? ' active' : ''}`}
              onClick={() => setView(v)}
            >
              {v === 'inbox' ? m.inbox.title : m.inbox.archive}
            </button>
          ))}
        </div>
        <label className="inbox-toggle">
          <input type="checkbox" role="switch" className="inbox-switch" checked={unreadOnly} aria-checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} />
          <span>{m.inbox.unreadOnly}</span>
        </label>
      </div>
      <div className="inbox-list" role="tabpanel" aria-label={view === 'inbox' ? m.inbox.title : m.inbox.archive} data-testid="inbox-list">
        {list?.error && items === null && <div className="menu-empty">{list.error}</div>}
        {items === null && !list?.error && <div className="menu-empty">{m.loading}</div>}
        {items !== null && items.length === 0 && (
          <div className="empty-state" data-testid="inbox-empty">
            {view === 'inbox' ? <Inbox size={32} strokeWidth={1.5} /> : <Archive size={32} strokeWidth={1.5} />}
            <div className="empty-title">{view === 'inbox' ? m.inbox.empty : m.inbox.archiveEmpty}</div>
            {view === 'inbox' && <div className="empty-hint">{m.inbox.emptyHint}</div>}
          </div>
        )}
        {groups.map((g) =>
          g.page === null ? (
            // The owners' backup alerts (Plan 9 Task 3): no page; they belong to Ayarlar › Yedekler.
            <section key="system" className="inbox-group" data-testid="inbox-group" data-page="system" aria-label={m.settings.tabs.backups}>
              <div className="inbox-group-head">
                <span className="inbox-group-icon"><DatabaseBackup size={16} aria-hidden /></span>
                <span className="inbox-group-title">{m.settings.tabs.backups}</span>
              </div>
              {g.items.map((item: InboxItem) => (
                <InboxItemRow key={item.id} item={item} now={now} />
              ))}
            </section>
          ) : (
            <section key={g.page.id} className="inbox-group" data-testid="inbox-group" data-page={g.page.id} aria-label={g.page.title || m.untitled}>
              <div className="inbox-group-head">
                <span className="inbox-group-icon"><PageIcon icon={g.page.icon} size={16} /></span>
                <span className="inbox-group-title">{g.page.title || m.untitled}</span>
                {g.page.parent_title !== null && <span className="inbox-group-parent">{g.page.parent_title || m.untitled}</span>}
              </div>
              {g.items.map((item: InboxItem) => (
                <InboxItemRow key={item.id} item={item} now={now} />
              ))}
            </section>
          ),
        )}
        <div ref={end} className="inbox-end" aria-hidden />
      </div>
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} role="menu" label={m.inbox.options} width={240} placement="bottom-end">
          <MenuItem icon={<CheckCheck size={16} />} label={m.inbox.markAllRead} onSelect={run(() => void inbox.markAllRead())} />
          <MenuItem icon={<Archive size={16} />} label={m.inbox.archiveRead} onSelect={run(() => void inbox.archiveScope('read'))} />
          <MenuItem icon={<Archive size={16} />} label={m.inbox.archiveAll} onSelect={run(() => void inbox.archiveScope('all'))} />
          <MenuDivider />
          <div role="group" aria-labelledby={`${showId}-show`}>
            <div className="menu-heading" id={`${showId}-show`}>{m.inbox.show}</div>
            {(Object.keys(KIND_GROUPS) as KindGroup[]).map((g) => (
              <MenuItem key={g} kind="checkbox" checked={!KIND_GROUPS[g].every((k: InboxKind) => hidden.has(k))} label={KIND_LABEL[g](m)} onSelect={() => void toggleKind(g)} />
            ))}
          </div>
        </Popover>
      )}
    </Popover>
  );
}
