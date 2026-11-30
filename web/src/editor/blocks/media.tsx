import { audioParse, defaultBlockSpecs, fileParse, imageParse, videoParse } from '@blocknote/core';
import { FilePanelExtension } from '@blocknote/core/extensions';
import { createReactBlockSpec, useUploadLoading } from '@blocknote/react';
import { AudioLines, Download, File as FileIcon, FileType, Film, Image as ImageIcon, Maximize2, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useLocale, useT } from '../../i18n';
import type { AnyEditor } from '../actions';
import { ImageViewer } from './image-viewer';

// The media blocks (parity 2.6 "Medya"; Plan 3 Task 9): image, video, audio and file, drawn
// with our own frame instead of BlockNote's (its "Loading..." text and its add button, a div,
// are neither translated nor reachable by keyboard). An empty block is a button that opens the
// file panel (MediaPanel.tsx: Yükle / Bağlantı); while its upload runs it says "Yükleniyor…".
// An image or a video can be resized by its handles (mouse, or ←/→ on a focused handle) and
// keeps the width in `previewWidth`; `textAlignment` places it, `caption` is the line under it.
// An image has `alt` (its accessible name, else its file name), `link` (http(s), opened with
// ⌘/Ctrl-click while editing, a plain click when read-only) and a full-screen viewer. Video and
// audio use the browser's own players; a file shows its name, size and "İndir". The props are
// BlockNote's own plus ours (shared/src/blocks BLOCK_SPECS), so the room's documents keep them.

export type MediaType = 'image' | 'video' | 'audio' | 'file' | 'pdf';
export const MEDIA_TYPES: ReadonlySet<string> = new Set<MediaType>(['image', 'video', 'audio', 'file', 'pdf']);
export type MediaBlock = { id: string; type: string; props: Record<string, unknown> };

const ICONS: Record<MediaType, LucideIcon> = { image: ImageIcon, video: Film, audio: AudioLines, file: FileIcon, pdf: FileType };

/** An address a media element may load or link to: this app's files, http(s), or a data image. */
export function safeUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  if (url.startsWith('/api/files/') || /^https?:\/\//i.test(url)) return url;
  return null;
}

/** "İndir": the file saved under its name (a same-origin download; another site's file opens in a tab). */
export function downloadFile(url: string, name: string) {
  const a = document.createElement('a');
  a.href = url;
  if (url.startsWith('/')) a.download = name || '';
  else {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  document.body.append(a);
  a.click();
  a.remove();
}

/** Opens the file panel of a block (Yükle / Bağlantı), as "Değiştir" and the empty block do. */
export const openFilePanel = (editor: AnyEditor, blockId: string) => editor.getExtension(FilePanelExtension)?.showMenu(blockId);

const MIN_WIDTH = 64;
const KEY_STEP = 16;

/** The width being dragged, and the handles' mouse and keyboard handlers. */
function useResize(block: MediaBlock, editor: AnyEditor, frame: React.RefObject<HTMLDivElement | null>) {
  const stored = Number(block.props.previewWidth) || undefined;
  const [width, setWidth] = useState<number | undefined>(stored);
  const drag = useRef<{ side: 'left' | 'right'; x: number; w: number; now: number } | null>(null);
  useEffect(() => setWidth(stored), [stored]);
  const maxWidth = () => editor.domElement?.firstElementChild?.clientWidth || Number.MAX_VALUE;
  const centered = block.props.textAlignment === 'center';
  const clamp = (w: number) => Math.round(Math.min(Math.max(w, MIN_WIDTH), maxWidth()));
  const save = (w: number) => {
    if (editor.getBlock(block.id)) editor.updateBlock(block.id, { props: { previewWidth: w } } as never);
  };
  const onPointerDown = (side: 'left' | 'right') => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!editor.isEditable || !frame.current) return;
    e.preventDefault();
    e.stopPropagation();
    const w = frame.current.clientWidth;
    drag.current = { side, x: e.clientX, w, now: w };
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dx = (d.side === 'right' ? ev.clientX - d.x : d.x - ev.clientX) * (centered ? 2 : 1);
      d.now = clamp(d.w + dx);
      setWidth(d.now);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const d = drag.current;
      drag.current = null;
      if (d && d.now !== d.w) save(d.now);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const onKeyDown = (side: 'left' | 'right') => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!editor.isEditable || !frame.current || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    e.stopPropagation();
    const grow = (e.key === 'ArrowRight') === (side === 'right');
    const next = clamp(frame.current.clientWidth + (grow ? 1 : -1) * KEY_STEP * (e.shiftKey ? 4 : 1));
    setWidth(next);
    save(next);
  };
  return { width, onPointerDown, onKeyDown };
}

/**
 * A media block's frame: the add button while it has no address, "Yükleniyor…" while its upload
 * runs, else the element with its handles and caption.
 */
function MediaFrame(props: { block: MediaBlock; editor: AnyEditor; type: MediaType; resizable?: boolean; children: ReactNode }) {
  const { block, editor, type, resizable, children } = props;
  const m = useT();
  const t = m.editor.media;
  const loading = useUploadLoading(block.id);
  const frame = useRef<HTMLDivElement>(null);
  const { width, onPointerDown, onKeyDown } = useResize(block, editor, frame);
  const Icon = ICONS[type];
  const caption = typeof block.props.caption === 'string' ? block.props.caption : '';
  // "Önizleme" off (a block written that way elsewhere): the file's name row instead of the player.
  const preview = type === 'file' || block.props.showPreview !== false;
  if (loading) {
    return (
      <div className="ern-media-empty" role="status" contentEditable={false} data-testid={`media-${type}`}>
        <Icon size={20} aria-hidden /> {t.uploading}
      </div>
    );
  }
  if (!block.props.url) {
    return (
      <div className="ern-media" contentEditable={false} data-testid={`media-${type}`}>
        <button
          type="button"
          className="ern-media-empty ern-media-add"
          disabled={!editor.isEditable}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => openFilePanel(editor, block.id)}
        >
          <Icon size={20} aria-hidden /> {t.add[type]}
        </button>
      </div>
    );
  }
  const handle = (side: 'left' | 'right') => (
    <button
      type="button"
      className={`ern-resize-handle ${side}`}
      aria-label={t.resize}
      title={t.resize}
      onPointerDown={onPointerDown(side)}
      onKeyDown={onKeyDown(side)}
      onMouseDown={(e) => e.preventDefault()}
    />
  );
  return (
    <figure className="ern-media" contentEditable={false} data-testid={`media-${type}`}>
      <div ref={frame} className={`ern-media-frame ern-media-${type}`} style={width && preview ? { width } : undefined}>
        {preview ? children : <FileBody block={block} />}
        {resizable && preview && editor.isEditable && (
          <>
            {handle('left')}
            {handle('right')}
          </>
        )}
      </div>
      {caption && <figcaption className="ern-media-caption">{caption}</figcaption>}
    </figure>
  );
}

function ImageBody({ block, editor }: { block: MediaBlock; editor: AnyEditor }) {
  const t = useT().editor.media;
  const [viewer, setViewer] = useState(false);
  const src = safeUrl(block.props.url);
  const name = String(block.props.name ?? '');
  const alt = String(block.props.alt || name);
  const link = typeof block.props.link === 'string' && /^https?:\/\//i.test(block.props.link) ? block.props.link : null;
  if (!src) return null;
  const img = <img className="ern-media-image" src={src} alt={alt} draggable={false} referrerPolicy="no-referrer" />;
  return (
    <>
      {link ? (
        <a
          className="ern-media-link"
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            // While editing, a click selects the image; ⌘/Ctrl-click opens the link.
            if (editor.isEditable && !e.metaKey && !e.ctrlKey) e.preventDefault();
          }}
        >
          {img}
        </a>
      ) : (
        img
      )}
      <button
        type="button"
        className="ern-media-expand"
        aria-label={t.fullScreen}
        title={t.fullScreen}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setViewer(true)}
      >
        <Maximize2 size={14} aria-hidden />
      </button>
      {viewer && <ImageViewer src={src} alt={alt} name={name} onClose={() => setViewer(false)} />}
    </>
  );
}

/** A file's size from its answer's Content-Length (this app's files only); null while unknown. */
function useFileSize(url: string | null): number | null {
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    setSize(null);
    if (!url?.startsWith('/api/files/')) return;
    let live = true;
    fetch(url, { method: 'HEAD', credentials: 'same-origin' })
      .then((r) => {
        const n = Number(r.headers.get('content-length'));
        if (live && r.ok && Number.isFinite(n)) setSize(n);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [url]);
  return size;
}

/** "12 kB", "3,4 MB" in the interface language. */
export function formatSize(bytes: number, locale: string): string {
  const [unit, n] = bytes < 1024 ? (['byte', bytes] as const) : bytes < 1024 * 1024 ? (['kilobyte', bytes / 1024] as const) : (['megabyte', bytes / 1024 / 1024] as const);
  return new Intl.NumberFormat(locale, { style: 'unit', unit, maximumFractionDigits: 1 }).format(n);
}

function FileBody({ block }: { block: MediaBlock }) {
  const t = useT().editor.media;
  const locale = useLocale();
  const url = safeUrl(block.props.url);
  const name = String(block.props.name || block.props.url || '');
  const size = useFileSize(url);
  return (
    <div className="ern-file-row" data-testid="file-row">
      <FileIcon size={18} aria-hidden className="ern-file-icon" />
      <span className="ern-file-name">{name}</span>
      {size !== null && <span className="ern-file-size">{formatSize(size, locale)}</span>}
      {url && (
        <a className="ern-file-download" href={url} {...(url.startsWith('/') ? { download: name } : { target: '_blank', rel: 'noopener noreferrer' })} title={t.download}>
          <Download size={14} aria-hidden /> {t.download}
        </a>
      )}
    </div>
  );
}

const base = <T extends 'image' | 'video' | 'audio' | 'file'>(type: T) => defaultBlockSpecs[type].config.propSchema;
const ALIGNMENT = { default: 'left', values: ['left', 'center', 'right', 'justify'] } as const;
const PREVIEW = { default: true } as const;

type RenderProps = { block: MediaBlock; editor: AnyEditor };
const as = (p: unknown) => p as RenderProps;

/** Plain HTML of a media block for copying out (a link, or an image). */
function External({ block, image }: { block: MediaBlock; image?: boolean }) {
  const url = safeUrl(block.props.url);
  if (!url) return <p />;
  const caption = String(block.props.caption ?? '');
  const body = image ? <img src={url} alt={String(block.props.alt || block.props.name || '')} /> : <a href={url}>{String(block.props.name || url)}</a>;
  return caption ? (
    <figure>
      {body}
      <figcaption>{caption}</figcaption>
    </figure>
  ) : (
    body
  );
}

export const image = createReactBlockSpec(
  { type: 'image', propSchema: { ...base('image'), alt: { default: '' }, link: { default: '' } }, content: 'none' },
  {
    meta: { fileBlockAccept: ['image/*'] },
    parse: imageParse(),
    runsBefore: ['file'],
    render: (p) => (
      <MediaFrame {...as(p)} type="image" resizable>
        <ImageBody {...as(p)} />
      </MediaFrame>
    ),
    toExternalHTML: (p) => <External block={as(p).block} image />,
  },
)();

export const video = createReactBlockSpec(
  { type: 'video', propSchema: base('video'), content: 'none' },
  {
    meta: { fileBlockAccept: ['video/*'] },
    parse: videoParse({}),
    runsBefore: ['file'],
    render: (p) => {
      const src = safeUrl(as(p).block.props.url);
      return (
        <MediaFrame {...as(p)} type="video" resizable>
          {src && <video className="ern-media-video" src={src} controls preload="metadata" />}
        </MediaFrame>
      );
    },
    toExternalHTML: (p) => <External block={as(p).block} />,
  },
)();

export const audio = createReactBlockSpec(
  { type: 'audio', propSchema: { ...base('audio'), textAlignment: ALIGNMENT }, content: 'none' },
  {
    meta: { fileBlockAccept: ['audio/*'] },
    parse: audioParse(),
    runsBefore: ['file'],
    render: (p) => {
      const src = safeUrl(as(p).block.props.url);
      return (
        <MediaFrame {...as(p)} type="audio">
          {src && <audio className="ern-media-audio" src={src} controls preload="metadata" />}
        </MediaFrame>
      );
    },
    toExternalHTML: (p) => <External block={as(p).block} />,
  },
)();

export const file = createReactBlockSpec(
  { type: 'file', propSchema: { ...base('file'), textAlignment: ALIGNMENT, showPreview: PREVIEW }, content: 'none' },
  {
    meta: { fileBlockAccept: ['*/*'] },
    parse: fileParse(),
    render: (p) => (
      <MediaFrame {...as(p)} type="file">
        <FileBody block={as(p).block} />
      </MediaFrame>
    ),
    toExternalHTML: (p) => <External block={as(p).block} />,
  },
)();

export { MediaFrame };
