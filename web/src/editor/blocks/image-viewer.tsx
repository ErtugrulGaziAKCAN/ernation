import { Download } from 'lucide-react';
import { useT } from '../../i18n';
import { Modal } from '../../ui/Modal';

// An image block's full-screen viewer (parity 2.6 "Görsel"): the image as large as the window
// allows over the dimmed page, its name, "İndir" and "Kapat"; Esc and a press beside it close it
// (ui/Modal.tsx: focus moves in and back, Tab stays inside).

export function ImageViewer({ src, alt, name, onClose }: { src: string; alt: string; name: string; onClose: () => void }) {
  const t = useT().editor.media;
  const sameOrigin = src.startsWith('/');
  return (
    <Modal label={t.viewer} title={name || t.viewer} onClose={onClose} className="ern-viewer">
      <div className="ern-viewer-body">
        <img className="ern-viewer-image" src={src} alt={alt} referrerPolicy="no-referrer" />
      </div>
      <div className="ern-viewer-foot">
        <a className="secondary-button small" href={src} {...(sameOrigin ? { download: name } : { target: '_blank', rel: 'noopener noreferrer' })}>
          <Download size={14} aria-hidden /> {t.download}
        </a>
      </div>
    </Modal>
  );
}
