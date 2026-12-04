import type { Schema } from '@ernation/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, type DatabaseInfo } from '../api';
import { errorText, useT } from '../i18n';
import { useTree } from '../shell/tree-store';
import { ConfirmDialog } from './ConfirmDialog';

// A relation's settings (Plan 4 Task 11, parity §2.14): the related database, one page or no limit,
// and whether the other database shows it too ("{db} üzerinde göster", a two-way relation). The
// databases offered are the ones the sidebar's tree holds, which are the reader's (a database they
// cannot see is never listed), and this one (a self relation). A relation keeps its database once
// made (the server refuses a new target); its limit and its two-way switch change later (Plan 5
// Task 9b): switching on makes the other side there and fills it from this side's links, switching
// off asks first, since the other side and its values are deleted (as in Notion).
// `useDatabases` reads related databases' schemas (GET /api/databases/:id) for the rollup and
// formula settings: one the reader cannot open answers 404 and reads as 'denied'.

export type Linked = DatabaseInfo | 'loading' | 'denied';

/** The schemas of databases `ids`, each read once per mount of the caller (one the reader cannot open is 'denied'). */
export function useDatabases(ids: readonly string[]): ReadonlyMap<string, Linked> {
  const key = [...new Set(ids)].sort().join(',');
  const [found, setFound] = useState<ReadonlyMap<string, Linked>>(new Map());
  const asked = useRef(new Set<string>());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    const fresh = (key ? key.split(',') : []).filter((id) => !asked.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) asked.current.add(id);
    setFound((m) => new Map([...m, ...fresh.map((id) => [id, 'loading'] as const)]));
    for (const id of fresh) {
      api.database(id).then(
        (info) => live.current && setFound((m) => new Map(m).set(id, info)),
        () => live.current && setFound((m) => new Map(m).set(id, 'denied')),
      );
    }
  }, [key]);
  return found;
}

/** The schemas `useDatabases` read, by database id, with `own` for the database itself. */
export function schemasOf(ownId: string, own: Schema, linked: ReadonlyMap<string, Linked>): Map<string, Schema> {
  const out = new Map<string, Schema>();
  for (const [id, v] of linked) if (typeof v === 'object') out.set(id, v.schema);
  out.set(ownId, own);
  return out;
}

/** Databases a relation may point at: the tree's, which the reader can see, and this one; by title. */
export function useRelationTargets(selfId: string, selfTitle: string): { id: string; title: string }[] {
  const tree = useTree().tree;
  const m = useT();
  return useMemo(() => {
    const dbs = (tree?.pages ?? []).filter((p) => p.kind === 'database' && p.level !== 'none' && p.id !== selfId).map((p) => ({ id: p.id, title: p.title || m.untitled }));
    dbs.sort((a, b) => a.title.localeCompare(b.title));
    return [{ id: selfId, title: m.database.relation.self(selfTitle || m.untitled) }, ...dbs];
  }, [tree, selfId, selfTitle, m]);
}

/**
 * `partner_name`: the other side's name as typed; empty lets the server name it (this database's
 * title, numbered), or for a self relation keeps it its own other side.
 */
export type RelationDraft = { target: string | null; limit: 1 | null; two_way: boolean; partner_name?: string };

/**
 * The two-way part of a new relation's input (a schema `add` or `change_type`): `two_way` and the
 * typed partner name. For a self relation the name makes a second property of this database, each
 * the other's partner (P7-R78: "Bağımlı Olduğu" ↔ "Bunu Bekleyen"); left empty, the relation is its
 * own other side.
 */
export function relationSides(value: RelationDraft): { two_way?: true; partner_name?: string } {
  if (!value.two_way) return {};
  const name = value.partner_name?.trim();
  return { two_way: true, ...(name ? { partner_name: name } : {}) };
}

export function RelationSettings(props: {
  dbId: string;
  dbTitle: string;
  value: RelationDraft;
  /**
   * A relation that exists: its database is shown, not changed; `id` is its property id, `partner`
   * its other side's (its own id for a self relation that is its own partner).
   */
  existing?: { id: string; partner: string | null };
  /** This database's schema: names an existing relation's other side when it is here too (sub-items). */
  schema?: Schema;
  onChange(next: RelationDraft): void;
  /**
   * Switches an existing relation two-way or one-way; throws the server's refusal. `partnerName`:
   * for a self relation switched on, the other side's name (a second property, P7-R92 F7).
   */
  onTwoWay?(on: boolean, partnerName?: string): Promise<void>;
  /** Renames an existing relation's other side (in the related database); throws the server's refusal. */
  onRenamePartner?(name: string, version: number): Promise<void>;
}) {
  const m = useT();
  const r = m.database.relation;
  const id = useId();
  const targets = useRelationTargets(props.dbId, props.dbTitle);
  const { value, existing } = props;
  const self = value.target === props.dbId;
  const target = targets.find((t) => t.id === value.target);
  const targetTitle = self ? props.dbTitle || m.untitled : (target?.title ?? '');
  // An existing relation to another database: that database as the reader may change it, and its
  // other side's name. Read again when the sides change (a switch made the other side or removed it).
  const otherDb = existing && value.target && !self ? value.target : null;
  const [partnerInfo, setPartnerInfo] = useState<Linked | undefined>(undefined);
  useEffect(() => {
    // Unknown until read: the switch waits for it (it must know which side switching off deletes).
    setPartnerInfo(undefined);
    if (!otherDb) return;
    let live = true;
    api.database(otherDb).then(
      (info) => live && setPartnerInfo(info),
      () => live && setPartnerInfo('denied'),
    );
    return () => {
      live = false;
    };
  }, [otherDb, existing?.partner]);
  const partnerProp = typeof partnerInfo === 'object' ? partnerInfo.schema.properties.find((p) => p.id === existing?.partner) : undefined;
  const canRename = typeof partnerInfo === 'object' && (partnerInfo.level === 'edit' || partnerInfo.level === 'full') && !partnerInfo.locked;
  // The two-way switch of an existing relation: to another database it needs `edit` there, unlocked
  // (the server asks the same); a self relation's other side is here.
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // The other side that switching off deletes: in the related database, or here (sub-items); none
  // when the relation is its own partner (its values stay, one-way).
  const hasOtherSide = !!existing?.partner && existing.partner !== existing.id;
  const offSide = hasOtherSide ? (self ? props.schema?.properties.find((p) => p.id === existing!.partner) : partnerProp) : undefined;
  // Disabled while the other side is unknown (never switched off without the confirm naming it).
  const canSwitch = !!existing && !!props.onTwoWay && (self || canRename) && (!hasOtherSide || !!offSide);
  // Switching an existing self relation on may name its other side (empty: the relation itself).
  const [selfPartner, setSelfPartner] = useState('');
  const switchTwoWay = async (on: boolean) => {
    setSwitching(on);
    setSwitchError(null);
    try {
      const name = on && self ? selfPartner.trim() : '';
      await props.onTwoWay!(on, name || undefined);
    } catch (e) {
      setSwitchError(errorText(e));
    } finally {
      setSwitching(null);
    }
  };
  const [partnerName, setPartnerName] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const shownPartner = partnerName ?? partnerProp?.name ?? '';
  // Enter and the blur that follows send one rename.
  const sent = useRef<string | null>(null);
  const renamePartner = async () => {
    const next = shownPartner.trim();
    if (!props.onRenamePartner || !partnerProp || !next || next === (sent.current ?? partnerProp.name)) return;
    sent.current = next;
    setRenameError(null);
    try {
      await props.onRenamePartner(next, typeof partnerInfo === 'object' ? partnerInfo.schema_version : 0);
    } catch (e) {
      sent.current = null;
      setRenameError(errorText(e));
    }
  };
  return (
    <div className="db-settings" data-testid="relation-settings">
      <label className="db-setting" htmlFor={`${id}-target`}>
        <span className="field-label">{r.target}</span>
        {existing ? (
          <output id={`${id}-target`} className="db-setting-value">
            {target?.title ?? m.database.restricted}
          </output>
        ) : (
          <select id={`${id}-target`} className="text-input" value={value.target ?? ''} onChange={(e) => props.onChange({ ...value, target: e.currentTarget.value || null })}>
            <option value="">{r.choose}</option>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        )}
      </label>
      <label className="db-setting" htmlFor={`${id}-limit`}>
        <span className="field-label">{r.limit}</span>
        <select id={`${id}-limit`} className="text-input" value={value.limit === 1 ? '1' : ''} onChange={(e) => props.onChange({ ...value, limit: e.currentTarget.value === '1' ? 1 : null })}>
          <option value="">{r.none}</option>
          <option value="1">{r.one}</option>
        </select>
      </label>
      {value.target && (
        // A self relation's two-way side is the same property (parity §2.14 "tek alan iki yönlü"),
        // or a second one when a name is typed below ("iki alanlı çift", P7-R78).
        <label className="db-toggle">
          <span>{r.showOn(targetTitle)}</span>
          <input
            type="checkbox"
            role="switch"
            data-testid="relation-two-way"
            checked={switching ?? value.two_way}
            disabled={existing ? !canSwitch || switching !== null : false}
            onChange={(e) => {
              const on = e.currentTarget.checked;
              if (!existing) return props.onChange({ ...value, two_way: on });
              if (!on && offSide) setConfirmOff(true);
              else void switchTwoWay(on);
            }}
          />
        </label>
      )}
      {existing && self && !value.two_way && canSwitch && (
        <label className="db-setting" htmlFor={`${id}-self-partner`}>
          <span className="field-label">{r.partnerSelf}</span>
          <input
            id={`${id}-self-partner`}
            className="text-input"
            data-testid="relation-partner-name"
            value={selfPartner}
            placeholder={r.partnerSelfHint}
            onChange={(e) => setSelfPartner(e.currentTarget.value)}
          />
        </label>
      )}
      {existing && self && value.two_way && hasOtherSide && offSide && (
        <div className="db-setting">
          <span className="field-label">{r.partnerSelf}</span>
          <output className="db-setting-value" data-testid="relation-partner">
            {offSide.name}
          </output>
        </div>
      )}
      {!existing && value.two_way && (
        <label className="db-setting" htmlFor={`${id}-partner`}>
          <span className="field-label">{self ? r.partnerSelf : r.partnerName(targetTitle)}</span>
          <input
            id={`${id}-partner`}
            className="text-input"
            data-testid="relation-partner-name"
            value={value.partner_name ?? ''}
            placeholder={self ? r.partnerSelfHint : props.dbTitle || m.untitled}
            onChange={(e) => props.onChange({ ...value, partner_name: e.currentTarget.value })}
          />
        </label>
      )}
      {partnerProp && (
        <label className="db-setting" htmlFor={`${id}-partner`}>
          <span className="field-label">{r.partnerName(targetTitle)}</span>
          <input
            id={`${id}-partner`}
            className="text-input"
            value={shownPartner}
            disabled={!canRename}
            onChange={(e) => setPartnerName(e.currentTarget.value)}
            onBlur={() => void renamePartner()}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              void renamePartner();
            }}
          />
        </label>
      )}
      {(renameError || switchError) && (
        <p className="form-error db-menu-error" role="alert">
          {switchError ?? renameError}
        </p>
      )}
      {confirmOff && offSide && (
        <ConfirmDialog
          label={r.twoWay}
          text={r.offText(offSide.name, targetTitle)}
          action={r.remove}
          danger
          onCancel={() => setConfirmOff(false)}
          onConfirm={async () => {
            // A refusal stays in the window (ConfirmDialog); it closes once the switch is saved.
            setSwitching(false);
            try {
              await props.onTwoWay!(false);
            } finally {
              setSwitching(null);
            }
            setConfirmOff(false);
          }}
        />
      )}
    </div>
  );
}
