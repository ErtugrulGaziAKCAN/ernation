import { CALC_FUNCTIONS, calcAllowed, type CalcFunction, type FType, type OptionColor, type PropertyDef } from '@ernation/shared';
import { ArrowLeft, ArrowRight, ChevronLeft, EyeOff, MoreHorizontal, Plus } from 'lucide-react';
import { useState, type PointerEvent, type ReactNode } from 'react';
import { useT } from '../../i18n';
import { MenuDivider, MenuItem, Popover } from '../../ui/Popover';
import { tagClass } from '../cells';

// A board column (Plan 5 Task 6): its header (the group's tag, coloured with its option when the
// view colours columns, F30; its count or column calculation from the server; "+" a new page at
// its top; "⋯" with Gizle and Hesapla) and its cells: one per swimlane, holding the cards, "Yeni
// sayfa" at the foot and, while the column holds more, "Daha fazla yükle". "⋯" also moves the
// column one place left or right (the keyboard's way; dragging the header is the pointer's). The calculation menu
// picks one function over one property for every column (`board.column_calc`, a number result or
// a count: views `calcAllowed`).

export type ColumnCalc = { fn: CalcFunction; property: string } | null;

/** The column background class of a coloured board: its option's colour, else the default grey. */
export const columnTone = (colored: boolean, color: OptionColor | null) => (colored ? ` tone tone-${color ?? 'default'}` : '');

export function ColumnHeader(props: {
  groupKey: string;
  name: string;
  color: OptionColor | null;
  colored: boolean;
  /** The count or the column calculation, as text ('' for none). */
  figure: string;
  figureTip?: string;
  dragging: boolean;
  dropBefore: boolean;
  onAdd?(): void;
  /** With `edit`: the column's menu, and dragging it. */
  menu?: {
    onHide(): void;
    calc: ColumnCalc;
    properties: PropertyDef[];
    types: ReadonlyMap<string, FType>;
    onCalc(c: ColumnCalc): void;
    /** The column one place to the left or right (the keyboard's way to reorder columns, review M11); absent at an edge. */
    onMove?: { left?(): void; right?(): void };
  };
  onPointerDown?(e: PointerEvent<HTMLElement>): void;
}) {
  const m = useT();
  const mb = m.database.boardView;
  const [open, setOpen] = useState<HTMLElement | null>(null);
  return (
    <div
      className={`board-col-head${columnTone(props.colored, props.color)}${props.dragging ? ' dragging' : ''}${props.dropBefore ? ' drop-before' : ''}`}
      data-testid="board-column-head"
      data-group={props.groupKey}
    >
      <div
        className={`board-col-grip${props.onPointerDown ? ' movable' : ''}`}
        onPointerDown={props.onPointerDown}
        title={props.onPointerDown ? mb.moveColumn(props.name) : undefined}
        data-testid="board-column-grip"
      >
        <span className={props.color ? tagClass(props.color) : 'board-col-name'} data-testid="board-column-name">
          {props.name}
        </span>
        {props.figure && (
          <span className="board-col-count" data-testid="board-column-count" title={props.figureTip}>
            {props.figure}
          </span>
        )}
      </div>
      <div className="board-col-actions">
        {props.menu && (
          <button
            type="button"
            className="board-icon-button"
            data-testid="board-column-menu"
            aria-label={mb.columnMenu(props.name)}
            aria-haspopup="menu"
            aria-expanded={!!open}
            onClick={(e) => setOpen(open ? null : e.currentTarget)}
          >
            <MoreHorizontal size={16} aria-hidden />
          </button>
        )}
        {props.onAdd && (
          <button type="button" className="board-icon-button" data-testid="board-column-add" aria-label={mb.addInColumn(props.name)} title={mb.addInColumn(props.name)} onClick={props.onAdd}>
            <Plus size={16} aria-hidden />
          </button>
        )}
      </div>
      {open && props.menu && <ColumnMenu anchor={open} name={props.name} {...props.menu} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** "⋯" of a column: Gizle, and Hesapla (a property, then its function; "Yok" removes it). */
function ColumnMenu(props: {
  anchor: HTMLElement;
  name: string;
  calc: ColumnCalc;
  properties: PropertyDef[];
  types: ReadonlyMap<string, FType>;
  onHide(): void;
  onCalc(c: ColumnCalc): void;
  onMove?: { left?(): void; right?(): void };
  onClose(): void;
}) {
  const m = useT();
  const mb = m.database.boardView;
  const [step, setStep] = useState<'main' | 'calc' | PropertyDef>('main');
  const done = (fn: () => void) => () => {
    props.onClose();
    fn();
  };
  const fnsOf = (p: PropertyDef) => CALC_FUNCTIONS.filter((fn) => calcAllowed(p, fn, props.types));
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={mb.columnMenu(props.name)} width={240} className="board-col-menu">
      {step === 'main' && (
        <>
          <MenuItem icon={<EyeOff size={16} />} label={mb.hide} onSelect={done(props.onHide)} />
          {props.onMove?.left && <MenuItem icon={<ArrowLeft size={16} />} label={mb.moveLeft} onSelect={done(props.onMove.left)} />}
          {props.onMove?.right && <MenuItem icon={<ArrowRight size={16} />} label={mb.moveRight} onSelect={done(props.onMove.right)} />}
          <MenuItem label={mb.calculate} hint={props.calc ? m.database.rollup.functions[props.calc.fn] : mb.none} onSelect={() => setStep('calc')} />
        </>
      )}
      {step === 'calc' && (
        <>
          <MenuItem icon={<ChevronLeft size={16} />} label={mb.back} onSelect={() => setStep('main')} />
          <MenuDivider />
          <MenuItem kind="radio" label={mb.none} checked={!props.calc} onSelect={done(() => props.calc && props.onCalc(null))} />
          {props.properties
            .filter((p) => fnsOf(p).length > 0)
            .map((p) => (
              <MenuItem key={p.id} kind="radio" label={p.name} checked={props.calc?.property === p.id} onSelect={() => setStep(p)} />
            ))}
        </>
      )}
      {typeof step === 'object' && (
        <>
          <MenuItem icon={<ChevronLeft size={16} />} label={step.name} onSelect={() => setStep('calc')} />
          <MenuDivider />
          {fnsOf(step).map((fn) => (
            <MenuItem
              key={fn}
              kind="radio"
              label={m.database.rollup.functions[fn]}
              checked={props.calc?.property === step.id && props.calc.fn === fn}
              onSelect={done(() => props.onCalc({ fn, property: step.id }))}
            />
          ))}
        </>
      )}
    </Popover>
  );
}

/** One column's cards in one swimlane (or the whole column), with its foot. */
export function ColumnCell(props: {
  groupKey: string;
  lane: string | null;
  color: OptionColor | null;
  colored: boolean;
  dropTarget: boolean;
  children: ReactNode;
  foot?: ReactNode;
}) {
  return (
    <div
      className={`board-cell${columnTone(props.colored, props.color)}${props.dropTarget ? ' drop-target' : ''}`}
      data-testid="board-column"
      data-group={props.groupKey}
      data-lane={props.lane ?? undefined}
      data-drop-cell=""
    >
      <div className="board-cards">{props.children}</div>
      {props.foot}
    </div>
  );
}

/** "Yeni sayfa" and "Daha fazla yükle" at a cell's foot. */
export function ColumnFoot(props: { name: string; onAdd?(): void; onMore?(): void; loading?: boolean }) {
  const m = useT();
  const mb = m.database.boardView;
  if (!props.onAdd && !props.onMore) return null;
  return (
    <div className="board-col-foot">
      {props.onMore && (
        <button type="button" className="board-foot-button" data-testid="board-load-more" disabled={props.loading} onClick={props.onMore}>
          {m.database.loadMore}
        </button>
      )}
      {props.onAdd && (
        <button type="button" className="board-foot-button" data-testid="board-add-card" aria-label={mb.addInColumn(props.name)} onClick={props.onAdd}>
          <Plus size={16} aria-hidden />
          {mb.newPage}
        </button>
      )}
    </div>
  );
}
