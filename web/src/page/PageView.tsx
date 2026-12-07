import { Image, MessageSquarePlus, Smile } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, type TreePage } from '../api';
import { useT } from '../i18n';
import { closeFind, FindBar, useFindOpen } from '../editor/FindBar';
import { consumeFocusTitle, setIcon } from '../shell/actions';
import { canEdit } from '../shell/tree-model';
import { setComposing, setDiscussionSlot, useCommentPage } from '../comments/comment-state';
import { patchLocalPage, refreshTree } from '../shell/tree-store';
import { patchOffTree } from '../shell/off-tree';
import { DatabaseView } from '../database/DatabaseView';
import { RowProperties } from '../database/RowProperties';
import { EmptyRowTemplates } from '../database/templates/EmptyRowTemplates';
import { TemplateBanner } from '../database/templates/TemplateBanner';
import { toast } from '../ui/toast';
import { CoverPicker } from './CoverPicker';
import { coverImage, coverStyle, randomCover } from './covers';
import { carryFileValue } from './file-copies';
import { IconPicker, randomEmoji } from './IconPicker';
import { parseIcon } from './icons';
import { LockBanner } from './LockBanner';
import { Backlinks } from './Backlinks';
import { TrashBanner } from './TrashBanner';
import { PageIcon } from './PageIcon';
import { bodyEditable, loadPage, savePage, usePageState } from './page-state';
import { usePageBleed } from './page-bleed';
import { useIsPhone } from '../ui/viewport';

// A page: cover, icon, editable title (placeholder "Adsız") and the live body editor. Cover,
// lock and the view options (Stil, Küçük metin, Tam genişlik) come from GET /api/pages/:id and
// follow the room's `meta` messages; "Simge ekle" and "Kapak ekle" show on hover, like Notion.
// The icon is an emoji, a Lucide icon or an image (78 px, an image 124 px); the cover a colour,
// a gradient or an image (IconPicker, CoverPicker; Plan 3 Task 9).
// The editor is its own chunk: the shell does not load BlockNote until a page opens.
// ⌘F opens the page's find bar (editor/FindBar.tsx, Plan 3 Task 11) over the page's top right.
// A database shows its table in place of the body (database/DatabaseView.tsx), full width; a
// database row shows its properties above its body (database/RowProperties.tsx, Plan 4 Task 10).
// A locked database says so under its title (LockBanner's database copy, Plan 5 Task 9). `embedded`:
// a row page shown in a peek over its database (database/peek/Peek.tsx): the find bar stays the
// page's behind it. A database template's page (Plan 6 Task 8) says so above its title
// (TemplateBanner); an empty row of a database with templates offers them above its body. A page
// in the trash says so across its top, with Geri yükle / Kalıcı olarak sil (TrashBanner, Plan 6 Task 13).
// Plan 6 Task 5: the page's discussion (comments/PageDiscussion.tsx, drawn by the editor chunk) sits
// under the title, on a row page under its properties; a database page has none.

const PageEditor = lazy(() => import('../editor/PageEditor'));
const SAVE_MS = 300;

export function PageView({ page, embedded = false }: { page: TreePage; embedded?: boolean }) {
  const m = useT();
  const state = usePageState(page.id);
  const detail = state.detail;
  const locked = !!detail?.locked;
  // Title, icon and cover need `edit`; a locked page keeps them until it is unlocked for everyone.
  const editable = canEdit(page) && !locked && !detail?.trashed_at;
  const cover = detail?.cover ?? null;
  const coverSrc = cover ? coverImage(cover) : null;
  const iconKind = parseIcon(page.icon)?.kind;
  const [picker, setPicker] = useState<{ kind: 'emoji' | 'cover'; anchor: HTMLElement } | null>(null);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [frameEl, setFrameEl] = useState<HTMLDivElement | null>(null);
  usePageBleed(frameEl, { off: useIsPhone() });
  const finding = useFindOpen() === page.id && !embedded;
  // "Yorum ekle" among the title's hover controls (Plan 6 Task 5): a new page discussion, for readers who may comment.
  const commentable = useCommentPage(page.id).commentable && !!detail && detail.comments_top !== 'off' && page.kind !== 'database';

  useEffect(() => {
    void loadPage(page.id);
    // The find bar belongs to the page it was opened on (a peek's row never opens one).
    return () => {
      if (!embedded) closeFind();
    };
  }, [page.id, embedded]);

  // A `file:` cover or icon of another page is copied under this one first (page/file-copies.ts).
  const changeCover = (next: string | null) => void carryFileValue(next, page.id).then((cover) => savePage(page.id, { cover }));
  const changeIcon = (next: string | null) => void carryFileValue(next, page.id).then((icon) => setIcon(page.id, icon));
  const isDatabase = page.kind === 'database';
  const frame = ['page-frame', (detail?.full_width || isDatabase) && 'full', detail && detail.font !== 'default' && `font-${detail.font}`, detail?.small_text && 'small-text']
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <div ref={setScroller} className="page-scroll" data-testid={embedded ? 'peek-page' : 'page-view'}>
        {!!detail?.trashed_at && detail.id === page.id && <TrashBanner page={detail} />}
        {cover && (
          <div className="page-cover" style={{ background: coverStyle(cover) }} data-testid="page-cover">
            {coverSrc && <img className="page-cover-image" src={coverSrc} alt="" draggable={false} referrerPolicy="no-referrer" />}
            {editable && (
              <div className="cover-controls">
                <button type="button" className="cover-button" onClick={(e) => setPicker({ kind: 'cover', anchor: e.currentTarget })}>
                  {m.page.changeCover}
                </button>
                <button type="button" className="cover-button" onClick={() => changeCover(null)}>
                  {m.page.removeCover}
                </button>
              </div>
            )}
          </div>
        )}
        <div ref={setFrameEl} className={frame} data-testid="page-frame" data-font={detail?.font ?? 'default'}>
          <div className="page-column" data-testid="page-column">
            {page.kind === 'row' && detail?.template && page.parent_id && <TemplateBanner dbId={page.parent_id} />}
            <div className={`page-header${cover ? ' has-cover' : ''}${page.icon ? ' has-icon' : ''}`}>
              {page.icon && (
                <button
                  type="button"
                  className={`page-icon${iconKind === 'image' ? ' image' : iconKind === 'icon' ? ' lucide' : ''}`}
                  aria-label={m.emoji.title}
                  disabled={!editable}
                  onClick={(e) => setPicker({ kind: 'emoji', anchor: e.currentTarget })}
                >
                  <PageIcon icon={page.icon} size={iconKind === 'image' ? 124 : 78} />
                </button>
              )}
              {(editable || commentable) && (
                <div className="page-controls">
                  {editable && !page.icon && (
                    <button type="button" className="page-control" onClick={() => void setIcon(page.id, randomEmoji())}>
                      <Smile size={16} /> {m.page.addIcon}
                    </button>
                  )}
                  {editable && detail && !cover && (
                    <button type="button" className="page-control" onClick={() => changeCover(randomCover())}>
                      <Image size={16} /> {m.page.addCover}
                    </button>
                  )}
                  {commentable && (
                    <button type="button" className="page-control" data-testid="page-comment-add" onClick={() => setComposing(page.id, true)}>
                      <MessageSquarePlus size={16} /> {m.commentsPanel.add}
                    </button>
                  )}
                </div>
              )}
              <PageTitle page={page} editable={editable} />
              {/* Backlinks under the title (Plan 6 Task 6): pages, rows and row pages; a database page and a template show none. */}
              {detail && !isDatabase && !detail.template && <Backlinks pageId={page.id} backlinks={detail.backlinks} />}
            </div>
            {isDatabase && detail && page.imported && <LockBanner page={detail} imported />}
            {isDatabase && detail && locked && !page.imported && <LockBanner page={detail} database />}
            {isDatabase ? (
              <DatabaseView db={page.id} />
            ) : (
              <>
                {page.kind === 'row' && <RowProperties page={page} />}
                <DiscussionSlot pageId={page.id} />
                <div className="page-body" data-testid="page-body">
                  {detail && page.imported && <LockBanner page={detail} imported />}
                  {detail && locked && !state.unlocked && !page.imported && <LockBanner page={detail} />}
                  {page.kind === 'row' && detail && !detail.template && page.parent_id && state.room.empty === true && bodyEditable(page, state) && (
                    <EmptyRowTemplates rowId={page.id} dbId={page.parent_id} />
                  )}
                  {detail && (
                    <Suspense fallback={null}>
                      <PageEditor page={page} detail={detail} editable={bodyEditable(page, state)} />
                    </Suspense>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
        {picker?.kind === 'emoji' && (
          <IconPicker anchor={picker.anchor} pageId={page.id} hasIcon={!!page.icon} onClose={() => setPicker(null)} onPick={changeIcon} />
        )}
        {picker?.kind === 'cover' && <CoverPicker anchor={picker.anchor} pageId={page.id} onClose={() => setPicker(null)} onPick={(v) => changeCover(v)} />}
      </div>
      {finding && <FindBar page={scroller} />}
    </>
  );
}

/** Where the page's discussion goes (the editor draws it there, so the shell never loads BlockNote for it). */
function DiscussionSlot({ pageId }: { pageId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setDiscussionSlot(pageId, ref.current);
    return () => setDiscussionSlot(pageId, null);
  }, [pageId]);
  return <div ref={ref} className="page-discussion-slot" />;
}

/** The title: plain text, saved 300 ms after typing stops and on blur; the sidebar and tab follow as you type. */
function PageTitle({ page, editable }: { page: TreePage; editable: boolean }) {
  const m = useT();
  const ref = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<string | null>(null);

  const flush = async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = undefined;
    const title = pending.current;
    pending.current = null;
    if (title === null) return;
    try {
      await api.patchPage(page.id, { title });
    } catch (e) {
      toast((e as Error).message);
      await refreshTree();
    }
  };

  // Show the stored title unless the user is typing in it.
  useEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el && el.textContent !== page.title) el.textContent = page.title;
  }, [page.title, page.id]);

  useEffect(() => {
    if (consumeFocusTitle(page.id)) ref.current?.focus();
    return () => {
      void flush();
    };
  }, [page.id]);

  // The heading holds the editable title (a heading cannot itself be a textbox); the heading's name is the title.
  return (
    <h1 className="page-title-heading">
      <span
        ref={ref}
        className="page-title"
        data-testid="page-title"
        data-page-id={page.id}
        data-placeholder={m.page.titlePlaceholder}
        contentEditable={editable ? 'plaintext-only' : false}
        suppressContentEditableWarning
        spellCheck
        role="textbox"
        aria-label={m.page.titlePlaceholder}
        aria-readonly={!editable}
        onInput={(e) => {
          const el = e.currentTarget;
          if (!el.textContent) el.textContent = '';
          const title = (el.textContent ?? '').replace(/\n/g, ' ');
          pending.current = title;
          patchLocalPage(page.id, { title });
          patchOffTree(page.id, { title });
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => void flush(), SAVE_MS);
        }}
        onBlur={() => void flush()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
    </h1>
  );
}
