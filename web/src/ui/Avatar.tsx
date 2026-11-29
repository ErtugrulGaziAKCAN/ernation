import type { ReactNode } from 'react';
import { avatarColor, initials } from './avatar-model';
import './avatar.css';

// A person's round avatar: their emoji when they chose one, else initials on
// a palette colour picked from their id (no photos until the Files DO, Plan 4).

export function Avatar({ id, name, small, large, emoji }: { id: string; name: string; small?: boolean; large?: boolean; emoji?: string | null }) {
  const color = avatarColor(id);
  if (emoji)
    return (
      <span className={`avatar emoji${small ? ' small' : ''}${large ? ' large' : ''}`} aria-hidden>
        {emoji}
      </span>
    );
  return (
    <span
      className={`avatar${small ? ' small' : ''}${large ? ' large' : ''}`}
      style={{ background: `var(--${color}-bg3)`, color: `var(--${color}-text)` }}
      aria-hidden
    >
      {initials(name)}
    </span>
  );
}

/** A square badge for a group (teamspace members, everyone) holding an icon. */
export function GroupBadge({ children, small }: { children: ReactNode; small?: boolean }) {
  return (
    <span className={`avatar group${small ? ' small' : ''}`} aria-hidden>
      {children}
    </span>
  );
}
