import type { FrimousseEmoji, FrimousseEmojiData } from '@blocknote/core/emoji-data';
import { Shuffle, Trash2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { uploadFile } from '../editor/uploads';
import { useLocale, useT, type Locale, type Messages } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { TabStrip } from '../ui/TabStrip';
import { fileValue, ICON_COLORS, iconValue, linkValue, type IconColor } from './icons';

// The icon picker (parity 2.5 "Simge"): for a page, the tabs Emoji (search "Filtrele…",
// "Rastgele", "Kaldır"), Simgeler (the Lucide set in the 10 colours), Yükle (an image of the
// page, 280 × 280 recommended) and Bağlantı (an https image); for a callout or a profile only
// the emoji. The emoji data (names in both languages, from BlockNote's bundled emojibase copy)
// and the Lucide icons load from this app's own origin when the picker opens: nothing is asked
// of another host.

const LucideGlyph = lazy(() => import('./LucideGlyph'));

/** A fixed set for "Simge ekle" (a random page icon without opening the picker). */
const EMOJIS = [
  ...'😀😃😄😁😆😅😂🙂😉😊😇🥰😍🤩😘😋😜🤪🤓😎🥳😏😌😴🤔🤗🤫🙄😬😮😲🥺😢😭😤😡🤯😱👋👍👎👏🙌🙏💪✌️👀🧠',
  ...'❤️🧡💛💚💙💜🖤🤍💯✅❌⚠️⭐🌟✨⚡🔥💧🌈☀️🌙☁️❄️🌱🌿🍀🌳🌵🌸🌻🍎🍊🍋🍉🍇🍓🥑🍕🍔☕🍵🍰🎂',
  ...'🐶🐱🦊🐻🐼🐨🐯🦁🐮🐸🐵🐔🐧🐦🦉🐝🦋🐢🐙🐳🐬🐟🦄🐉',
  ...'⚽🏀🏈⚾🎾🏐🎱🏓🥅🏆🥇🎯🎮🎲🧩🎨🎬🎤🎧🎸🎹🥁🎺',
  ...'🚀✈️🚗🚲🚢🏠🏢🏫🏥🏦🏛️⛪🗺️🧭⛰️🏝️',
  ...'💡📌📍📎🔗📝✏️🖊️📒📓📔📕📗📘📙📚📖📄📃📑📊📈📉🗂️📁📂🗃️🗄️🗒️🗓️📅📆⏰⏳⌛🔔📣💬💭🗨️',
  ...'💻🖥️⌨️🖱️📱☎️📷🎥🔍🔎🔒🔓🔑🗝️🔨🛠️⚙️🧪🧬🔬🔭💊🩺💰💳💎🎁🎉🎈🏷️🧾✉️📦🛒',
];

/** Split a string of emoji into grapheme clusters (flags and variation selectors kept whole). */
function graphemes(list: string[]): string[] {
  const seg = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('tr', { granularity: 'grapheme' }) : null;
  const joined = list.join('');
  const out = seg ? [...seg.segment(joined)].map((s) => s.segment) : list;
  return [...new Set(out.filter((g) => g.trim() && g !== '\ufe0f'))];
}
const GRID = graphemes(EMOJIS);

export const randomEmoji = () => GRID[Math.floor(Math.random() * GRID.length)]!;

/** Emoji newer than this are left out: the system fonts of the desktop and browsers may not draw them yet. */
const MAX_EMOJI_VERSION = 15;
const emojiData = new Map<Locale, Promise<FrimousseEmojiData | null>>();
function loadEmoji(locale: Locale): Promise<FrimousseEmojiData | null> {
  let p = emojiData.get(locale);
  if (!p) {
    p = import('@blocknote/core/emoji-data')
      .then((m) => m.loadFrimousseData(locale))
      .then((d) => ({ ...d, emojis: d.emojis.filter((e) => e.version <= MAX_EMOJI_VERSION) }))
      .catch(() => null);
    emojiData.set(locale, p);
  }
  return p;
}
const emojiSearch = () => import('@blocknote/core/emoji-data').then((m) => m.searchEmojis);

const LUCIDE_PAGE = 96;

/**
 * Where vertical arrow moves aim, per grid: the column the first move started from (kept across
 * short rows), and the option the last move landed on. It counts only while that option still
 * has the focus: a click, Tab or typing in between starts from where the focus is.
 */
const goalX = new WeakMap<Element, { x: number; at: Element }>();

/**
 * Arrow keys move the focus through a grid of options: ←/→ to the previous or next one, ↑/↓ to
 * the nearest option in the row above or below, by position on screen, so a category's short
 * last row does not shift the column (the column of the first vertical move is kept); Home and
 * End jump to the ends.
 */
function gridKeys(e: KeyboardEvent<HTMLElement>) {
  const grid = e.currentTarget;
  const options = [...grid.querySelectorAll<HTMLElement>('[role="option"]')];
  const i = options.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  let next = -1;
  let aim = 0;
  if (e.key === 'ArrowRight') next = Math.min(i + 1, options.length - 1);
  else if (e.key === 'ArrowLeft') next = Math.max(i - 1, 0);
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = options.length - 1;
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const down = e.key === 'ArrowDown';
    const here = options[i]!.getBoundingClientRect();
    const goal = goalX.get(grid);
    const x = goal && goal.at === document.activeElement ? goal.x : here.left + here.width / 2;
    aim = x;
    const rows = options.map((o) => o.getBoundingClientRect());
    const beyond = rows.map((r, k) => ({ r, k })).filter(({ r }) => (down ? r.top > here.top + here.height / 2 : r.top < here.top - here.height / 2));
    if (!beyond.length) return;
    const rowTop = down ? Math.min(...beyond.map((b) => b.r.top)) : Math.max(...beyond.map((b) => b.r.top));
    const row = beyond.filter((b) => Math.abs(b.r.top - rowTop) < 2);
    next = row.reduce((best, b) => (Math.abs(b.r.left + b.r.width / 2 - x) < Math.abs(best.r.left + best.r.width / 2 - x) ? b : best)).k;
  }
  if (next < 0) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') goalX.set(grid, { x: aim, at: options[next]! });
  else goalX.delete(grid);
  e.preventDefault();
  options[next]!.focus();
  options[next]!.scrollIntoView({ block: 'nearest' });
}

type Tab = 'emoji' | 'icons' | 'upload' | 'link';

export function IconPicker(props: {
  anchor: Anchor;
  onPick: (value: string | null) => void;
  onClose: () => void;
  hasIcon: boolean;
  /** The page the icon is for: all four tabs (uploads go to this page); without it, emoji only. */
  pageId?: string;
}) {
  const m = useT();
  const { anchor, onPick, onClose, hasIcon, pageId } = props;
  const [tab, setTab] = useState<Tab>('emoji');
  const pick = (v: string | null) => {
    onClose();
    onPick(v);
  };
  const emoji = <EmojiPanel m={m} hasIcon={hasIcon} onPick={pick} />;
  return (
    <Popover anchor={anchor} onClose={onClose} width={408} label={m.emoji.title} className="emoji-picker">
      {pageId ? (
        <TabStrip
          label={m.emoji.title}
          value={tab}
          onChange={setTab}
          tabs={(['emoji', 'icons', 'upload', 'link'] as const).map((key) => ({ key, label: m.emoji.tabs[key] }))}
        >
          {tab === 'emoji' && emoji}
          {tab === 'icons' && <IconsPanel m={m} onPick={pick} />}
          {tab === 'upload' && <UploadPanel hint={m.emoji.uploadHint} pageId={pageId} onPick={pick} />}
          {tab === 'link' && <LinkPanel hint={m.emoji.linkHint} onPick={pick} />}
        </TabStrip>
      ) : (
        emoji
      )}
    </Popover>
  );
}

/** The emoji tab: search, the grid by category, "Rastgele" (and "Kaldır" when `hasIcon`). Also the text reactions' picker (Plan 6 Task 4, F41). */
export function EmojiPanel({ m, hasIcon, onPick }: { m: Messages; hasIcon: boolean; onPick: (v: string | null) => void }) {
  const locale = useLocale();
  const [data, setData] = useState<FrimousseEmojiData | null>(null);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<FrimousseEmoji[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadEmoji(locale).then((d) => live && setData(d));
    return () => {
      live = false;
    };
  }, [locale]);
  useEffect(() => {
    let live = true;
    if (!data || !query.trim()) setFound(null);
    else void emojiSearch().then((search) => live && setFound(search(data.emojis, query, data.locale)));
    return () => {
      live = false;
    };
  }, [data, query]);

  const groups = useMemo(() => {
    if (!data) return [{ key: 'all', label: m.emoji.title, emojis: GRID.map((e) => ({ emoji: e, label: e })) }];
    if (found) return [{ key: 'found', label: m.emoji.title, emojis: found }];
    return data.categories.map((c) => ({ key: String(c.index), label: c.label, emojis: data.emojis.filter((e) => e.category === c.index) })).filter((g) => g.emojis.length);
  }, [data, found, m]);
  // The option Tab comes back to: the one last focused (else the first).
  const [stop, setStop] = useState<string | null>(null);
  const random = () => {
    const list = data?.emojis;
    onPick(list?.length ? list[Math.floor(Math.random() * list.length)]!.emoji : randomEmoji());
  };
  let first = true;
  const stopShown = !!stop && groups.some((g) => g.emojis.some((e) => e.emoji === stop));
  return (
    <>
      <div className="picker-head">
        <input
          type="search"
          className="text-input picker-search"
          aria-label={m.emoji.filter}
          placeholder={m.emoji.filter}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="picker-tools">
          <button type="button" className="text-button" onClick={random}>
            <Shuffle size={14} aria-hidden /> {m.emoji.random}
          </button>
          {hasIcon && (
            <button type="button" className="text-button" onClick={() => onPick(null)}>
              <Trash2 size={14} aria-hidden /> {m.emoji.remove}
            </button>
          )}
        </span>
      </div>
      <div className="emoji-scroll" role="listbox" aria-label={m.emoji.title} onKeyDown={gridKeys}>
        {groups.every((g) => !g.emojis.length) && <div className="picker-empty">{m.emoji.noResults}</div>}
        {groups.map((g) => (
          <div key={g.key} role="group" aria-label={g.label}>
            {groups.length > 1 && (
              <div className="picker-group-title" aria-hidden>
                {g.label}
              </div>
            )}
            <div className="emoji-grid">
              {g.emojis.map((e) => {
                const tabIndex = (stopShown ? e.emoji === stop : first) ? 0 : -1;
                first = false;
                return (
                  <button
                    key={e.emoji}
                    type="button"
                    role="option"
                    aria-selected={false}
                    tabIndex={tabIndex}
                    className="emoji-cell"
                    aria-label={e.label}
                    title={e.label}
                    onFocus={() => setStop(e.emoji)}
                    onClick={() => onPick(e.emoji)}
                  >
                    {e.emoji}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function IconsPanel({ m, onPick }: { m: Messages; onPick: (v: string) => void }) {
  const [names, setNames] = useState<readonly string[] | null>(null);
  const [color, setColor] = useState<IconColor>('default');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(LUCIDE_PAGE);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    void import('./LucideGlyph').then((mod) => live && setNames(mod.LUCIDE_NAMES));
    return () => {
      live = false;
    };
  }, []);
  const q = query.trim().toLowerCase().replace(/\s+/g, '-');
  const matches = useMemo(() => (names ?? []).filter((n) => !q || n.includes(q)), [names, q]);
  useEffect(() => setLimit(LUCIDE_PAGE), [q]);
  // More icons as the list scrolls to its end (each icon is its own small file).
  useEffect(() => {
    const el = end.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((l) => l + LUCIDE_PAGE);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [names]);
  const colorName = (c: IconColor) => (c === 'default' ? m.emoji.default : m.colors[c]);
  const [stop, setStop] = useState<string | null>(null);
  const stopShown = !!stop && matches.slice(0, limit).includes(stop);
  return (
    <>
      <div className="picker-head">
        <input type="search" className="text-input picker-search" aria-label={m.emoji.filter} placeholder={m.emoji.filter} value={query} autoFocus onChange={(e) => setQuery(e.target.value)} />
      </div>
      <div
        className="icon-colors"
        role="radiogroup"
        aria-label={m.emoji.color}
        onKeyDown={(e) => {
          // Radio buttons: an arrow moves to the next colour and selects it.
          const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const group = e.currentTarget;
          const next = ICON_COLORS[(ICON_COLORS.indexOf(color) + step + ICON_COLORS.length) % ICON_COLORS.length]!;
          setColor(next);
          requestAnimationFrame(() => group.querySelector<HTMLElement>(`[data-color="${next}"]`)?.focus());
        }}
      >
        {ICON_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={c === color}
            tabIndex={c === color ? 0 : -1}
            aria-label={colorName(c)}
            title={colorName(c)}
            className={`icon-color${c === color ? ' active' : ''}`}
            data-color={c}
            onClick={() => setColor(c)}
          />
        ))}
      </div>
      <div className="icon-scroll" role="listbox" aria-label={m.emoji.tabs.icons} onKeyDown={gridKeys}>
        {names && !matches.length && <div className="picker-empty">{m.emoji.noResults}</div>}
        <div className="emoji-grid">
          {matches.slice(0, limit).map((name, i) => (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={false}
              tabIndex={(stopShown ? name === stop : i === 0) ? 0 : -1}
              onFocus={() => setStop(name)}
              className="emoji-cell icon-cell"
              aria-label={name}
              title={name}
              onClick={() => onPick(iconValue({ kind: 'icon', name, color }))}
            >
              <Suspense fallback={null}>
                <LucideGlyph name={name} color={color} size={20} />
              </Suspense>
            </button>
          ))}
        </div>
        <div ref={end} className="icon-scroll-end" />
      </div>
    </>
  );
}

/** "Yükle": an image uploaded to the page; its `file:` value. */
export function UploadPanel({ hint, pageId, onPick }: { hint: string; pageId: string; onPick: (v: string) => void }) {
  const m = useT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const v = fileValue(await uploadFile(pageId, file));
      if (v) onPick(v);
      else setError(m.unexpected);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="picker-form">
      <button type="button" className="primary-button small" autoFocus disabled={busy} onClick={() => input.current?.click()}>
        {busy ? m.editor.media.uploading : m.emoji.uploadImage}
      </button>
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => void upload(e.target.files?.[0])} />
      <p className="picker-hint">{hint}</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** "Bağlantı": an https image address; its `url:` value. */
export function LinkPanel({ hint, onPick }: { hint: string; onPick: (v: string) => void }) {
  const m = useT();
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  return (
    <form
      className="picker-form"
      onSubmit={(e) => {
        e.preventDefault();
        const v = linkValue(url);
        if (v) onPick(v);
        else setError(true);
      }}
    >
      <input
        className="text-input"
        aria-label={m.emoji.tabs.link}
        placeholder={m.emoji.linkPlaceholder}
        value={url}
        autoFocus
        aria-invalid={error}
        onChange={(e) => {
          setUrl(e.target.value);
          setError(false);
        }}
      />
      <button type="submit" className="primary-button small">
        {m.emoji.save}
      </button>
      <p className="picker-hint">{hint}</p>
      {error && (
        <p className="form-error" role="alert">
          {m.emoji.invalidLink}
        </p>
      )}
    </form>
  );
}
