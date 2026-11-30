import { FileText } from 'lucide-react';
import { DynamicIcon, iconNames, type IconName } from 'lucide-react/dynamic';

// A Lucide icon by name, in a block colour (Plan 3 Task 9 page icons). Its own chunk: the name
// list and each icon load from this app's origin only when a Lucide page icon is drawn or the
// icon picker's "Simgeler" tab opens. A name this build does not know (saved by a newer build,
// or removed from Lucide) draws the page glyph.

const KNOWN = new Set<string>(iconNames);

export const LUCIDE_NAMES: readonly string[] = iconNames;

export default function LucideGlyph({ name, color, size }: { name: string; color: string; size: number }) {
  if (!KNOWN.has(name)) return <FileText size={size} aria-hidden />;
  return (
    <DynamicIcon
      name={name as IconName}
      size={size}
      className="ern-lucide"
      data-color={color}
      aria-hidden
      focusable="false"
      style={color === 'default' ? undefined : { color: `var(--${color}-text)` }}
    />
  );
}
