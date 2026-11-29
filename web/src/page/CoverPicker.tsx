import { tr } from '../i18n/tr';
import { Popover, type Anchor } from '../ui/Popover';
import { COVER_CHOICES, coverStyle } from './covers';

const coverLabel = (c: string) => {
  const [kind, value] = c.split(':') as [string, string];
  return kind === 'color' ? tr.colors[value as keyof typeof tr.colors] : tr.cover.gradient(Number(value));
};

// "Kapağı değiştir": a gallery of colour and gradient covers.

export function CoverPicker({ anchor, onPick, onClose }: { anchor: Anchor; onPick: (cover: string | null) => void; onClose: () => void }) {
  const pick = (v: string | null) => {
    onClose();
    onPick(v);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={420} placement="bottom-end" label={tr.cover.title} className="cover-picker">
      <div className="picker-head">
        <span className="picker-title">{tr.cover.colors}</span>
        <span className="picker-tools">
          <button type="button" className="text-button" onClick={() => pick(null)}>
            {tr.page.removeCover}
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
