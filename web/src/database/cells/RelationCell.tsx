import type { PropertyDef } from '@ernation/shared';
import { useState } from 'react';
import { CellButton, type EditProps } from './CellButton';
import { RelationPicker } from './RelationPicker';

export { rememberTitles, useTitles } from './RelationPicker';

// A relation: the related pages the reader can see by title, and how many they cannot ("Erişiminiz
// olmayan n sayfa"). Titles come with the rows from the worker (`titles` of a query or a row read,
// P4-R76), kept by page id for every table and row page of this window (RelationPicker.tsx).

export function RelationCell({ prop, value, ...props }: EditProps & { prop: Extract<PropertyDef, { type: 'relation' }>; value: unknown }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <RelationPicker prop={prop} value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}
