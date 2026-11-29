// A teamspace's icon: its emoji, or its first letter on a grey square (Notion style).

export function TeamspaceIcon({ name, icon, size = 20 }: { name: string; icon: string | null; size?: number }) {
  if (icon) return <span className="emoji" style={{ fontSize: size * 0.8 }}>{icon}</span>;
  const letter = [...name.trim()][0]?.toLocaleUpperCase('tr') ?? '?';
  return (
    <span className="ts-letter" style={{ width: size, height: size, fontSize: size * 0.6 }} aria-hidden>
      {letter}
    </span>
  );
}
