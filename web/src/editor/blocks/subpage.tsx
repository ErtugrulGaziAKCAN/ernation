import { createReactBlockSpec } from '@blocknote/react';
import { PageRefLink } from './page-ref';

// "Alt sayfa" (parity 2.6): a child page inside its parent's body (the room appends one for
// every new child page). Icon and title from the tree; the stored label shows only while the
// tree loads.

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
