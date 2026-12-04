import { Archive, ArchiveRestore, Check, CircleDot, DatabaseBackup } from 'lucide-react';
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api, type InboxItem as Item, type PageInboxItem, type SystemInboxItem } from '../api';
import { useLocale, useT, type Locale } from '../i18n';
import { Avatar } from '../ui/Avatar';
import { toast } from '../ui/toast';
import { inbox, openItem, systemLine } from './inbox-store';

// One Inbox item (Plan 6 Task 7): who did what ("{actor} sizden bahsetti"), when, the snippet, an
// unread dot, and on hover "Okundu say / Okunmadı say" and "Arşivle / Arşivden çıkar". Comment
// kinds show the comment's text with a reply box ("Yanıtla…", Enter sends) and "Çöz" ("Çözüldü"
// once resolved) for readers who may comment there. A click on the line or the snippet opens the
// place (itemPath) and marks the item read. An owner's backup alert (Plan 9 Task 3, a `system` item)
// has no actor and no page: its sentence comes from its code, and a click opens Ayarlar › Yedekler.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "3 dakika önce", "dün", or a date past a week. */
export function timeAgo(at: number, now: number, locale: Locale): string {
  const d = now - at;
  const rel = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (d < MINUTE) return rel.format(0, 'second');
  if (d < HOUR) return rel.format(-Math.floor(d / MINUTE), 'minute');
  if (d < DAY) return rel.format(-Math.floor(d / HOUR), 'hour');
  if (d < 7 * DAY) return rel.format(-Math.floor(d / DAY), 'day');
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', ...(new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) }).format(at);
}

const isComment = (i: Item) => i.thread_id !== null;

export function InboxItemRow({ item, now }: { item: Item; now: number }) {
  return item.kind === 'system' ? <SystemItemRow item={item} now={now} /> : <PageItemRow item={item} now={now} />;
}

/** Opens the item on Enter or Space, as a click does. */
const onOpenKey = (open: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    open();
  }
};

/** A backup alert: the sentence (a link to Ayarlar › Yedekler), when, the unread dot and the read and archive actions. */
function SystemItemRow({ item, now }: { item: SystemInboxItem; now: number }) {
  const m = useT();
  const locale = useLocale();
  const open = () => openItem(item);
  return (
    <div className={`inbox-item${item.read ? '' : ' unread'}`} data-testid="inbox-item" data-kind={item.kind} data-read={item.read}>
      <span className="inbox-avatar inbox-system-icon" aria-hidden>
        <DatabaseBackup size={20} />
      </span>
      <div className="inbox-main">
        <div className="inbox-line">
          <span className="inbox-sentence" role="link" tabIndex={0} onClick={open} onKeyDown={onOpenKey(open)} data-testid="inbox-open">
            {systemLine(item, m)}
          </span>
          <time className="inbox-time" dateTime={new Date(item.created_at).toISOString()}>{timeAgo(item.created_at, now, locale)}</time>
        </div>
      </div>
      {!item.read && <span className="inbox-dot" aria-hidden data-testid="inbox-dot" />}
      <ItemActions item={item} />
    </div>
  );
}

function ItemActions({ item }: { item: Item }) {
  const m = useT();
  return (
    <div className="inbox-actions">
      <Action label={item.read ? m.inbox.markUnread : m.inbox.markRead} onClick={() => void inbox.setRead([item.id], !item.read)}>
        {item.read ? <CircleDot size={16} /> : <Check size={16} />}
      </Action>
      <Action label={item.archived ? m.inbox.unarchive : m.inbox.archiveItem} onClick={() => void inbox.setArchived([item.id], !item.archived)}>
        {item.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
      </Action>
    </div>
  );
}

function PageItemRow({ item, now }: { item: PageInboxItem; now: number }) {
  const m = useT();
  const locale = useLocale();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [resolved, setResolved] = useState(item.resolved);
  // A refreshed item (someone reopened or resolved the thread) wins over what this row last showed.
  useEffect(() => setResolved(item.resolved), [item.resolved]);
  // An agent's comment names its connection after the person (Plan 7 Task 6).
  const actor = (item.actor.name || m.inbox.someone) + (item.actor.via ? ` · ${item.actor.via}` : '');
  const lines = m.inbox.lines;
  // The sentence with the actor's name set apart (the strings hold the name inline).
  const MARK = '\u0001';
  const sentence =
    item.kind === 'assigned' ? lines.assigned(MARK, item.property_name ?? '') : item.kind === 'share' ? lines.share(MARK) : lines[item.kind](MARK);
  const [before, after] = sentence.split(MARK) as [string, string?];
  const open = () => openItem(item);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || !item.thread_id) return;
    setSending(true);
    try {
      await api.threads.add(item.page.id, item.thread_id, {
        id: crypto.randomUUID(),
        comment: { body: [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }] },
      });
      setDraft('');
      if (!item.read) void inbox.setRead([item.id], true);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSending(false);
    }
  };
  const resolve = async () => {
    if (!item.thread_id || resolved) return;
    setResolved(true);
    try {
      await api.threads.resolve(item.page.id, item.thread_id);
    } catch (e) {
      setResolved(false);
      toast((e as Error).message);
    }
  };

  return (
    <div className={`inbox-item${item.read ? '' : ' unread'}`} data-testid="inbox-item" data-kind={item.kind} data-read={item.read}>
      <span className="inbox-avatar">
        <Avatar id={item.actor.id} name={actor} emoji={item.actor.avatar} small />
      </span>
      <div className="inbox-main">
        <div className="inbox-line">
          <span className="inbox-sentence" role="link" tabIndex={0} onClick={open} onKeyDown={onOpenKey(open)} data-testid="inbox-open">
            {before}
            <strong>{actor}</strong>
            {after}
          </span>
          <time className="inbox-time" dateTime={new Date(item.created_at).toISOString()}>{timeAgo(item.created_at, now, locale)}</time>
        </div>
        {item.snippet && (
          <div className={`inbox-snippet${isComment(item) ? ' comment' : ''}`} onClick={open} data-testid="inbox-snippet">
            {item.snippet}
          </div>
        )}
        {isComment(item) && item.can_reply && !item.archived && (
          <div className="inbox-reply">
            <input
              className="inbox-reply-input"
              placeholder={m.inbox.reply}
              aria-label={m.inbox.reply}
              value={draft}
              disabled={sending}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            {draft.trim() && (
              <button type="button" className="secondary-button small" disabled={sending} onClick={() => void send()}>
                {m.inbox.send}
              </button>
            )}
            <button type="button" className="secondary-button small" disabled={resolved} onClick={() => void resolve()} data-testid="inbox-resolve">
              {resolved ? m.inbox.resolved : m.inbox.resolve}
            </button>
          </div>
        )}
      </div>
      {!item.read && <span className="inbox-dot" aria-hidden data-testid="inbox-dot" />}
      <ItemActions item={item} />
    </div>
  );
}

function Action({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="icon-button" aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  );
}
