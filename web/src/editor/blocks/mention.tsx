import { createReactInlineContentSpec } from '@blocknote/react';
import { useLocale, useT } from '../../i18n';
import { PageRefLink } from './page-ref';

// Mentions in the text (parity 2.7, 2.8 "@"): a person, a page or a date, inserted by the "@"
// and "[[" menus (mention-menus.tsx). A person shows the stored name; a page its icon and title
// from the tree (a link, or "Erişilemeyen sayfa"); a date in the interface language, or "Dün",
// "Bugün", "Yarın" for those days (drawn again on each render, so the word follows the day).

/** A `YYYY-MM-DD` date in the interface language ("30 Kasım 2026" / "November 30, 2026"); anything else as stored. */
export function formatMentionDate(date: string, locale: 'tr' | 'en'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return date;
  return new Intl.DateTimeFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
}

/** -1, 0 or 1 when `date` (`YYYY-MM-DD`) is yesterday, today or tomorrow in local time, else null. */
export function relativeDay(date: string, now = new Date()): -1 | 0 | 1 | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((day - today) / 86_400_000);
  return diff === -1 || diff === 0 || diff === 1 ? diff : null;
}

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
