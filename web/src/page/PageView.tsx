import { Image, Smile } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, type TreePage } from '../api';
import { useT } from '../i18n';
import { consumeFocusTitle, setIcon } from '../shell/actions';
import { canEdit } from '../shell/tree-model';
import { patchLocalPage, refreshTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { CoverPicker } from './CoverPicker';
import { coverStyle, randomCover } from './covers';
import { EmojiPicker, randomEmoji } from './EmojiPicker';
import { fullWidthPages } from './page-prefs';

// A page: cover, icon, editable title (placeholder "Adsız"). The body editor
// arrives with Plan 4. "Simge ekle" shows on hover, like Notion; "Kapak ekle"
// is hidden until Plan 4's page read returns the cover (ADD_COVER).

const SAVE_MS = 300;
/** "Kapak ekle" waits for Plan 4: covers are saved, but no read returns them yet (GET /api/tree has none), so a reload loses them on screen. */
const ADD_COVER = false as boolean;

/** Covers set in this session (GET /api/tree does not carry covers; Plan 4's page read will). */
const covers = new Map<string, string | null>();

export function PageView({ page }: { page: TreePage }) {
  const m = useT();
  const editable = canEdit(page);
  const fullWidth = !!fullWidthPages.use()[page.id];
  const [cover, setCover] = useState<string | null>(covers.get(page.id) ?? null);
  const [picker, setPicker] = useState<{ kind: 'emoji' | 'cover'; anchor: HTMLElement } | null>(null);

  useEffect(() => setCover(covers.get(page.id) ?? null), [page.id]);

  const changeCover = async (next: string | null) => {
    covers.set(page.id, next);
    setCover(next);
    try {
      await api.patchPage(page.id, { cover: next });
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <div className="page-scroll" data-testid="page-view">
      {cover && (
        <div className="page-cover" style={{ background: coverStyle(cover) }} data-testid="page-cover">
          {editable && (
            <div className="cover-controls">
              <button type="button" className="cover-button" onClick={(e) => setPicker({ kind: 'cover', anchor: e.currentTarget })}>
                {m.page.changeCover}
              </button>
              <button type="button" className="cover-button" onClick={() => void changeCover(null)}>
                {m.page.removeCover}
              </button>
            </div>
          )}
        </div>
      )}
      <div className={`page-frame${fullWidth ? ' full' : ''}`}>
        <div className="page-column" data-testid="page-column">
          <div className={`page-header${cover ? ' has-cover' : ''}${page.icon ? ' has-icon' : ''}`}>
            {page.icon && (
              <button
                type="button"
                className="page-icon"
                aria-label={m.emoji.title}
                disabled={!editable}
                onClick={(e) => setPicker({ kind: 'emoji', anchor: e.currentTarget })}
              >
                <span className="emoji">{page.icon}</span>
              </button>
            )}
            {editable && (
              <div className="page-controls">
                {!page.icon && (
                  <button type="button" className="page-control" onClick={() => void setIcon(page.id, randomEmoji())}>
                    <Smile size={16} /> {m.page.addIcon}
                  </button>
                )}
                {ADD_COVER && !cover && (
                  <button type="button" className="page-control" onClick={() => void changeCover(randomCover())}>
                    <Image size={16} /> {m.page.addCover}
                  </button>
                )}
              </div>
            )}
            <PageTitle page={page} editable={editable} />
          </div>
          <div className="page-body" />
        </div>
      </div>
      {picker?.kind === 'emoji' && (
        <EmojiPicker anchor={picker.anchor} hasIcon={!!page.icon} onClose={() => setPicker(null)} onPick={(v) => void setIcon(page.id, v)} />
      )}
      {picker?.kind === 'cover' && <CoverPicker anchor={picker.anchor} onClose={() => setPicker(null)} onPick={(v) => void changeCover(v)} />}
    </div>
  );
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
