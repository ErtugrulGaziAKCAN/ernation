import { Shuffle, Trash2 } from 'lucide-react';
import { useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';

// A simple emoji grid for page icons: pick one, a random one, or remove it.
// (The full picker with search and the Lucide icon set comes with Plan 4.)

export const EMOJIS = [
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
  return [...new Set(out.filter((g) => g.trim() && g !== '️'))];
}
const GRID = graphemes(EMOJIS);

export const randomEmoji = () => GRID[Math.floor(Math.random() * GRID.length)]!;

export function EmojiPicker({ anchor, onPick, onClose, hasIcon }: { anchor: Anchor; onPick: (emoji: string | null) => void; onClose: () => void; hasIcon: boolean }) {
  const m = useT();
  const pick = (v: string | null) => {
    onClose();
    onPick(v);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={408} label={m.emoji.title} className="emoji-picker">
      <div className="picker-head">
        <span className="picker-title">{m.emoji.title}</span>
        <span className="picker-tools">
          <button type="button" className="text-button" onClick={() => pick(randomEmoji())}>
            <Shuffle size={14} /> {m.emoji.random}
          </button>
          {hasIcon && (
            <button type="button" className="text-button" onClick={() => pick(null)}>
              <Trash2 size={14} /> {m.emoji.remove}
            </button>
          )}
        </span>
      </div>
      <div className="emoji-grid" role="listbox" aria-label={m.emoji.title}>
        {GRID.map((e) => (
          <button key={e} type="button" role="option" aria-selected={false} className="emoji-cell" aria-label={e} onClick={() => pick(e)}>
            {e}
          </button>
        ))}
      </div>
    </Popover>
  );
}
