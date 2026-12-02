import { createReactInlineContentSpec } from '@blocknote/react';
import { useLocale, useT } from '../../i18n';
import { formatMentionDate, relativeDay } from './logic';
import { PageRefLink } from './page-ref';

export { formatMentionDate, relativeDay };

// Mentions in the text (parity 2.7, 2.8 "@"): a person, a page or a date, inserted by the "@"
// and "[[" menus (mention-menus.tsx). A person shows the stored name; a page its icon and title
// from the tree (a link, or "Erişilemeyen sayfa"); a date in the interface language, or "Dün",
// "Bugün", "Yarın" for those days (drawn again on each render, so the word follows the day).

/** A date mention: "Dün", "Bugün" or "Yarın" for those days (as Notion's relative words), else the date. */
export function DateMention({ date }: { date: string }) {
  const locale = useLocale();
  const m = useT().editor.mention;
  const rel = relativeDay(date);
  const text = rel === -1 ? m.yesterday : rel === 0 ? m.today : rel === 1 ? m.tomorrow : formatMentionDate(date, locale);
  return (
    <span className="ern-mention ern-mention-date" data-testid="mention" title={rel === null ? undefined : formatMentionDate(date, locale)}>
      <span className="ern-mention-at">@</span>
      {text}
    </span>
  );
}

export const mention = createReactInlineContentSpec(
  { type: 'mention', propSchema: { kind: { default: 'user' }, id: { default: '' }, date: { default: '' }, label: { default: '' } }, content: 'none' },
  {
    render: ({ inlineContent }) => {
      const { kind, id, date, label } = inlineContent.props;
      if (kind === 'page') return <PageRefLink pageId={id} label={label} className="ern-mention ern-mention-page" iconSize={14} testId="mention" />;
      if (kind === 'date') return <DateMention date={date} />;
      return (
        <span className="ern-mention ern-mention-user" data-testid="mention">
          <span className="ern-mention-at">@</span>
          {label}
        </span>
      );
    },
  },
);
