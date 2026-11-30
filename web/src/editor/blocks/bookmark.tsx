import { createReactBlockSpec } from '@blocknote/react';
import { Bookmark } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { useT } from '../../i18n';
import type { AnyEditor } from '../actions';

// The bookmark block (parity 2.6 "Yer imi"; Plan 3 Task 9): a card with the page's title,
// description, address and image, from the slash item (an empty block asks for the address) or
// the address paste menu's "Yer imi oluştur". The editor that makes it asks
// GET /api/link-preview once and stores the answer in the block's props, so nobody asks again;
// when the preview fails the card shows the bare address. Its `url` is the address asked for,
// not where it redirected. While editing, a click selects the card and ⌘/Ctrl-click opens the
// page (as a linked image); read-only, a click opens it.

type Props = { url: string; title: string; description: string; image: string; icon: string };
type BlockLike = { id: string; props: Props };

/** An http(s) address as typed (a bare host gets https), or null. */
export function bookmarkUrl(typed: string): string | null {
  const v = typed.trim();
  if (!v || /\s/.test(v)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(v) && !/^[^:/]+:\d/.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname ? withScheme : null;
  } catch {
    return null;
  }
}

const loading = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const useLoading = (id: string) => useSyncExternalStore(subscribe, () => loading.has(id));

/** Bookmark blocks whose address field takes the focus when they are drawn (just inserted by "/Yer imi"). */
const focusNext = new Set<string>();
export const focusBookmarkInput = (blockId: string) => void focusNext.add(blockId);

/** Sets the bookmark's address, then fills title, description, image and icon from the link preview (one request). */
export async function fillBookmark(editor: AnyEditor, blockId: string, url: string) {
  if (!editor.getBlock(blockId)) return;
  editor.updateBlock(blockId, { props: { url, title: '', description: '', image: '', icon: '' } } as never);
  loading.add(blockId);
  changed();
  try {
    const p = await api.linkPreview(url);
    const now = editor.getBlock(blockId) as BlockLike | undefined;
    if (!now || now.props.url !== url) return;
    editor.updateBlock(blockId, { props: { title: p.title ?? '', description: p.description ?? '', image: p.image ?? '', icon: p.icon ?? '' } } as never);
  } catch {
    // No preview: the card shows the bare address.
  } finally {
    loading.delete(blockId);
    changed();
  }
}

const web = (v: string) => (/^https?:\/\//i.test(v) ? v : null);

function EmptyBookmark({ block, editor }: { block: BlockLike; editor: AnyEditor }) {
  const m = useT();
  const t = m.editor.bookmark;
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusNext.delete(block.id)) input.current?.focus();
  }, [block.id]);
  if (!editor.isEditable) {
    return (
      <div className="ern-media-empty">
        <Bookmark size={18} aria-hidden /> {t.label}
      </div>
    );
  }
  const submit = () => {
    const v = bookmarkUrl(url);
    if (!v) {
      setError(true);
      return;
    }
    void fillBookmark(editor, block.id, v);
  };
  return (
    <form
      className="ern-bookmark-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Bookmark size={18} aria-hidden className="ern-file-icon" />
      <input
        ref={input}
        className="text-input"
        aria-label={t.label}
        placeholder={m.editor.media.linkPlaceholder}
        value={url}
        aria-invalid={error}
        onChange={(e) => {
          setUrl(e.target.value);
          setError(false);
        }}
      />
      <button type="submit" className="primary-button small">
        {t.create}
      </button>
      {error && (
        <p className="form-error" role="alert">
          {m.editor.media.invalidLink}
        </p>
      )}
    </form>
  );
}

function BookmarkCard({ block, editor }: { block: BlockLike; editor: AnyEditor }) {
  const t = useT().editor.bookmark;
  const busy = useLoading(block.id);
  const { url, title, description } = block.props;
  const href = web(url);
  const image = web(block.props.image);
  const icon = web(block.props.icon);
  const shown = url.replace(/^https?:\/\//i, '');
  const Tag = href ? 'a' : 'div';
  return (
    <Tag
      className="ern-bookmark"
      data-testid="bookmark-card"
      {...(href ? { href, target: '_blank', rel: 'noopener noreferrer' } : {})}
      onClick={(e) => {
        // While editing, a click selects the card (as an image); ⌘/Ctrl-click opens the page.
        if (editor.isEditable && !e.metaKey && !e.ctrlKey) e.preventDefault();
      }}
    >
      <span className="ern-bookmark-text">
        <span className="ern-bookmark-title">{title || shown}</span>
        {(description || busy) && <span className="ern-bookmark-desc">{busy ? t.loading : description}</span>}
        <span className="ern-bookmark-url">
          {icon && <img className="ern-bookmark-icon" src={icon} alt="" width={16} height={16} referrerPolicy="no-referrer" />}
          <span>{shown}</span>
        </span>
      </span>
      {image && <img className="ern-bookmark-image" src={image} alt="" referrerPolicy="no-referrer" />}
    </Tag>
  );
}

const str = (v: string) => ({ default: v });

export const bookmark = createReactBlockSpec(
  { type: 'bookmark', propSchema: { url: str(''), title: str(''), description: str(''), image: str(''), icon: str('') }, content: 'none' },
  {
    render: ({ block, editor }) => (
      <div className="ern-bookmark-block" contentEditable={false}>
        {block.props.url ? <BookmarkCard block={block as BlockLike} editor={editor as unknown as AnyEditor} /> : <EmptyBookmark block={block as BlockLike} editor={editor as unknown as AnyEditor} />}
      </div>
    ),
    toExternalHTML: ({ block }) => {
      const href = web(block.props.url);
      return href ? <a href={href}>{block.props.title || block.props.url}</a> : <p />;
    },
  },
)();
