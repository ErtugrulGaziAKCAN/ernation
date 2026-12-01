import type { Schema } from '@ernation/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, type DatabaseInfo } from '../api';
import { errorText, useT } from '../i18n';
import { useTree } from '../shell/tree-store';

// A relation's settings (Plan 4 Task 11, parity §2.14): the related database, one page or no limit,
// and whether the other database shows it too ("{db} üzerinde göster", a two-way relation). The
// databases offered are the ones the sidebar's tree holds, which are the reader's (a database they
// cannot see is never listed), and this one (a self relation). A relation keeps its database and
// its sides once made (the server refuses a new target); only the limit changes later.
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

/** `partner_name`: the other side's name as typed; empty lets the server name it (this database's title, numbered). */
export type RelationDraft = { target: string | null; limit: 1 | null; two_way: boolean; partner_name?: string };

export function RelationSettings(props: {
  dbId: string;
  dbTitle: string;
  value: RelationDraft;
  /** A relation that exists: its database and sides are shown, not changed; `partner` is its other side's property id. */
  existing?: { partner: string | null };
  /** No sides to choose (a type change makes a one-way relation: the server's change_type has no sides). */
  oneWay?: boolean;
  onChange(next: RelationDraft): void;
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
  // An existing two-way relation to another database: its other side's name, from that schema.
  const partnerDb = existing?.partner && value.target && !self ? value.target : null;
  const linked = useDatabases(partnerDb ? [partnerDb] : []);
  const partnerInfo = partnerDb ? linked.get(partnerDb) : undefined;
  const partnerProp = typeof partnerInfo === 'object' ? partnerInfo.schema.properties.find((p) => p.id === existing?.partner) : undefined;
  const canRename = typeof partnerInfo === 'object' && (partnerInfo.level === 'edit' || partnerInfo.level === 'full') && !partnerInfo.locked;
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
      {!props.oneWay && value.target && (
        // A self relation's two-way side is the same property (parity §2.14 "tek alan iki yönlü").
        // An existing relation keeps its sides: the server's update op has no way to change them.
        <label className="db-toggle">
          <span>{r.showOn(targetTitle)}</span>
          <input
            type="checkbox"
            role="switch"
            checked={value.two_way}
            disabled={!!existing}
            onChange={(e) => props.onChange({ ...value, two_way: e.currentTarget.checked })}
          />
        </label>
      )}
      {!existing && !self && value.two_way && (
        <label className="db-setting" htmlFor={`${id}-partner`}>
          <span className="field-label">{r.partnerName(targetTitle)}</span>
          <input
            id={`${id}-partner`}
            className="text-input"
            value={value.partner_name ?? ''}
            placeholder={props.dbTitle || m.untitled}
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
      {renameError && (
        <p className="form-error db-menu-error" role="alert">
          {renameError}
        </p>
      )}
    </div>
  );
}
