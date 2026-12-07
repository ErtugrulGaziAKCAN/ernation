import { formatDate } from '../i18n';

// A comment's time as the thread shows it: the day and the time of day ("7 Ara 14:05"; the year
// too when it is not this year). BlockNote's Thread writes a comment's time (and a resolve's) with
// `date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })`, the day alone, and has
// no option for it; the thread store hands it these dates, whose toLocaleDateString is ours.

/** The text of a comment time `ms`, in the app's language. */
export function commentTimeText(ms: number, now = Date.now()): string {
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return formatDate(ms, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}

/** A date BlockNote's Thread writes as `commentTimeText`. */
export class CommentTime extends Date {
  override toLocaleDateString(..._ignored: Parameters<Date['toLocaleDateString']>): string {
    return commentTimeText(this.getTime());
  }
}
