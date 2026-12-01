import { useT } from '../i18n';
import type { Anchor } from '../ui/Popover';
import { openPage } from './actions';
import { PagePicker } from './MovePicker';
import { useRecents, visibleRecents } from './recents-store';
import type { Model } from './tree-model';

// The tab strip's "+": which page the new tab opens, as Notion's quick find. Typing searches the
// pages of the sidebar tree (only what the reader may see: the server masks the tree, as it does
// for the sidebar and search), with Turkish folding; with nothing typed it lists the recently
// opened pages. ↑/↓ and Enter open the chosen page in a new tab (a tab that already shows it is
// brought forward instead, as everywhere in the strip); Escape cancels and opens nothing. ⌘T still
// opens an empty tab straight away.

export function TabPicker({ anchor, model, meId, onClose }: { anchor: Anchor; model: Model; meId: string; onClose: () => void }) {
  const m = useT();
  const recents = visibleRecents(useRecents(meId), (id) => model.byId.has(id));
  return (
    <PagePicker
      anchor={anchor}
      model={model}
      label={m.tabs.pick}
      placeholder={m.tabs.pickPlaceholder}
      recent={{ heading: m.tabs.recent, ids: recents }}
      none={m.tabs.none}
      onClose={onClose}
      onPick={(p) => openPage(p.id, { newTab: true, title: p.title, icon: p.icon })}
    />
  );
}
