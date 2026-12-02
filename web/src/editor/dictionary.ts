import * as locales from '@blocknote/core/locales';
import { locales as multiColumnLocales } from '@blocknote/xl-multi-column';
import type { Locale } from '../i18n';
import { en } from '../i18n/en';
import { tr } from '../i18n/tr';
import { TODO_LABEL_KEY } from './schema';

// The editor's texts in the interface language: BlockNote's own Turkish or English dictionary,
// the multi-column items (the package has no Turkish: ours from web/src/i18n) and our overrides
// (the placeholder "Komutlar için '/' yazın" / "Type '/' for commands"), and the comments' texts
// (Plan 6 Task 4: the composer, the thread's actions and states; BlockNote's own otherwise).

export function dictionary(locale: Locale) {
  const m = locale === 'tr' ? tr : en;
  const base = locale === 'tr' ? locales.tr : locales.en;
  const aliases = m.editor.columns.aliases.split(',');
  const group = base.slash_menu.paragraph.group;
  const multiColumn =
    locale === 'en'
      ? multiColumnLocales.en
      : {
          slash_menu: {
            two_columns: { title: m.editor.columns.two, subtext: m.editor.columns.twoHint, aliases, group },
            three_columns: { title: m.editor.columns.three, subtext: m.editor.columns.threeHint, aliases, group },
          },
        };
  const c = m.comments;
  return {
    ...base,
    multi_column: multiColumn,
    [TODO_LABEL_KEY]: m.editor.todo,
    placeholders: { ...base.placeholders, default: m.editor.placeholder, emptyDocument: m.editor.placeholder, new_comment: c.newComment, comment_reply: c.reply },
    formatting_toolbar: { ...base.formatting_toolbar, comment: { tooltip: c.comment } },
    comments: {
      ...base.comments,
      edited: c.edited,
      save_button_text: c.send,
      cancel_button_text: c.cancel,
      deleted_reference_text: c.contextDeleted,
      discard_pending_comment: c.discardConfirm,
      actions: {
        ...base.comments.actions,
        add_reaction: c.addReaction,
        resolve: c.resolve,
        reopen: c.reopen,
        edit_comment: c.edit,
        delete_comment: c.delete,
        more_actions: c.moreActions,
      },
      reactions: { ...base.comments.reactions, reacted_by: c.reactedBy },
      sidebar: { ...base.comments.sidebar, more_replies: c.moreReplies },
    },
  };
}
