import { Check, ChevronDown, FileText, KeyRound, MoreHorizontal, Power, PowerOff, Search, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, type ManagedPerson, type PendingInvite, type Role, type User } from '../api';
import { tr } from '../i18n/tr';
import { navigate, pagePath } from '../router';
import { reloadMe } from '../me';
import { refreshTree } from '../shell/tree-store';
import { Avatar } from '../ui/Avatar';
import { Modal } from '../ui/Modal';
import { MenuItem, Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import { CopyField } from './CopyField';
import { closeSettings } from './settings-ui';
import { canToggleDisabled, filterPeople, isPeopleAdmin, roleChoices, splitPeople } from './settings-model';
import { SettingsHeading } from './SettingsParts';

// Kişiler: tabs Üyeler, Misafirler (with the pages shared with each guest
// that the viewer can see too) and Bekleyen davetler (revocable). The owner
// and membership admins change roles (the server's rules: PATCH
// /api/users/:id), disable or re-enable accounts, add people with an invite
// link; the owner also makes password-reset links. Others see the lists
// read-only (no disabled accounts, no invites).

type Tab = 'members' | 'guests' | 'invites';
const date = (ms: number) => new Intl.DateTimeFormat('tr', { dateStyle: 'medium' }).format(ms);

export function Members({ me }: { me: User }) {
  const admin = isPeopleAdmin(me.role);
  const tabs: Tab[] = admin ? ['members', 'guests', 'invites'] : ['members', 'guests'];
  const [tab, setTab] = useState<Tab>('members');
  const [people, setPeople] = useState<ManagedPerson[] | null>(null);
  const [invites, setInvites] = useState<PendingInvite[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<{ kind: 'invite' } | { kind: 'link'; title: string; text: string; url: string } | null>(null);
  const tabsId = useId();

  const load = useCallback(async () => {
    try {
      if (admin) {
        const [p, i] = await Promise.all([api.managedUsers(), api.invites()]);
        setPeople(p);
        setInvites(i);
      } else {
        setPeople((await api.users()).map((p) => ({ ...p, disabled: false, pages: [] })));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [admin]);
  useEffect(() => {
    void load();
  }, [load]);

  /** Run a change, toast the result or the server's Turkish error, reload the lists (and the sidebar). */
  const change = async (run: () => Promise<unknown>, done?: string, ownRole = false) => {
    try {
      await run();
      if (done) toast(done);
      // The caller's own role changed: refetch who they are first; the lists reload
      // with the new role (an owner who stepped down no longer reads the admin lists).
      if (ownRole) {
        reloadMe();
        await refreshTree();
        return;
      }
    } catch (e) {
      toast((e as Error).message || tr.unexpected);
    }
    await Promise.all([load(), refreshTree()]);
  };

  const { members, guests } = useMemo(() => splitPeople(filterPeople(people ?? [], query)), [people, query]);
  const counts: Record<Tab, number> = { members: members.length, guests: guests.length, invites: invites.length };
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.indexOf(tab);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length] : null;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };

  return (
    <div className="settings-page" data-testid="settings-people">
      <SettingsHeading>{tr.settings.people}</SettingsHeading>
      {!admin && <p className="settings-row-hint">{tr.settings.readOnlyPeople}</p>}
      <div className="settings-people-bar">
        <div className="settings-tabs" role="tablist" aria-label={tr.settings.people} onKeyDown={onTabKey}>
          {tabs.map((t) => (
            <button
              key={t}
              id={`${tabsId}-${t}`}
              type="button"
              role="tab"
              aria-selected={tab === t}
              aria-controls={`${tabsId}-panel`}
              tabIndex={tab === t ? 0 : -1}
              className={`ts-tab${tab === t ? ' active' : ''}`}
              onClick={() => setTab(t)}
            >
              {tr.settings.peopleTabs[t]} <span className="settings-count">{counts[t]}</span>
            </button>
          ))}
        </div>
        <span className="settings-search">
          <Search size={14} />
          <input aria-label={tr.settings.searchPeople} placeholder={tr.settings.searchPeople} value={query} onChange={(e) => setQuery(e.target.value)} />
        </span>
        {admin && (
          <button type="button" className="primary-button small" onClick={() => setDialog({ kind: 'invite' })}>
            {tr.settings.addMembers}
          </button>
        )}
      </div>
      {error && !people && <p className="form-error">{error}</p>}
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
        {people && tab === 'members' && (
          <PeopleTable
            rows={members}
            me={me}
            empty={tr.settings.noMembers}
            change={change}
            onResetLink={(p, url) => setDialog({ kind: 'link', title: tr.settings.resetLink, text: tr.settings.resetReady(p.name), url })}
          />
        )}
        {people && tab === 'guests' && (
          <PeopleTable rows={guests} me={me} empty={tr.settings.noGuests} change={change} guests onResetLink={(p, url) => setDialog({ kind: 'link', title: tr.settings.resetLink, text: tr.settings.resetReady(p.name), url })} />
        )}
        {admin && tab === 'invites' && <InviteTable rows={invites} meRole={me.role} change={change} />}
      </div>
      {dialog?.kind === 'invite' && (
        <InviteDialog
          me={me}
          onClose={() => setDialog(null)}
          onCreated={() => void load()}
        />
      )}
      {dialog?.kind === 'link' && (
        <Modal label={dialog.title} onClose={() => setDialog(null)} className="narrow">
          <div className="modal-body settings-form">
            <CopyField label={tr.settings.link} value={dialog.url} copyLabel={tr.settings.copyLink} copied={tr.settings.linkCopied} note={dialog.text} />
          </div>
        </Modal>
      )}
    </div>
  );
}

type Change = (run: () => Promise<unknown>, done?: string, ownRole?: boolean) => Promise<void>;

function PeopleTable(props: { rows: ManagedPerson[]; me: User; empty: string; change: Change; guests?: boolean; onResetLink: (p: ManagedPerson, url: string) => void }) {
  const { rows, me, empty, change, guests, onResetLink } = props;
  // The owner giving up their own ownership confirms first.
  const [demote, setDemote] = useState<Role | null>(null);
  const setRole = (p: ManagedPerson, r: Role) => change(() => api.patchUser(p.id, { role: r }), tr.settings.roleChanged(p.name, tr.settings.roles[r]), p.id === me.id);
  if (!rows.length) return <p className="settings-empty">{empty}</p>;
  return (
    <div className="settings-table" role="table" aria-label={guests ? tr.settings.peopleTabs.guests : tr.settings.peopleTabs.members}>
      <div className={`settings-table-head${guests ? ' guests' : ''}`} role="row">
        <span role="columnheader">{tr.settings.user}</span>
        <span role="columnheader">{guests ? tr.settings.access : tr.settings.role}</span>
        {guests && <span role="columnheader">{tr.settings.role}</span>}
        <span role="columnheader">
          <span className="sr-only">{tr.settings.actions}</span>
        </span>
      </div>
      {rows.map((p) => {
        const self = p.id === me.id;
        const choices = self && me.role !== 'owner' ? [] : roleChoices(me.role, p.role);
        return (
          <div key={p.id} className={`settings-table-row${guests ? ' guests' : ''}${p.disabled ? ' disabled' : ''}`} role="row" data-testid="person-row" data-email={p.email}>
            <span className="settings-person" role="cell">
              <Avatar id={p.id} name={p.name} emoji={p.avatar} />
              <span className="settings-list-text">
                <span className="settings-list-name">
                  {self ? tr.share.you(p.name) : p.name}
                  {p.disabled && <span className="ts-badge">{tr.settings.disabledBadge}</span>}
                </span>
                <span className="settings-list-detail">{p.email}</span>
              </span>
            </span>
            {guests && (
              <span className="settings-pages" role="cell">
                {p.pages.length ? (
                  p.pages.map((pg) => (
                    <button
                      key={pg.id}
                      type="button"
                      className="settings-page-chip"
                      title={tr.levels[pg.level]}
                      onClick={() => {
                        closeSettings();
                        navigate(pagePath(pg.id));
                      }}
                    >
                      <span aria-hidden>{pg.icon ?? <FileText size={12} />}</span>
                      {pg.title || tr.untitled}
                    </button>
                  ))
                ) : (
                  <span className="settings-list-detail">{tr.settings.noPages}</span>
                )}
              </span>
            )}
            <span role="cell">
              {choices.length && !p.disabled ? (
                <RolePicker
                  name={p.name}
                  value={p.role}
                  choices={choices}
                  onChange={(r) => (self && p.role === 'owner' && r !== 'owner' ? setDemote(r) : void setRole(p, r))}
                />
              ) : (
                <span className="settings-list-detail">{tr.settings.roles[p.role]}</span>
              )}
            </span>
            <span role="cell" className="settings-row-actions">
              <PersonMenu person={p} me={me} change={change} onResetLink={onResetLink} />
            </span>
          </div>
        );
      })}
      {demote && (
        <Modal label={tr.settings.demoteTitle} onClose={() => setDemote(null)} className="narrow">
          <div className="modal-body settings-form">
            <p className="settings-row-hint">{tr.settings.demoteText(tr.settings.roles[demote])}</p>
            <div className="settings-form-actions">
              <button type="button" className="secondary-button small" onClick={() => setDemote(null)}>
                {tr.settings.cancel}
              </button>
              <button
                type="button"
                className="primary-button small danger-fill"
                onClick={() => {
                  const r = demote;
                  setDemote(null);
                  void setRole(rows.find((x) => x.id === me.id)!, r);
                }}
              >
                {tr.settings.demoteConfirm}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function RolePicker({ name, value, choices, onChange }: { name: string; value: Role; choices: Role[]; onChange: (r: Role) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="level-button"
        aria-label={tr.settings.roleOf(name)}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="level-button-text">{tr.settings.roles[value]}</span>
        <ChevronDown size={14} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={tr.settings.roleOf(name)} placement="bottom-end" className="level-menu">
          {choices.map((r) => (
            <button
              key={r}
              type="button"
              role="menuitemradio"
              aria-checked={r === value}
              className="menu-item level-item"
              onClick={() => {
                setAnchor(null);
                if (r !== value) onChange(r);
              }}
            >
              <span className="level-item-text">
                <span className="menu-label">{tr.settings.roles[r]}</span>
                <span className="level-item-hint">{tr.settings.roleHints[r]}</span>
              </span>
              <span className="level-item-check">{r === value && <Check size={16} />}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}

function PersonMenu({ person, me, change, onResetLink }: { person: ManagedPerson; me: User; change: Change; onResetLink: (p: ManagedPerson, url: string) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const toggle = canToggleDisabled(me.role, me.id, person);
  const reset = me.role === 'owner' && !person.disabled && person.id !== me.id;
  if (!toggle && !reset) return null;
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label={tr.settings.actionsOf(person.name)}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <MoreHorizontal size={16} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={tr.settings.actionsOf(person.name)} placement="bottom-end">
          {reset && (
            <MenuItem
              icon={<KeyRound size={16} />}
              label={tr.settings.resetLink}
              onSelect={async () => {
                setAnchor(null);
                try {
                  onResetLink(person, await api.resetLink(person.email));
                } catch (e) {
                  toast((e as Error).message);
                }
              }}
            />
          )}
          {toggle && (
            <MenuItem
              icon={person.disabled ? <Power size={16} /> : <PowerOff size={16} />}
              label={person.disabled ? tr.settings.enable : tr.settings.disable}
              danger={!person.disabled}
              onSelect={() => {
                setAnchor(null);
                void change(
                  () => api.patchUser(person.id, { disabled: !person.disabled }),
                  person.disabled ? tr.settings.enabledDone(person.name) : tr.settings.disabledDone(person.name),
                );
              }}
            />
          )}
        </Popover>
      )}
    </>
  );
}

function InviteTable({ rows, meRole, change }: { rows: PendingInvite[]; meRole: Role; change: Change }) {
  if (!rows.length) return <p className="settings-empty">{tr.settings.noInvites}</p>;
  return (
    <div className="settings-list" role="list" aria-label={tr.settings.peopleTabs.invites}>
      {rows.map((i) => (
        <div key={i.id} className="settings-list-row" role="listitem" data-testid="invite-row" data-email={i.email}>
          <Avatar id={i.email} name={i.email} />
          <span className="settings-list-text">
            <span className="settings-list-name">{i.email}</span>
            <span className="settings-list-detail">
              {[
                tr.settings.roles[i.role],
                i.page_title !== null ? tr.settings.invitePage(i.page_title || tr.untitled) : null,
                i.created_by ? tr.settings.invitedBy(i.created_by) : null,
                tr.settings.expires(date(i.expires_at)),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          {/* A membership admin revokes member and guest invites only (as the server rules). */}
          {(meRole === 'owner' || i.role === 'member' || i.role === 'guest') && <button
            type="button"
            className="secondary-button small danger"
            aria-label={tr.settings.revokeInviteOf(i.email)}
            onClick={() => void change(() => api.revokeInvite(i.id), tr.settings.inviteRevoked)}
          >
            <X size={14} />
            {tr.settings.revoke}
          </button>}
        </div>
      ))}
    </div>
  );
}

/** "Üye ekle": email + role → a single-use invite link (7 days) with copy. */
function InviteDialog({ me, onClose, onCreated }: { me: User; onClose: () => void; onCreated: () => void }) {
  const roles = roleChoices(me.role, 'member');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const roleId = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      setUrl(await api.invite(email.trim(), role));
      onCreated();
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label={tr.settings.inviteTitle} onClose={onClose} className="narrow">
      <form className="modal-body settings-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">{tr.settings.inviteEmail}</span>
          <input
            className="text-input"
            type="email"
            value={email}
            placeholder={tr.settings.inviteEmailPlaceholder}
            onChange={(e) => {
              setEmail(e.target.value);
              setUrl(null);
            }}
          />
        </label>
        <div className="field">
          <label className="field-label" htmlFor={roleId}>
            {tr.settings.inviteRole}
          </label>
          <select id={roleId} className="settings-select wide" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {tr.settings.roles[r]} — {tr.settings.roleHints[r]}
              </option>
            ))}
          </select>
        </div>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        {url && <CopyField label={tr.settings.link} value={url} copyLabel={tr.settings.copyLink} copied={tr.settings.linkCopied} note={tr.settings.inviteReady} testId="invite-link" />}
        <div className="settings-form-actions">
          <button type="submit" className="primary-button small" disabled={!email.trim() || busy}>
            {tr.settings.createInvite}
          </button>
        </div>
      </form>
    </Modal>
  );
}
