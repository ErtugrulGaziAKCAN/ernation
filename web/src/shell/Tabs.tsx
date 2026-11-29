import { FileText, Home, Plus, X } from 'lucide-react';
import { tr } from '../i18n/tr';
import { useTabs, type Tab } from './tabs-store';
import type { Model } from './tree-model';

// The top tab strip of Notion's desktop app: icon + title per tab, × on hover
// and on the active tab, middle click closes, "+" opens a new tab (⌘T).

export function Tabs({ model }: { model: Model | null }) {
  const { tabs, activeId, activate, close, newTab } = useTabs();
  return (
    <div className="tab-strip" role="tablist" aria-label={tr.tabs.strip}>
      {tabs.map((t) => (
        <TabItem key={t.id} tab={live(t, model)} active={t.id === activeId} onActivate={() => activate(t.id)} onClose={() => close(t.id)} />
      ))}
      <button type="button" className="icon-button tab-add" aria-label={tr.tabs.add} title={`${tr.tabs.add} (⌘T)`} onClick={newTab}>
        <Plus size={16} />
      </button>
    </div>
  );
}

/** Labels from the tree once it is loaded: a page that is gone or hidden shows no stale title. */
function live(t: Tab, model: Model | null): Tab {
  if (!model || !t.pageId) return t;
  const p = model.byId.get(t.pageId);
  return p ? { ...t, title: p.title, icon: p.icon } : { ...t, title: tr.page.notFound.replace(/\.$/, ''), icon: null };
}

function TabItem({ tab, active, onActivate, onClose }: { tab: Tab; active: boolean; onActivate: () => void; onClose: () => void }) {
  const label = tab.pageId ? tab.title || tr.untitled : tr.home.title;
  return (
    <div
      className={`tab${active ? ' active' : ''}`}
      data-testid="tab"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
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
    >
      <span className="tab-icon">
        {tab.pageId ? tab.icon ? <span className="emoji">{tab.icon}</span> : <FileText size={14} /> : <Home size={14} />}
      </span>
      <span className="tab-title">{label}</span>
      <button
        type="button"
        className="tab-close"
        aria-label={tr.tabs.close}
        title={`${tr.tabs.close} (⌘W)`}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
