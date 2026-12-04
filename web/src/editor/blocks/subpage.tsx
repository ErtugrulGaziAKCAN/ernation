import { createReactBlockSpec } from '@blocknote/react';
import { PageRefLink } from './page-ref';

// "Alt sayfa" (parity 2.6): a child page inside its parent's body (the room appends one for
// every new child page). Icon and title from the reader's tree: the block keeps the page's id only
// (P5b-R45; `label` stays in the schema for documents stored before, and is never written).

export const subpage = createReactBlockSpec(
  { type: 'subpage', propSchema: { pageId: { default: '' }, label: { default: '' } }, content: 'none' },
  {
    render: ({ block }) => (
      <div className="ern-page-row" contentEditable={false}>
        <PageRefLink pageId={block.props.pageId} label={block.props.label} className="ern-page-link ern-subpage" testId="subpage-block" />
      </div>
    ),
  },
)();
