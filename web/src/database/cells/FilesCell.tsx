import type { FileValue } from '@ernation/shared';
import { ArrowDown, ArrowUp, GripVertical, Link2, Paperclip, Upload, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { uploadFile } from '../../editor/uploads';
import { useT } from '../../i18n';
import { toast } from '../../ui/toast';
import { Popover } from '../../ui/Popover';
import { CellButton, type EditProps } from './CellButton';

// Files & media (parity §2.10): uploads go to the row page (POST /api/files, Plan 3), a link is
// added by its address, files are reordered by dragging or with their up and down buttons, and
// removed one by one. Each change writes
// the whole list.

/** A link's name: its last path part, else its host. */
export function linkName(url: string): string {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).at(-1) ?? '');
    return (last || u.host).slice(0, 255);
  } catch {
    return url.slice(0, 255);
  }
}

const filesOf = (v: unknown): FileValue[] => (Array.isArray(v) ? (v as FileValue[]) : []);

/** `rowId`: the row page uploads go to; null (a form's answer, its row not made yet): links only. */
export function FilesCell({ value, rowId, ...props }: EditProps & { value: unknown; rowId: string | null }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <FilesPicker value={value} rowId={rowId} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}

function FilesPicker({ value, rowId, label, anchor, onWrite, onClose }: { value: unknown; rowId: string | null; label: string; anchor: HTMLElement; onWrite(v: unknown): void; onClose(): void }) {
  const m = useT();
  // What the cell holds now (also when an upload ends): every change applies to it, never to a copy
  // taken when the picker opened.
  const files = filesOf(value);
  const latest = useRef(files);
  latest.current = files;
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const write = (next: FileValue[]) => onWrite(next.length ? next : null);
  const addLink = () => {
    const url = link.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return;
    setLink('');
    write([...files, { name: linkName(url), url }]);
  };
  const upload = async (list: FileList | null) => {
    if (!list?.length || rowId === null) return;
    setBusy(true);
    const added: FileValue[] = [];
    for (const file of list) {
      try {
        added.push({ name: (file.name || 'file').slice(0, 255), url: await uploadFile(rowId, file) });
      } catch (e) {
        toast((e as Error).message);
      }
    }
    setBusy(false);
    if (added.length) write([...latest.current, ...added]);
  };
  const move = (from: number, to: number) => {
    if (from === to) return;
    const next = [...files];
    const [f] = next.splice(from, 1);
    next.splice(to, 0, f!);
    write(next);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} label={label} className="db-popover" width={320}>
      {files.length > 0 && (
        <ul className="db-file-list">
          {files.map((f, i) => (
            <li
              key={`${f.url}-${i}`}
              className={`db-file-row${drag === i ? ' dragging' : ''}`}
              draggable
              onDragStart={(e) => {
                setDrag(i);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => drag !== null && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (drag !== null) move(drag, i);
                setDrag(null);
              }}
              onDragEnd={() => setDrag(null)}
            >
              <GripVertical size={14} className="db-grip" aria-hidden />
              <a className="db-file" href={f.url} target="_blank" rel="noopener noreferrer">
                <Paperclip size={14} aria-hidden />
                <span className="db-file-name">{f.name}</span>
              </a>
              {/* Reordering by keyboard as well as by dragging (WCAG 2.1.1). */}
              <button type="button" className="db-tag-remove" aria-label={m.database.files.moveUp(f.name)} title={m.database.files.moveUp(f.name)} disabled={i === 0} onClick={() => move(i, i - 1)}>
                <ArrowUp size={12} aria-hidden />
              </button>
              <button
                type="button"
                className="db-tag-remove"
                aria-label={m.database.files.moveDown(f.name)}
                title={m.database.files.moveDown(f.name)}
                disabled={i === files.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <ArrowDown size={12} aria-hidden />
              </button>
              <button type="button" className="db-tag-remove" aria-label={m.database.remove(f.name)} onClick={() => write(files.filter((_, j) => j !== i))}>
                <X size={12} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      {rowId !== null && (
        <>
          <button type="button" className="menu-item" disabled={busy} onClick={() => input.current?.click()}>
            <span className="menu-icon">
              <Upload size={16} />
            </span>
            <span>{busy ? m.database.files.uploading : m.database.files.upload}</span>
          </button>
          <input ref={input} type="file" multiple hidden onChange={(e) => void upload(e.currentTarget.files)} />
        </>
      )}
      <div className="db-link-row">
        <Link2 size={16} className="db-link-row-icon" aria-hidden />
        <input
          className="text-input"
          type="url"
          value={link}
          placeholder={m.database.files.linkPlaceholder}
          aria-label={m.database.files.link}
          onChange={(e) => setLink(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addLink();
            }
          }}
        />
        <button type="button" className="secondary-button db-small-button" onClick={addLink}>
          {m.database.files.add}
        </button>
      </div>
    </Popover>
  );
}
