// Initials and a palette colour for a person's avatar (no photos yet).

const COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal'] as const;
export type AvatarColor = (typeof COLORS)[number];

/** Up to two initials, upper-cased the Turkish way; an email gives its first letter. */
export function initials(name: string): string {
  const base = name.includes('@') ? name.slice(0, 1) : name;
  const words = base.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return words
    .slice(0, 2)
    .map((w) => [...w][0]!.toLocaleUpperCase('tr'))
    .join('');
}

/** The same colour for the same id, every time. */
export function avatarColor(id: string): AvatarColor {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}
