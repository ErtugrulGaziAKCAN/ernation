import { createReactInlineContentSpec } from '@blocknote/react';
import { useLocale } from '../../i18n';
import { PageRefLink } from './page-ref';

// Mentions in the text (parity 2.7, 2.8 "@"): a person, a page or a date. Drawing only: the
// "@" and "[[" menus that insert them come with Task 7. A person shows the stored name; a page
// its icon and title from the tree (a link, or "Erişilemeyen sayfa"); a date in the interface
// language.

/** A `YYYY-MM-DD` date in the interface language ("30 Kasım 2026" / "November 30, 2026"); anything else as stored. */
export function formatMentionDate(date: string, locale: 'tr' | 'en'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return date;
  return new Intl.DateTimeFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
}

function DateMention({ date }: { date: string }) {
  const locale = useLocale();
  return (
    <span className="ern-mention ern-mention-date" data-testid="mention">
      <span className="ern-mention-at">@</span>
      {formatMentionDate(date, locale)}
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
