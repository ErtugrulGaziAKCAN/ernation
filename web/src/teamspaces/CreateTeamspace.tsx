import { useState, type FormEvent } from 'react';
import { api, type TeamspaceAccess } from '../api';
import { tr } from '../i18n/tr';
import { refreshTree } from '../shell/tree-store';
import { Modal } from '../ui/Modal';
import { AccessChoice } from './AccessChoice';
import './teamspaces.css';

// "Yeni teamspace": a name and an access type; the creator becomes its owner.

export function CreateTeamspace({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [access, setAccess] = useState<TeamspaceAccess>('open');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await api.createTeamspace(name.trim(), access);
      await refreshTree();
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal label={tr.teamspace.create} onClose={onClose} className="narrow">
      <form className="modal-body ts-form" onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span className="field-label">{tr.teamspace.name}</span>
          <input className="text-input" value={name} maxLength={100} placeholder={tr.teamspace.namePlaceholder} onChange={(e) => setName(e.target.value)} />
        </label>
        <AccessChoice value={access} onChange={setAccess} />
        {error && <p className="form-error">{error}</p>}
        <div className="ts-form-actions">
          <button type="submit" className="primary-button" disabled={!name.trim() || busy}>
            {tr.teamspace.createButton}
          </button>
        </div>
      </form>
    </Modal>
  );
}
