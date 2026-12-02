import { isHiddenValue, type Condition, type Filter, type Sort } from '@ernation/shared';
import { ArrowDown, ArrowUp, ChevronDown, ListFilter, Plus } from 'lucide-react';
import { useState } from 'react';
import { useLocale, useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { usePeople } from '../cells/PeopleCell';
import { useTitles } from '../cells/RelationPicker';
import { chipsOf, removeAt, replaceAt } from '../filter-model';
import { FilterRule, ruleText, type RuleEnv } from './FilterRule';

// The quick filter chips under the view bar (Plan 5 Task 4, parity §2.12 "Hızlı filtre çipleri",
// "Herkes için kaydet"): the sorts, one chip per rule of a plain "and" filter (its popover edits the
// rule), or one "{n} kural" chip for an advanced filter; "Filtre ekle"; while the reader has a
// draft, "Sıfırla", and once the draft holds a change a save would keep, with `edit` "Herkes için
// kaydet" (without it, "Bu değişiklikleri yalnız siz görüyorsunuz."). A rule whose value is masked
// (`{ "$hidden": n }`, F6) is muted and keeps its value.

/**
 * Which filter or sort control is open (the toolbar owns it: its buttons open them too). The
 * advanced editor hangs from the chip row, which stays while its chip turns into simple chips.
 */
export type FilterOpen =
  | { kind: 'add'; anchor: HTMLElement }
  | { kind: 'rule'; index: number }
  | { kind: 'advanced'; anchor: HTMLElement }
  | { kind: 'sort'; anchor: HTMLElement };

function RuleChip(props: { env: RuleEnv; condition: Condition; open: boolean; onOpen(): void; onClose(): void; onChange(c: Condition): void; onRemove(): void }) {
  const m = useT();
  const locale = useLocale();
  const people = usePeople();
  const titles = useTitles();
  const [el, setEl] = useState<HTMLButtonElement | null>(null);
  const c = props.condition;
  const text = ruleText(m, locale, props.env, people, titles, c);
  const hidden = 'property' in c && (isHiddenValue(c.value) || isHiddenValue(c.rollup?.value));
  return (
    <>
      <button
        ref={setEl}
        type="button"
        className={`db-chip-button${hidden ? ' muted' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={props.open}
        aria-label={m.database.filters.editRule(text)}
        data-testid="db-filter-chip"
        onClick={() => (props.open ? props.onClose() : props.onOpen())}
      >
        <span className="db-chip-text">{text}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
      {props.open && el && (
        <Popover anchor={el} onClose={props.onClose} label={text} width={320} className="db-popover db-rule-pop">
          <FilterRule env={props.env} condition={c} layout="popover" onChange={props.onChange} onRemove={props.onRemove} />
        </Popover>
      )}
    </>
  );
}

export function FilterChips(props: {
  env: RuleEnv;
  filter: Filter | null;
  sorts: Sort[];
  /** The reader has a draft ("Sıfırla" drops it), and one a save would keep (a rule still missing its value is none; review M10). */
  draft: boolean;
  changed: boolean;
  canEdit: boolean;
  open: FilterOpen | null;
  setOpen(o: FilterOpen | null): void;
  onFilter(f: Filter | null): void;
  onReset(): void;
  onSave(): void;
}) {
  const m = useT();
  const f = m.database.filters;
  const { filter, sorts, open, setOpen } = props;
  const chips = chipsOf(filter);
  const byId = props.env.byId;
  const sortName = (s: Sort) => ('property' in s ? (byId.get(s.property)?.name ?? '') : m.database.types[s.timestamp]);
  const first = sorts[0];
  return (
    <div className="db-chip-row" data-testid="db-chip-row">
      {first && (
        <button type="button" className="db-chip-button" data-testid="db-sort-chip" aria-haspopup="dialog" onClick={(e) => setOpen({ kind: 'sort', anchor: e.currentTarget })}>
          {first.direction === 'ascending' ? <ArrowUp size={14} aria-hidden /> : <ArrowDown size={14} aria-hidden />}
          <span className="db-chip-text">{sorts.length > 1 ? `${sortName(first)} +${sorts.length - 1}` : sortName(first)}</span>
          <ChevronDown size={12} aria-hidden />
        </button>
      )}
      {first && (!Array.isArray(chips) || chips.length > 0) && <span className="db-chip-divider" aria-hidden />}
      {Array.isArray(chips) ? (
        chips.map((chip) => (
          <RuleChip
            key={chip.index}
            env={props.env}
            condition={chip.condition}
            open={open?.kind === 'rule' && open.index === chip.index}
            onOpen={() => setOpen({ kind: 'rule', index: chip.index })}
            onClose={() => setOpen(null)}
            onChange={(c) => props.onFilter(replaceAt(filter, [chip.index], c))}
            onRemove={() => {
              setOpen(null);
              props.onFilter(removeAt(filter, [chip.index]));
            }}
          />
        ))
      ) : (
        <button type="button" className="db-chip-button" data-testid="db-filter-advanced-chip" aria-haspopup="dialog" onClick={(e) => setOpen({ kind: 'advanced', anchor: e.currentTarget.closest<HTMLElement>('.db-chip-row') ?? e.currentTarget })}>
          <ListFilter size={14} aria-hidden />
          <span className="db-chip-text">{f.rules(chips.rules)}</span>
          <ChevronDown size={12} aria-hidden />
        </button>
      )}
      <button type="button" className="link-button db-chip-add" data-testid="db-filter-chip-add" onClick={(e) => setOpen({ kind: 'add', anchor: e.currentTarget })}>
        <Plus size={14} aria-hidden />
        {f.add}
      </button>
      {props.draft && (
        <div className="db-draft-bar" data-testid="db-draft-bar">
          {!props.canEdit && props.changed && <span className="db-draft-note">{m.database.drafts.onlyYou}</span>}
          <button type="button" className="link-button" data-testid="db-draft-reset" onClick={props.onReset}>
            {m.database.drafts.reset}
          </button>
          {props.canEdit && props.changed && (
            <button type="button" className="primary-button db-draft-save" data-testid="db-draft-save" onClick={props.onSave}>
              {m.database.drafts.save}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
