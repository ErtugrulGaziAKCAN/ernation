import { messages, useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { COVER_CHOICES, coverStyle } from './covers';

const coverLabel = (c: string) => {
  const m = messages();
  const [kind, value] = c.split(':') as [string, string];
  return kind === 'color' ? m.colors[value as keyof typeof m.colors] : m.cover.gradient(Number(value));
};

// "Kapağı değiştir": a gallery of colour and gradient covers.

export function CoverPicker({ anchor, onPick, onClose }: { anchor: Anchor; onPick: (cover: string | null) => void; onClose: () => void }) {
  const m = useT();
  const pick = (v: string | null) => {
    onClose();
    onPick(v);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={420} placement="bottom-end" label={m.cover.title} className="cover-picker">
      <div className="picker-head">
        <span className="picker-title">{m.cover.colors}</span>
        <span className="picker-tools">
          <button type="button" className="text-button" onClick={() => pick(null)}>
            {m.page.removeCover}
          </button>
        </span>
      </div>
      <div className="cover-grid">
        {COVER_CHOICES.map((c) => (
          <button key={c} type="button" className="cover-cell" aria-label={coverLabel(c)} title={coverLabel(c)} style={{ background: coverStyle(c) }} onClick={() => pick(c)} />
        ))}
      </div>
    </Popover>
  );
}
