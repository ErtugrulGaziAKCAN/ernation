import type { PageDetail, TreePage } from '../api';
import { currentUser } from '../me';
import { bodyEditable, historyAllowed, useHistoryOpen, usePageState } from '../page/page-state';
import type { Model } from './tree-model';

/**
 * What the page header may offer for the open page: the booleans the desktop Topbar and the phone header share
 * (so a rule such as "a database's history needs `edit`" lives once).
 */
export type PageActions = {
  /** The page's own read (null until it came). */
  detail: PageDetail | null;
  /** "Salt okunur": the body cannot be edited here. */
  readOnly: boolean;
  favorite: boolean;
  /** Geçmiş: a page's needs the content-write level, a database's needs `edit` (P4-R16). */
  history: boolean;
  historyOpen: boolean;
  /** Dışa aktar: anyone who sees the page; a guest only with full access (parity §2.3). */
  canExport: boolean;
  /** İçe aktar: a live, unlocked page (not a database) whose body this person may write. */
  importable: boolean;
  /** Style, text size, width, customize, lock: `edit` and above. */
  canEditOptions: boolean;
};

export function usePageActions(page: TreePage | null, model: Model | null): PageActions {
  const state = usePageState(page?.id ?? null);
  const detail = state.detail;
  const readOnly = !!page && !!detail && !bodyEditable(page, state);
  const favorite = !!page && !!model?.favorites.includes(page.id);
  const dbHistory = !!detail && detail.kind === 'database' && (detail.level === 'edit' || detail.level === 'full') && detail.trashed_at === null;
  const history = !!page && (historyAllowed(state) || dbHistory);
  const historyOpen = useHistoryOpen(page?.id ?? null);
  const level = detail?.level ?? page?.level ?? 'none';
  const canExport = !!page && level !== 'none' && (currentUser()?.role !== 'guest' || level === 'full');
  const importable =
    !!detail && detail.kind === 'page' && detail.trashed_at === null && !detail.locked && ['edit_content', 'edit', 'full'].includes(detail.level);
  const canEditOptions = !!detail && (detail.level === 'edit' || detail.level === 'full');
  return { detail, readOnly, favorite, history, historyOpen, canExport, importable, canEditOptions };
}
