import { EyeOff, Globe, Lock } from 'lucide-react';
import { useId } from 'react';
import type { TeamspaceAccess } from '../api';
import { tr } from '../i18n/tr';

// Open / closed / private as three radio cards with a line each.

const KINDS: TeamspaceAccess[] = ['open', 'closed', 'private'];
export const ACCESS_ICON: Record<TeamspaceAccess, typeof Globe> = { open: Globe, closed: Lock, private: EyeOff };

export function AccessChoice({ value, onChange, disabled }: { value: TeamspaceAccess; onChange: (a: TeamspaceAccess) => void; disabled?: boolean }) {
  const name = useId();
  return (
    <fieldset className="ts-access" disabled={disabled}>
      <legend className="field-label">{tr.teamspace.access}</legend>
      {KINDS.map((k) => {
        const Icon = ACCESS_ICON[k];
        return (
          <label key={k} className={`ts-access-option${value === k ? ' selected' : ''}`}>
            <input type="radio" name={name} value={k} checked={value === k} onChange={() => onChange(k)} />
            <Icon size={16} className="ts-access-icon" />
            <span className="ts-access-text">
              <span className="ts-access-label">{tr.teamspace.accessKinds[k]}</span>
              <span className="ts-access-hint">{tr.teamspace.accessHints[k]}</span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
