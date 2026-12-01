import type { Schema } from '@ernation/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, type DatabaseInfo } from '../api';
import { useT } from '../i18n';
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

export type RelationDraft = { target: string | null; limit: 1 | null; two_way: boolean };

export function RelationSettings(props: {
  dbId: string;
  dbTitle: string;
  value: RelationDraft;
  /** A relation that exists: its database and sides are shown, not changed. */
  existing?: boolean;
  /** No sides to choose (a type change makes a one-way relation). */
  oneWay?: boolean;
  onChange(next: RelationDraft): void;
}) {
  const m = useT();
  const r = m.database.relation;
  const id = useId();
  const targets = useRelationTargets(props.dbId, props.dbTitle);
  const { value } = props;
  const target = targets.find((t) => t.id === value.target);
  const targetTitle = value.target === props.dbId ? props.dbTitle || m.untitled : (target?.title ?? '');
  return (
    <div className="db-settings" data-testid="relation-settings">
      <label className="db-setting" htmlFor={`${id}-target`}>
        <span className="field-label">{r.target}</span>
        {props.existing ? (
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
      {!props.oneWay && value.target && value.target !== props.dbId && (
        <label className="db-toggle">
          <span>{r.showOn(targetTitle)}</span>
          <input
            type="checkbox"
            role="switch"
            checked={value.two_way}
            disabled={props.existing}
            onChange={(e) => props.onChange({ ...value, two_way: e.currentTarget.checked })}
          />
        </label>
      )}
    </div>
  );
}
