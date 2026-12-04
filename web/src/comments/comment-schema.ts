import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs, defaultStyleSpecs } from '@blocknote/core';
import { file, image } from '../editor/blocks/media';
import { commentMention } from './CommentMention';

// The schema of the comment editors (Plan 6 Task 4): the comment body the room accepts
// (shared/src/comments/body.ts): paragraphs, bulleted and numbered lists, images and files
// (uploaded with `for=comment` under the commented page), styled text, links and mentions. The
// mention draws what this reader may see: a person or a page out of their reach shows as
// "Erişilemeyen kişi" / "Erişilemeyen sayfa" (CommentMention.tsx).

// The comment editor has no colour menu (BlockNote's own comment schema leaves the colours out).
const { textColor: _text, backgroundColor: _background, ...styleSpecs } = defaultStyleSpecs;

export const commentSchema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: defaultBlockSpecs.paragraph,
    bulletListItem: defaultBlockSpecs.bulletListItem,
    numberedListItem: defaultBlockSpecs.numberedListItem,
    image,
    file,
  },
  inlineContentSpecs: { text: defaultInlineContentSpecs.text, link: defaultInlineContentSpecs.link, mention: commentMention },
  styleSpecs,
});

export type CommentSchema = typeof commentSchema;
