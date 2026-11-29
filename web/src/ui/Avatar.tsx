import type { ReactNode } from 'react';
import { avatarColor, initials } from './avatar-model';
import './avatar.css';

// A person's round avatar: initials on a palette colour picked from their id.

export function Avatar({ id, name, small }: { id: string; name: string; small?: boolean }) {
  const color = avatarColor(id);
  return (
    <span
      className={`avatar${small ? ' small' : ''}`}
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
