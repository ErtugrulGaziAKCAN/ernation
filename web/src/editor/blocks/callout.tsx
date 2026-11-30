import { createReactBlockSpec } from '@blocknote/react';
import { useState } from 'react';
import { useT } from '../../i18n';
import { EmojiPicker } from '../../page/EmojiPicker';

// Callout (parity 2.6, 3.3): an icon and inline text on a coloured box (padding 12 px, radius
// 10 px, default background gray); nested blocks sit inside the box (editor.css). The icon
// button opens the emoji picker.

export const callout = createReactBlockSpec(
  { type: 'callout', propSchema: { icon: { default: '💡' }, backgroundColor: { default: 'gray' } }, content: 'inline' },
  {
    render: function Callout({ block, editor, contentRef }) {
      const m = useT();
      const [anchor, setAnchor] = useState<HTMLElement | null>(null);
      return (
        <div className="ern-callout">
          <span className="ern-callout-icon-wrap" contentEditable={false}>
            <button
              type="button"
              className="ern-callout-icon"
              aria-label={m.editor.calloutIcon}
              aria-haspopup="dialog"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => editor.isEditable && setAnchor(anchor ? null : e.currentTarget)}
            >
              {block.props.icon || '💡'}
            </button>
          </span>
          <div className="ern-callout-text" ref={contentRef} />
          {anchor && (
            <EmojiPicker
              anchor={anchor}
              hasIcon={false}
              onClose={() => setAnchor(null)}
              onPick={(emoji) => {
                if (emoji) editor.updateBlock(block.id, { props: { icon: emoji } });
              }}
            />
          )}
        </div>
      );
    },
  },
)();
