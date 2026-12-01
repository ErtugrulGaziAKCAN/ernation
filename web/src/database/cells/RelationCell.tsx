import type { PropertyDef } from '@ernation/shared';
import { useEffect, useRef, useState } from 'react';
import { api, type DbRow } from '../../api';
import { getLocale } from '../../i18n';
import { visibleIds } from '../db-store';
import { CellButton, type EditProps } from './CellButton';
import { rememberTitles, RelationPicker } from './RelationPicker';

export { rememberTitles, useTitles } from './RelationPicker';

// A relation: the related pages the reader can see by title, and how many they cannot ("Erişiminiz
// olmayan n sayfa"). Titles come from the related database (a query for those ids, title only),
// kept by page id for every table and row page of this window (RelationPicker.tsx).

/**
 * Reads the titles of the pages `rows` relate to, each once while the table or row page is open:
 * one query per related database (its rows by id, no property values). A database the reader
 * cannot read leaves them untitled.
 */
export function useRelationTitles(props: PropertyDef[], rows: DbRow[]) {
  const asked = useRef(new Set<string>());
  const wanted = new Map<string, Set<string>>();
  for (const p of props) {
    if (p.type !== 'relation' || !p.config.target) continue;
    for (const r of rows) for (const id of visibleIds(r.values[p.id])) (wanted.get(p.config.target) ?? wanted.set(p.config.target, new Set()).get(p.config.target)!).add(id);
  }
  const key = [...wanted].map(([db, ids]) => `${db}:${[...ids].sort().join(',')}`).join('|');
  useEffect(() => {
    for (const [db, ids] of wanted) {
      const list = [...ids].filter((id) => !asked.current.has(id));
      if (!list.length) continue;
      for (const id of list) asked.current.add(id);
      for (let i = 0; i < list.length; i += 100) {
        api
          .queryDatabase(db, { ids: list.slice(i, i + 100), properties: [], page_size: 100, locale: getLocale() })
          .then((r) => rememberTitles(r.rows))
          .catch(() => undefined);
      }
    }
    // `key` names exactly the ids wanted.
  }, [key]);
}

export function RelationCell({ prop, value, ...props }: EditProps & { prop: Extract<PropertyDef, { type: 'relation' }>; value: unknown }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <RelationPicker prop={prop} value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}
