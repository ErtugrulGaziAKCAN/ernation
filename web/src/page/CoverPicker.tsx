import { useState } from 'react';
import { messages, useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { TabStrip } from '../ui/TabStrip';
import { COVER_CHOICES, coverStyle } from './covers';
import { LinkPanel, UploadPanel } from './IconPicker';

const coverLabel = (c: string) => {
  const m = messages();
  const [kind, value] = c.split(':') as [string, string];
  return kind === 'color' ? m.colors[value as keyof typeof m.colors] : m.cover.gradient(Number(value));
};

// "Kapağı değiştir" (parity 2.5): Galeri (the colour and gradient covers), Yükle (an image of the
// page; at least 1500 px wide works best) and Bağlantı (an https image).

type Tab = 'gallery' | 'upload' | 'link';

export function CoverPicker({ anchor, pageId, onPick, onClose }: { anchor: Anchor; pageId: string; onPick: (cover: string | null) => void; onClose: () => void }) {
  const m = useT();
  const [tab, setTab] = useState<Tab>('gallery');
  const pick = (v: string | null) => {
    onClose();
    onPick(v);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={420} placement="bottom-end" label={m.cover.title} className="cover-picker">
      <TabStrip label={m.cover.title} value={tab} onChange={setTab} tabs={(['gallery', 'upload', 'link'] as const).map((key) => ({ key, label: m.cover.tabs[key] }))}>
        {tab === 'gallery' && (
          <>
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
          </>
        )}
        {tab === 'upload' && <UploadPanel hint={m.cover.uploadHint} pageId={pageId} onPick={pick} />}
        {tab === 'link' && <LinkPanel hint={m.emoji.linkHint} onPick={pick} />}
      </TabStrip>
    </Popover>
  );
}
