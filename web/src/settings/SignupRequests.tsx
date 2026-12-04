import { useState } from 'react';
import { api, type Role, type Signup } from '../api';
import { formatDate, useT } from '../i18n';
import { Avatar } from '../ui/Avatar';
import { Modal } from '../ui/Modal';
import type { Change } from './Members';

// Kişiler › Katılma istekleri: the people who signed up and wait for approval.
// Each row has the role to give (the owner may also pick membership admin) and
// Onayla / Reddet; rejecting deletes the account and asks first. A request that
// took over a person of the Notion import says so; rejecting it turns that
// entry back into the account-less person instead of deleting it.

const date = (ms: number) => formatDate(ms, { dateStyle: 'medium' });

export function SignupRequests({ rows, meRole, change }: { rows: Signup[]; meRole: Role; change: Change }) {
  const m = useT();
  const roles: Role[] = meRole === 'owner' ? ['member', 'guest', 'membership_admin'] : ['member', 'guest'];
  const [picked, setPicked] = useState<Record<string, Role>>({});
  const [rejecting, setRejecting] = useState<Signup | null>(null);
  if (!rows.length) return <p className="settings-empty">{m.settings.noRequests}</p>;
  return (
    <div className="settings-list" role="list" aria-label={m.settings.peopleTabs.requests}>
      {rows.map((s) => {
        const role = picked[s.id] ?? 'member';
        return (
          <div key={s.id} className="settings-list-row signup-row" role="listitem" data-testid="signup-row" data-email={s.email}>
            <Avatar id={s.id} name={s.name} />
            <span className="settings-list-text">
              <span className="settings-list-name">{s.name}</span>
              <span className="settings-list-detail">{[s.email, m.settings.requestedOn(date(s.created_at))].join(' · ')}</span>
            </span>
            <span className="ts-badge signup-via">{s.via === 'google' ? m.settings.verifiedByGoogle : m.settings.emailNotVerified}</span>
            {s.claimed && (
              <span className="ts-badge signup-via" data-testid="signup-claimed">
                {m.settings.claimsImported}
              </span>
            )}
            <select
              className="settings-select"
              aria-label={m.settings.roleOfRequest(s.name)}
              value={role}
              onChange={(e) => setPicked({ ...picked, [s.id]: e.target.value as Role })}
            >
              {roles.map((r) => (
                <option key={r} value={r}>
                  {m.settings.roles[r]}
                </option>
              ))}
            </select>
            <span className="signup-actions">
              <button
                type="button"
                className="primary-button small"
                aria-label={m.settings.approveOf(s.name)}
                onClick={() => void change(() => api.approveSignup(s.id, role), m.settings.approved(s.name, m.settings.roles[role]))}
              >
                {m.settings.approve}
              </button>
              <button type="button" className="secondary-button small danger" aria-label={m.settings.rejectOf(s.name)} onClick={() => setRejecting(s)}>
                {m.settings.reject}
              </button>
            </span>
          </div>
        );
      })}
      {rejecting && (
        <Modal label={m.settings.rejectTitle} onClose={() => setRejecting(null)} className="narrow">
          <div className="modal-body settings-form">
            <p className="settings-row-hint">
              {(rejecting.claimed ? m.settings.rejectClaimText : m.settings.rejectText)(rejecting.name, rejecting.email)}
            </p>
            <div className="settings-form-actions">
              <button type="button" className="secondary-button small" onClick={() => setRejecting(null)}>
                {m.settings.cancel}
              </button>
              <button
                type="button"
                className="primary-button small danger-fill"
                onClick={() => {
                  const s = rejecting;
                  setRejecting(null);
                  void change(() => api.rejectSignup(s.id), m.settings.rejected(s.name));
                }}
              >
                {m.settings.reject}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
