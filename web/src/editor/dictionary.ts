import * as locales from '@blocknote/core/locales';
import { locales as multiColumnLocales } from '@blocknote/xl-multi-column';
import type { Locale } from '../i18n';
import { en } from '../i18n/en';
import { tr } from '../i18n/tr';
import { PLACEHOLDER_KEYS } from './placeholders';
import { TODO_LABEL_KEY } from './schema';

// The editor's texts in the interface language: BlockNote's own Turkish or English dictionary,
// the multi-column items (the package has no Turkish: ours from web/src/i18n) and our overrides
// (the placeholder "Komutlar için '/' yazın" / "Type '/' for commands").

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
  return {
    ...base,
    multi_column: multiColumn,
    [TODO_LABEL_KEY]: m.editor.todo,
    [PLACEHOLDER_KEYS.toc]: m.editor.toc,
    [PLACEHOLDER_KEYS.breadcrumb]: m.editor.breadcrumb,
    [PLACEHOLDER_KEYS.untitled]: m.untitled,
    placeholders: { ...base.placeholders, default: m.editor.placeholder, emptyDocument: m.editor.placeholder },
  };
}
