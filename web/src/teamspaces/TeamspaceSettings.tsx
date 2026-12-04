import { Archive, ArchiveRestore, Check, ChevronDown, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, ApiError, type Level, type Person, type TeamspaceAccess, type TeamspaceDetail, type TeamspacePatch } from '../api';
import { useT } from '../i18n';
import { LevelPicker } from '../share/LevelPicker';
import { levelChoices } from '../share/share-model';
import { refreshTree } from '../shell/tree-store';
import { Avatar } from '../ui/Avatar';
import { Modal } from '../ui/Modal';
import { Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import { AccessChoice } from './AccessChoice';
import { memberCandidates } from './teamspace-model';
import '../share/share.css';
import './teamspaces.css';

// Teamspace settings as Notion's window with tabs: Genel (icon, name,
// description, access type, archive), Üyeler (add, remove, make owner),
// İzinler (default levels of owners, members and everyone). Teamspace owners
// and the workspace owner change them; others see them read-only.

type Tab = 'general' | 'members' | 'permissions';
const TABS: Tab[] = ['general', 'members', 'permissions'];

export function TeamspaceSettings({ id, meId, onClose }: { id: string; meId: string; onClose: () => void }) {
  const m = useT();
  const [detail, setDetail] = useState<TeamspaceDetail | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('general');
  const tabsId = useId();

  const loaded = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;

  const load = useCallback(async () => {
    try {
      const [d, u] = await Promise.all([api.teamspace(id), api.users()]);
      setDetail(d);
      setPeople(u);
      loaded.current = true;
    } catch (e) {
      // Gone from view since it opened (left a private teamspace, removed from it): close instead of showing stale members.
      if (loaded.current && e instanceof ApiError && e.status === 404) close.current();
      else setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  /** Run a change; show the server's Turkish error; reload this window and the sidebar. */
  const change = async (run: () => Promise<unknown>, done?: string) => {
    let ok = true;
    try {
      await run();
      if (done) toast(done);
    } catch (e) {
      ok = false;
      toast((e as Error).message || m.unexpected);
    }
    await Promise.all([load(), refreshTree({ masking: true })]);
    return ok;
  };

  const ts = detail?.teamspace;
  const label = ts ? m.teamspace.settingsTitle(ts.name) : m.sidebar.teamspaceSettings;
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.indexOf(tab);
    const next = e.key === 'ArrowRight' ? TABS[(i + 1) % TABS.length] : e.key === 'ArrowLeft' ? TABS[(i + TABS.length - 1) % TABS.length] : null;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };

  return (
    <Modal label={label} onClose={onClose} searchOver>
      <div className="ts-tabs" role="tablist" aria-label={label} onKeyDown={onTabKey}>
        {TABS.map((t) => (
          <button
            key={t}
            id={`${tabsId}-${t}`}
            type="button"
            role="tab"
            aria-selected={tab === t}
            aria-controls={`${tabsId}-${t}-panel`}
            tabIndex={tab === t ? 0 : -1}
            className={`ts-tab${tab === t ? ' active' : ''}`}
            onClick={() => setTab(t)}
          >
            {m.teamspace.tabs[t]}
          </button>
        ))}
      </div>
      <div className="modal-body" role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
        {error && !detail && <p className="form-error">{error}</p>}
        {detail && !detail.teamspace.can_manage && <p className="ts-hint">{m.teamspace.readOnly}</p>}
        {detail && tab === 'general' && <GeneralTab key={detail.teamspace.name} detail={detail} change={change} />}
        {detail && tab === 'members' && <MembersTab detail={detail} people={people} meId={meId} change={change} onLeft={onClose} />}
        {detail && tab === 'permissions' && <PermissionsTab detail={detail} change={change} />}
      </div>
    </Modal>
  );
}

type Change = (run: () => Promise<unknown>, done?: string) => Promise<boolean>;

function GeneralTab({ detail, change }: { detail: TeamspaceDetail; change: Change }) {
  const m = useT();
  const ts = detail.teamspace;
  const [icon, setIcon] = useState(ts.icon ?? '');
  const [name, setName] = useState(ts.name);
  const [description, setDescription] = useState(ts.description ?? '');
  const [access, setAccess] = useState<TeamspaceAccess>(ts.access);
  const readOnly = !ts.can_manage;
  const archived = ts.archived_at !== null;

  const save = (e: FormEvent) => {
    e.preventDefault();
    const fields: TeamspacePatch = {};
    if (name.trim() !== ts.name) fields.name = name.trim();
    if ((icon.trim() || null) !== ts.icon) fields.icon = icon.trim() || null;
    if ((description.trim() || null) !== (ts.description ?? null)) fields.description = description.trim() || null;
    if (access !== ts.access) fields.access = access;
    if (Object.keys(fields).length) void change(() => api.patchTeamspace(ts.id, fields), m.teamspace.saved);
  };

  return (
    <form className="ts-form" onSubmit={save}>
      <div className="ts-name-row">
        <label className="field ts-icon-field">
          <span className="field-label">{m.teamspace.icon}</span>
          <input className="text-input" value={icon} maxLength={8} disabled={readOnly || archived} onChange={(e) => setIcon(e.target.value)} />
        </label>
        <label className="field ts-name-field">
          <span className="field-label">{m.teamspace.name}</span>
          <input className="text-input" value={name} maxLength={100} disabled={readOnly || archived} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <label className="field">
        <span className="field-label">{m.teamspace.description}</span>
        <textarea
          className="text-input ts-textarea"
          value={description}
          maxLength={2000}
          placeholder={m.teamspace.descriptionPlaceholder}
          disabled={readOnly || archived}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <AccessChoice value={access} onChange={setAccess} disabled={readOnly || archived} />
      {!readOnly && !archived && (
        <div className="ts-form-actions">
          <button type="submit" className="primary-button small" disabled={!name.trim()}>
            {m.teamspace.save}
          </button>
        </div>
      )}
      {!readOnly && (
        <div className="ts-danger">
          <p className="ts-hint">{m.teamspace.archiveHint}</p>
          <button
            type="button"
            className="secondary-button small danger"
            onClick={() => void change(() => api.archiveTeamspace(ts.id, !archived), archived ? m.teamspace.restored : m.teamspace.archived)}
          >
            {archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
            {archived ? m.teamspace.restore : m.teamspace.archive}
          </button>
        </div>
      )}
    </form>
  );
}

function MembersTab(props: { detail: TeamspaceDetail; people: Person[]; meId: string; change: Change; onLeft: () => void }) {
  const m = useT();
  const { detail, people, meId, change, onLeft } = props;
  const ts = detail.teamspace;
  const manage = ts.can_manage && ts.archived_at === null;
  return (
    <div className="ts-members">
      {manage && <AddMember detail={detail} people={people} change={change} />}
      <div role="list">
        {detail.members.map((person) => {
          const me = person.id === meId;
          return (
            <div key={person.id} className="ts-member" role="listitem" data-testid="ts-member" data-name={person.name}>
              <Avatar id={person.id} name={person.name} />
              <span className="ts-member-text">
                <span className="ts-member-name">{me ? m.share.you(person.name) : person.name}</span>
                <span className="ts-member-email">{person.email}</span>
              </span>
              {manage ? (
                <RolePicker name={person.name} value={person.role} onChange={(role) => void change(() => api.putMember(ts.id, person.id, role))} />
              ) : (
                <span className="ts-member-role">{m.teamspace.roles[person.role]}</span>
              )}
              {(ts.can_manage || me) && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={me ? m.teamspace.leave : `${m.teamspace.removeMember}: ${person.name}`}
                  title={me ? m.teamspace.leave : m.teamspace.removeMember}
                  onClick={async () => {
                    // Leaving closes the window: its member list is no longer theirs to manage.
                    if ((await change(() => api.removeMember(ts.id, person.id))) && me) onLeft();
                  }}
                >
                  <X size={16} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A search box over the workspace's people (no guests, not members yet) and "Ekle". */
function AddMember({ detail, people, change }: { detail: TeamspaceDetail; people: Person[]; change: Change }) {
  const m = useT();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Person | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();
  const options = useMemo(() => (picked ? [] : memberCandidates(query, people, detail.members)), [picked, query, people, detail.members]);
  const choose = (p: Person) => {
    setPicked(p);
    setQuery('');
    setActive(0);
  };
  const add = async () => {
    if (!picked) return;
    if (await change(() => api.putMember(detail.teamspace.id, picked.id, 'member'))) setPicked(null);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && options.length) {
      e.preventDefault();
      setActive((a) => (a + 1) % options.length);
    } else if (e.key === 'ArrowUp' && options.length) {
      e.preventDefault();
      setActive((a) => (a - 1 + options.length) % options.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (options[active]) choose(options[active]);
      else void add();
    } else if (e.key === 'Backspace' && picked && !query) setPicked(null);
  };
  return (
    <div className="ts-add">
      <div className="share-invite-row">
        <div className="share-search">
          {picked && (
            <span className="share-chip">
              {picked.name}
              <button type="button" aria-label={m.share.remove} onClick={() => setPicked(null)}>
                <X size={12} />
              </button>
            </span>
          )}
          <input
            className="share-search-input"
            role="combobox"
            aria-label={m.teamspace.addMember}
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={options[active] ? `${listId}-${active}` : undefined}
            placeholder={picked ? '' : m.teamspace.addMemberPlaceholder}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
          />
        </div>
        <button type="button" className="share-invite-button" disabled={!picked} onClick={() => void add()}>
          {m.teamspace.add}
        </button>
      </div>
      {options.length > 0 && (
        <div className="share-suggestions" role="listbox" id={listId} aria-label={m.share.suggestions}>
          {options.map((p, i) => (
            <div
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              aria-label={`${p.name} ${p.email}`}
              className={`share-option${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(p)}
            >
              <Avatar id={p.id} name={p.name} />
              <span className="share-row-text">
                <span className="share-row-name">{p.name}</span>
                <span className="share-row-detail">{p.email}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RolePicker({ name, value, onChange }: { name: string; value: 'owner' | 'member'; onChange: (r: 'owner' | 'member') => void }) {
  const m = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="level-button"
        aria-label={m.teamspace.roleOf(name)}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="level-button-text">{m.teamspace.roles[value]}</span>
        <ChevronDown size={14} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={m.teamspace.roleOf(name)} placement="bottom-end">
          {(['owner', 'member'] as const).map((r) => (
            <button
              key={r}
              type="button"
              role="menuitemradio"
              aria-checked={r === value}
              className="menu-item"
              onClick={() => {
                setAnchor(null);
                if (r !== value) onChange(r);
              }}
            >
              <span className="menu-label">{m.teamspace.roles[r]}</span>
              <span className="menu-check">{r === value && <Check size={16} />}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}

function PermissionsTab({ detail, change }: { detail: TeamspaceDetail; change: Change }) {
  const m = useT();
  const ts = detail.teamspace;
  const manage = ts.can_manage && ts.archived_at === null;
  const set = (key: 'members' | 'everyone') => (level: Level) => void change(() => api.patchTeamspace(ts.id, { levels: { [key]: level } }));
  const everyoneChoices = levelChoices({ database: false, withNone: true }).map((c) => ({
    ...c,
    disabled: ts.access === 'open' ? c.level === 'none' : c.level !== 'none',
  }));
  const rows: { key: string; label: string; hint: string; value: Level; picker?: { choices: { level: Level; disabled: boolean }[]; onChange: (l: Level) => void } }[] = [
    { key: 'owners', label: m.teamspace.levelOwners, hint: m.teamspace.levelOwnersHint, value: detail.levels.owners },
    { key: 'members', label: m.teamspace.levelMembers, hint: '', value: detail.levels.members, picker: { choices: levelChoices({ database: false }), onChange: set('members') } },
    {
      key: 'everyone',
      label: m.teamspace.levelEveryone,
      hint: ts.access === 'open' ? m.share.everyoneHint : m.teamspace.everyoneClosed,
      value: detail.levels.everyone,
      picker: { choices: everyoneChoices, onChange: set('everyone') },
    },
  ];
  return (
    <div className="ts-levels">
      <p className="ts-hint">{m.teamspace.levelsHint}</p>
      {rows.map((r) => (
        <div key={r.key} className="ts-level-row" data-testid={`ts-level-${r.key}`}>
          <span className="ts-member-text">
            <span className="ts-member-name">{r.label}</span>
            {r.hint && <span className="ts-member-email">{r.hint}</span>}
          </span>
          {manage && r.picker ? (
            <LevelPicker value={r.value} choices={r.picker.choices} onChange={r.picker.onChange} label={`${r.label}: ${m.share.levelMenu}`} />
          ) : (
            <span className="ts-member-role">{m.levels[r.value]}</span>
          )}
        </div>
      ))}
    </div>
  );
}
