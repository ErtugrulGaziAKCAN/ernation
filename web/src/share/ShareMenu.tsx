import { Building2, Copy, Link2, Mail, Users, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { api, type Level, type Person, type ShareState, type TreePage } from '../api';
import { useT } from '../i18n';
import { copyLink } from '../shell/actions';
import { refreshTree, useTree } from '../shell/tree-store';
import { Avatar, GroupBadge } from '../ui/Avatar';
import { Popover, type Anchor } from '../ui/Popover';
import { toast } from '../ui/toast';
import { LevelPicker } from './LevelPicker';
import { groupGrants, isEmail, levelChoices, principalName, selfFirst, suggest, type Grant, type Suggestion } from './share-model';
import './share.css';

// Notion's Paylaş menu under the top bar button: invite people (or a
// teamspace group, or an unknown email as a guest) at a level, the people and
// groups with access and their levels, "everyone" under Genel erişim (teamspace
// pages only), pending guest invites, where the permissions come from with
// "Devralmaya dön", and "Bağlantıyı kopyala". Below full access it is read-only.

export function ShareMenu({ anchor, page, meId, onClose }: { anchor: Anchor; page: TreePage; meId: string; onClose: () => void }) {
  const m = useT();
  const [state, setState] = useState<ShareState | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [failed, setFailed] = useState<string | null>(null);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, u] = await Promise.all([api.share(page.id), api.users()]);
      setState(s);
      setPeople(u);
      setFailed(null);
    } catch (e) {
      setFailed((e as Error).message);
    }
  }, [page.id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run a share change, then show the new state; the server's Turkish error otherwise. True when it worked. */
  const change = async (run: () => Promise<unknown>): Promise<boolean> => {
    let ok = true;
    try {
      await run();
    } catch (e) {
      ok = false;
      toast((e as Error).message || m.unexpected);
    }
    await Promise.all([load(), refreshTree({ masking: true })]);
    return ok;
  };

  const canShare = !!state && 'pending' in state;
  const database = page.kind === 'database' || page.kind === 'row';
  // A private page's owner keeps full access: their row is read-only, for them and for full sharees.
  const lockedOwner = state?.owner ?? (page.space_kind === 'private' && page.space_id === meId ? `u:${meId}` : null);
  const meName = people.find((p) => p.id === meId)?.name;
  // The caller's row leads ("<Ad> (Siz)"); a stand-in with their level when they reach the page through a group.
  const listed = state ? selfFirst(groupGrants(state.grants).rows, meId, meName ? { name: meName, level: page.level } : null) : null;
  const email = (principal: string) => people.find((p) => `u:${p.id}` === principal)?.email;
  // A child page inherits through its parent (Notion names the parent, even when the grants start higher up).
  const model = useTree().model;
  const parent = (page.parent_kind === 'page' || page.parent_kind === 'database') && page.parent_id ? model?.byId.get(page.parent_id) : undefined;

  return (
    <Popover anchor={anchor} onClose={onClose} role="dialog" label={m.share.title} placement="bottom-end" className="share-menu">
      <div className="share-head">
        <span className="share-tab" aria-current="true">
          {m.share.title}
        </span>
      </div>
      {failed && !state && <div className="share-error">{failed}</div>}
      {state && (
        <>
          {canShare && (
            <InviteBox
              people={people}
              grants={listed?.standIn ? [...state.grants, listed.rows[0]!] : state.grants}
              teamspace={state.teamspace ?? null}
              database={database}
              onInvite={async (principal, level) => {
                let url: string | null = null;
                const ok = await change(async () => {
                  const r = await api.putShare(page.id, principal, level);
                  if ('url' in r) url = r.url;
                });
                if (url) setInviteUrl(url);
                return ok;
              }}
            />
          )}
          {inviteUrl && <InviteLink url={inviteUrl} />}
          <InheritNote state={state} parentTitle={parent ? parent.title || m.untitled : null} canShare={canShare} onReset={() => void change(() => api.resetShare(page.id))} />
          {state.row_access && <RowAccessLines lines={state.row_access} />}
          <div className="share-section-label">{m.share.people}</div>
          <div className="share-list" data-testid="share-list" role="list">
            {listed!.rows.map((g, i) => (
              <GrantRow
                key={g.principal}
                grant={g}
                meId={meId}
                detail={g.principal.startsWith('u:') ? email(g.principal) : m.share.groupHint}
                editable={canShare && g.principal !== lockedOwner && !(i === 0 && listed!.standIn)}
                database={database}
                onChange={(level) =>
                  void change(() => (level === 'none' && g.principal.startsWith('u:') ? api.deleteShare(page.id, g.principal) : api.putShare(page.id, g.principal, level)))
                }
              />
            ))}
            {(state.pending ?? []).map((p) => (
              <div key={p.email} className="share-row" role="listitem" data-testid="share-pending" data-email={p.email}>
                <GroupBadge>
                  <Mail size={14} />
                </GroupBadge>
                <span className="share-row-text">
                  <span className="share-row-name">{p.email}</span>
                  <span className="share-row-detail">{m.share.pending}</span>
                </span>
                <span className="share-row-level">{m.levels[p.level]}</span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={m.share.revokeInvite(p.email)}
                  title={m.share.revoke}
                  onClick={() => void change(() => api.revokeInvite(p.id))}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
          <GeneralAccess state={state} canShare={canShare} database={database} meId={meId} onChange={(level) => void change(() => api.putShare(page.id, 'w', level))} />
          {!canShare && <div className="share-note muted">{m.share.readOnly}</div>}
        </>
      )}
      <div className="share-foot">
        <button type="button" className="share-foot-button" onClick={() => void copyLink(page.id)}>
          <Link2 size={16} />
          {m.share.copyLink}
        </button>
      </div>
    </Popover>
  );
}

/** The search box with suggestions, the level of the invite and "Davet et". */
function InviteBox(props: {
  people: Person[];
  grants: Grant[];
  teamspace: { id: string; name: string } | null;
  database: boolean;
  /** True when the invite went through (the box is then cleared; on an error what was typed stays). */
  onInvite: (principal: string, level: Level) => Promise<boolean>;
}) {
  const m = useT();
  const { people, grants, teamspace, database, onInvite } = props;
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Suggestion | null>(null);
  const [level, setLevel] = useState<Level>('edit');
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const options = useMemo(() => (picked ? [] : suggest(query, { people, grants, teamspace })), [picked, query, people, grants, teamspace]);
  const target = picked?.principal ?? (isEmail(query) ? query.trim() : null);

  const choose = (s: Suggestion) => {
    setPicked(s);
    setQuery('');
    setActive(0);
  };
  const send = async () => {
    if (!target || busy) return;
    setBusy(true);
    const ok = await onInvite(target, level);
    setBusy(false);
    if (!ok) return;
    setPicked(null);
    setQuery('');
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
      else void send();
    } else if (e.key === 'Backspace' && picked && !query) {
      setPicked(null);
    }
  };

  return (
    <div className="share-invite">
      <div className="share-invite-row">
        <div className="share-search">
          {picked && (
            <span className="share-chip">
              {picked.label}
              <button type="button" aria-label={m.share.remove} onClick={() => setPicked(null)}>
                <X size={12} />
              </button>
            </span>
          )}
          <input
            className="share-search-input"
            role="combobox"
            aria-label={m.share.search}
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={options[active] ? `${listId}-${active}` : undefined}
            placeholder={picked ? '' : m.share.searchPlaceholder}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
            autoFocus
          />
        </div>
        <LevelPicker value={level} choices={levelChoices({ database })} onChange={setLevel} label={m.share.inviteLevel} />
        <button type="button" className="share-invite-button" disabled={!target || busy} onClick={() => void send()}>
          {m.share.invite}
        </button>
      </div>
      {options.length > 0 && (
        <div className="share-suggestions" role="listbox" id={listId} aria-label={m.share.suggestions}>
          {options.map((s, i) => (
            <div
              key={s.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              aria-label={s.kind === 'email' ? m.share.inviteEmail(s.label) : `${s.label} ${s.detail ?? ''}`.trim()}
              className={`share-option${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(s)}
            >
              {s.kind === 'person' && s.person ? (
                <Avatar id={s.person.id} name={s.person.name} />
              ) : (
                <GroupBadge>{s.kind === 'email' ? <Mail size={14} /> : <Users size={14} />}</GroupBadge>
              )}
              <span className="share-row-text">
                <span className="share-row-name">{s.kind === 'email' ? m.share.inviteEmail(s.label) : s.label}</span>
                <span className="share-row-detail">{s.kind === 'email' ? m.share.guestNote : s.detail}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The guest invite link after inviting an unknown email, with a copy button. */
function InviteLink({ url }: { url: string }) {
  const m = useT();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast(m.share.copied);
    } catch {
      toast(m.rowMenu.copyFailed);
    }
  };
  return (
    <div className="share-invite-link" data-testid="invite-link">
      <div className="share-invite-link-row">
        <input className="share-link-input" readOnly aria-label={m.share.inviteLink} value={url} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className="share-copy-button" onClick={() => void copy()}>
          <Copy size={14} />
          {m.share.copyInvite}
        </button>
      </div>
      <div className="share-note muted">{m.share.inviteLinkNote}</div>
    </div>
  );
}

/** Where the permissions come from; on a page with its own, "Devralmaya dön". */
function InheritNote(props: { state: ShareState; parentTitle: string | null; canShare: boolean; onReset: () => void }) {
  const m = useT();
  const { state, parentTitle, canShare, onReset } = props;
  const from = state.inherited_from;
  let text: string | null = null;
  if (state.custom) text = m.share.custom;
  else if (parentTitle !== null) text = m.share.inheritedPage(parentTitle);
  else if (from?.kind === 'page') text = m.share.inheritedPage(from.name || m.untitled);
  else if (from?.kind === 'teamspace') text = m.share.inheritedTeamspace(from.name ?? '');
  else if (from?.kind === 'private') text = m.share.inheritedPrivate;
  if (!text) return null;
  return (
    <div className="share-note" data-testid="share-inherit">
      <span>{text}</span>
      {state.custom && canShare && (
        <button type="button" className="share-link-button" onClick={onReset}>
          {m.share.reset}
        </button>
      )}
    </div>
  );
}

/** The people of each granting property of a row, with the level they get: read-only, linking nowhere. */
function RowAccessLines({ lines }: { lines: NonNullable<ShareState['row_access']> }) {
  const m = useT();
  return (
    <div className="share-list" role="list" data-testid="share-row-access">
      {lines.map((l) => (
        <div key={l.property} className="share-row" role="listitem" data-testid="share-row-access-line" data-property={l.property}>
          <GroupBadge>
            <Users size={14} />
          </GroupBadge>
          <span className="share-row-text">
            <span className="share-row-name">{m.share.rowAccessFrom(l.property)}</span>
          </span>
          <span className="share-row-level">{m.levels[l.level]}</span>
        </div>
      ))}
    </div>
  );
}

function GrantRow(props: { grant: Grant; meId: string; detail?: string; editable: boolean; database: boolean; onChange: (level: Level) => void }) {
  const m = useT();
  const { grant, meId, detail, editable, database, onChange } = props;
  const person = grant.principal.startsWith('u:');
  const shown = principalName(grant, meId);
  const name = person ? grant.name || m.share.unnamed : shown;
  return (
    <div className="share-row" role="listitem" data-testid="share-row" data-principal={grant.principal} data-name={name}>
      {person ? (
        <Avatar id={grant.principal.slice(2)} name={name} />
      ) : (
        <GroupBadge>
          <Users size={14} />
        </GroupBadge>
      )}
      <span className="share-row-text">
        <span className="share-row-name">{shown}</span>
        {detail && <span className="share-row-detail">{detail}</span>}
      </span>
      {editable ? (
        <LevelPicker value={grant.level} choices={levelChoices({ database, withNone: true })} onChange={onChange} label={m.share.levelOf(name)} />
      ) : (
        <span className="share-row-level">{m.levels[grant.level]}</span>
      )}
    </div>
  );
}

/** "Genel erişim": everyone in the workspace, on teamspace pages only (an open teamspace's pages can give them more than no access). */
function GeneralAccess(props: { state: ShareState; canShare: boolean; database: boolean; meId: string; onChange: (level: Level) => void }) {
  const m = useT();
  const { state, canShare, database, meId, onChange } = props;
  const { everyone } = groupGrants(state.grants);
  const ts = state.teamspace;
  // Below full only the caller's own way in is known: show "everyone" when that is it.
  if (!ts && !(everyone && everyone.level !== 'none')) return null;
  const grant: Grant = everyone ?? { principal: 'w', level: 'none', name: null };
  return (
    <>
      <div className="share-section-label">{m.share.general}</div>
      <div className="share-list" role="list">
        <div className="share-row" role="listitem" data-testid="share-row" data-principal="w" data-name={m.share.everyone}>
          <GroupBadge>
            <Building2 size={14} />
          </GroupBadge>
          <span className="share-row-text">
            <span className="share-row-name">{principalName(grant, meId)}</span>
            <span className="share-row-detail wrap">{m.share.everyoneHint}</span>
          </span>
          {canShare && ts ? (
            <LevelPicker
              value={grant.level}
              choices={levelChoices({ database, withNone: true, onlyNone: ts.access !== 'open' })}
              onChange={onChange}
              label={m.share.levelOf(m.share.everyone)}
            />
          ) : (
            <span className="share-row-level">{m.levels[grant.level]}</span>
          )}
        </div>
      </div>
    </>
  );
}
