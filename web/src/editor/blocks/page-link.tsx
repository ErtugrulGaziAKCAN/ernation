import { createReactBlockSpec } from '@blocknote/react';
import { ArrowUpRight } from 'lucide-react';
import { PageRefLink } from './page-ref';

// "Sayfaya bağlantı" (parity 2.6): a row that links to another page, like a subpage row with
// an arrow on its icon. Icon and title come from the reader's tree: the block keeps the page's id
// only (P5b-R45; `label` stays in the schema for documents stored before, and is never written).

export const pageLink = createReactBlockSpec(
  { type: 'pageLink', propSchema: { pageId: { default: '' }, label: { default: '' } }, content: 'none' },
  {
    render: ({ block }) => (
      <div className="ern-page-row" contentEditable={false}>
        <PageRefLink
          pageId={block.props.pageId}
          label={block.props.label}
          className="ern-page-link"
          testId="page-link-block"
          extra={<ArrowUpRight className="ern-page-link-arrow" size={12} strokeWidth={2.5} aria-hidden />}
        />
      </div>
    ),
  },
)();
