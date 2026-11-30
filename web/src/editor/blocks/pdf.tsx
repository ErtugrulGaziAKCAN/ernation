import { createReactBlockSpec } from '@blocknote/react';
import { Download, ExternalLink, FileType } from 'lucide-react';
import { useT } from '../../i18n';
import type { AnyEditor } from '../actions';
import { MediaFrame, safeUrl, type MediaBlock } from './media';

// The PDF block (parity 2.6 "PDF"; Plan 3 Task 9): the browser's own PDF viewer in an inline
// frame at `previewWidth` (resizable like an image), and a bar with the file's name, "Aç" (in a
// new tab) and "İndir". The props are the room's model (shared/src/blocks BLOCK_SPECS: the media
// props and `previewWidth` 0). An uploaded PDF is served inline with `frame-ancestors 'self'`
// (worker/src/files/routes.ts), so only this app may frame it.

type Props = { block: MediaBlock; editor: AnyEditor };

const str = (v: string) => ({ default: v });

function PdfBody({ block }: Props) {
  const t = useT().editor.media;
  const url = safeUrl(block.props.url);
  const name = String(block.props.name || '');
  if (!url) return null;
  return (
    <>
      <iframe className="ern-pdf-frame" src={url} title={name || t.pdf} referrerPolicy="no-referrer" />
      <div className="ern-pdf-bar">
        <FileType size={16} aria-hidden className="ern-file-icon" />
        <span className="ern-file-name">{name || t.pdf}</span>
        <a className="ern-file-download" href={url} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={14} aria-hidden /> {t.open}
        </a>
        <a className="ern-file-download" href={url} {...(url.startsWith('/') ? { download: name } : { target: '_blank', rel: 'noopener noreferrer' })}>
          <Download size={14} aria-hidden /> {t.download}
        </a>
      </div>
    </>
  );
}

export const pdf = createReactBlockSpec(
  {
    type: 'pdf',
    propSchema: {
      backgroundColor: str('default'),
      url: str(''),
      name: str(''),
      caption: str(''),
      textAlignment: { default: 'left', values: ['left', 'center', 'right', 'justify'] },
      showPreview: { default: true },
      previewWidth: { default: 0 },
    },
    content: 'none',
  },
  {
    meta: { fileBlockAccept: ['application/pdf'] },
    render: (p) => (
      <MediaFrame {...(p as unknown as Props)} type="pdf" resizable>
        <PdfBody {...(p as unknown as Props)} />
      </MediaFrame>
    ),
    toExternalHTML: (p) => {
      const url = safeUrl((p as unknown as Props).block.props.url);
      return url ? <a href={url}>{String((p as unknown as Props).block.props.name || url)}</a> : <p />;
    },
  },
)();
