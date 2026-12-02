import { FileText, Home, Plus, X } from 'lucide-react';
import { useRef, useState, type KeyboardEvent } from 'react';
import { messages, useT } from '../i18n';
import { useTabs, type Tab } from './tabs-store';
import type { Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';
import { peekOffTree, useOffTreeVersion } from './off-tree';
import { openSearch, useSearchRequest } from '../search/SearchDialog';

// The top tab strip of Notion's desktop app: icon + title per tab, × on hover
// and on the active tab, middle click closes, "+" asks which page to open in a
// new tab (the quick find in its new-tab mode, search/SearchDialog.tsx: the tab
// is made by the pick), ⌘T opens an empty one (in the desktop app with the
// quick find over it, Shell.tsx).
// Keyboard: one tab stop (roving tabindex); ←/→/Home/End move between tabs,
// Enter or Space shows the focused tab, Delete closes it.
// Only tabs sit in the tablist ("+" is next to it), and the × is a mouse
// target, not a control inside the tab (a tab's content is presentational):
// keyboard and screen-reader users close a tab with Delete or ⌘W.

/**
 * Labels from the tree once it is loaded: a page that is gone or hidden shows no stale title. A
 * page the tree does not hold (a database row, a page under one) is labelled from its own read
 * (off-tree.ts), its stored label meanwhile.
 */
function live(t: Tab, model: Model | null): Tab {
  const m = messages();
  if (!model || !t.pageId) return t;
  const p = model.byId.get(t.pageId) ?? peekOffTree(t.pageId)?.page;
  if (p) return { ...t, title: p.title, icon: p.icon };
  const off = peekOffTree(t.pageId);
  return !off || off.status === 'loading' ? t : { ...t, title: m.page.notFound.replace(/\.$/, ''), icon: null };
}

export function Tabs({ model }: { model: Model | null }) {
  const m = useT();
  useOffTreeVersion();
  const { tabs, activeId, activate, close, newTab } = useTabs();
  const [focusId, setFocusId] = useState<string | null>(null);
  const search = useSearchRequest();
  const picking = search?.mode === 'new_tab' && !search.tabOpened;
  const strip = useRef<HTMLDivElement>(null);
  const stop = tabs.some((t) => t.id === focusId) ? focusId : activeId;

  const moveFocus = (id: string | undefined) => {
    if (!id) return;
    setFocusId(id);
    strip.current?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>, t: Tab, i: number) => {
    switch (e.key) {
      case 'ArrowRight':
        moveFocus(tabs[(i + 1) % tabs.length]?.id);
        break;
      case 'ArrowLeft':
        moveFocus(tabs[(i - 1 + tabs.length) % tabs.length]?.id);
        break;
      case 'Home':
        moveFocus(tabs[0]?.id);
        break;
      case 'End':
        moveFocus(tabs[tabs.length - 1]?.id);
        break;
      case 'Enter':
      case ' ':
        activate(t.id);
        break;
      case 'Delete':
        close(t.id);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <div className="tab-strip">
      <div className="tab-list" role="tablist" aria-label={m.tabs.strip} ref={strip}>
        {tabs.map((t, i) => (
          <TabItem
            key={t.id}
            tab={live(t, model)}
            active={t.id === activeId}
            tabStop={t.id === stop}
            onActivate={() => activate(t.id)}
            onClose={() => close(t.id)}
            onKeyDown={(e) => onKey(e, t, i)}
            onFocus={() => setFocusId(t.id)}
          />
        ))}
      </div>
      <button
        type="button"
        className="icon-button tab-add"
        aria-label={m.tabs.add}
        title={m.tabs.addHint}
        aria-haspopup="dialog"
        aria-expanded={picking}
        // Before the tree is there (or when it could not be read) there is nothing to pick from: an empty tab, as ⌘T.
        onClick={() => (model ? openSearch({ mode: 'new_tab' }) : newTab())}
      >
        <Plus size={16} />
      </button>
    </div>
  );
}

function TabItem(props: {
  tab: Tab;
  active: boolean;
  tabStop: boolean;
  onActivate: () => void;
  onClose: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  onFocus: () => void;
}) {
  const m = useT();
  const { tab, active, tabStop, onActivate, onClose, onKeyDown, onFocus } = props;
  const label = tab.pageId ? tab.title || m.untitled : m.home.title;
  return (
    <div
      className={`tab${active ? ' active' : ''}`}
      data-testid="tab"
      data-tab-id={tab.id}
      role="tab"
      aria-selected={active}
      aria-keyshortcuts="Delete"
      tabIndex={tabStop ? 0 : -1}
      title={label}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onClick={onActivate}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose();
        }
      }}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
    >
      <span className="tab-icon">
        {tab.pageId ? <PageIcon icon={tab.icon} size={14} fallback={<FileText size={14} />} /> : <Home size={14} />}
      </span>
      <span className="tab-title">{label}</span>
      <span
        className="tab-close"
        aria-hidden
        title={`${m.tabs.close} (⌘W)`}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={14} />
      </span>
    </div>
  );
}
