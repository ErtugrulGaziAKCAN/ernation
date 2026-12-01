import type { EditProps } from './CellButton';

// A checkbox writes true or false at once.

export function CheckboxCell({ view, label, onWrite }: Pick<EditProps, 'view' | 'label' | 'onWrite'>) {
  const checked = view.kind === 'check' && view.checked;
  return (
    <div className="db-check-cell">
      <input type="checkbox" className="db-checkbox" data-testid="db-cell-value" data-nav="" checked={checked} aria-label={label} onChange={(e) => onWrite(e.currentTarget.checked)} />
    </div>
  );
}
