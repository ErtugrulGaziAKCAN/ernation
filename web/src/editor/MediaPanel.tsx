import { filenameFromURL } from '@blocknote/core';
import { FilePanelExtension } from '@blocknote/core/extensions';
import { useExtensionState } from '@blocknote/react';
import { useRef, useState } from 'react';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import { TabStrip } from '../ui/TabStrip';
import type { AnyEditor } from './actions';
import { MEDIA_TYPES, type MediaType } from './blocks/media';
import { typedMediaUrl } from './media-url';
import { panelUploads } from './uploads';

// The file panel of a media block (Plan 3 Task 9), in place of BlockNote's: it opens when an
// empty image, video, audio, file or PDF block is inserted or clicked, and from the toolbar's
// "Değiştir". "Yükle" sends the chosen file through the editor's `uploadFile` (uploads.ts: the
// per-file limit is checked first, a server refusal shows its own text); "Bağlantı" takes an
// https address ("Bağlantıyı yapıştırın"; anything else: "Geçerli bir https bağlantısı yapıştırın."). Our Popover: focus inside, Esc and a press outside
// close it, and the caret goes back to the text.

const ACCEPT: Record<MediaType, string> = { image: 'image/*', video: 'video/*', audio: 'audio/*', file: '*/*', pdf: 'application/pdf' };


export function MediaPanel({ editor }: { editor: AnyEditor }) {
  const blockId = useExtensionState(FilePanelExtension, { editor }) as string | undefined;
  const block = blockId ? (editor.getBlock(blockId) as { id: string; type: string } | undefined) : undefined;
  if (!block || !MEDIA_TYPES.has(block.type)) return null;
  return <Panel key={block.id} editor={editor} blockId={block.id} type={block.type as MediaType} />;
}

function Panel({ editor, blockId, type }: { editor: AnyEditor; blockId: string; type: MediaType }) {
  const m = useT();
  const t = m.editor.media;
  const [tab, setTab] = useState<'upload' | 'link'>('upload');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const anchor = editor.domElement?.querySelector(`[data-id="${CSS.escape(blockId)}"] .bn-block-content`) ?? editor.domElement ?? document.body;
  const close = () => {
    editor.getExtension(FilePanelExtension)?.closeMenu();
    requestAnimationFrame(() => editor.focus());
  };
  const upload = async (file: File | undefined) => {
    if (!file || !editor.uploadFile) return;
    setError(null);
    setBusy(true);
    // The panel shows a failure itself: the editor's upload hook (PageEditor) leaves it alone.
    panelUploads.add(blockId);
    try {
      const got = await editor.uploadFile(file, blockId);
      const src = typeof got === 'string' ? got : '';
      if (src && editor.getBlock(blockId)) editor.updateBlock(blockId, { props: { url: src, name: file.name } } as never);
      close();
    } catch (e) {
      setError((e as Error).message || m.unexpected);
    } finally {
      panelUploads.delete(blockId);
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  const embed = () => {
    const v = typedMediaUrl(url);
    if (!v) {
      setError(m.emoji.invalidLink);
      return;
    }
    if (editor.getBlock(blockId)) editor.updateBlock(blockId, { props: { url: v, name: filenameFromURL(v) } } as never);
    close();
  };
  return (
    <Popover anchor={anchor as HTMLElement} onClose={close} width={360} label={t.add[type]} className="ern-media-panel">
      <TabStrip
        label={t.add[type]}
        value={tab}
        onChange={(k) => {
          setTab(k);
          setError(null);
        }}
        tabs={[
          { key: 'upload', label: t.upload },
          { key: 'link', label: t.link },
        ]}
      >
        {tab === 'upload' ? (
          <div className="picker-form">
            <button type="button" className="primary-button small" autoFocus disabled={busy} onClick={() => input.current?.click()}>
              {busy ? t.uploading : t.chooseFile}
            </button>
            <input ref={input} type="file" accept={ACCEPT[type]} hidden onChange={(e) => void upload(e.target.files?.[0])} />
          </div>
        ) : (
          <form
            className="picker-form"
            onSubmit={(e) => {
              e.preventDefault();
              embed();
            }}
          >
            <input
              className="text-input"
              aria-label={t.link}
              placeholder={t.linkPlaceholder}
              value={url}
              autoFocus
              onChange={(e) => {
                setUrl(e.target.value);
                setError(null);
              }}
            />
            <button type="submit" className="primary-button small">
              {t.embed}
            </button>
          </form>
        )}
        {error && (
          <p className="form-error picker-error" role="alert">
            {error}
          </p>
        )}
      </TabStrip>
    </Popover>
  );
}
