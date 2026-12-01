import { VIEW_TYPES, type ViewType } from '@ernation/shared';
import { useState } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { VIEW_ICONS } from './ViewTabs';

// "+" of the view tabs (Plan 5 Task 3): the new view's name (it starts as the chosen type's name,
// until the user types one) and the seven view types; choosing a type adds the view at the end and
// shows it.

export function AddViewMenu(props: { anchor: HTMLElement; onClose(): void; onAdd(type: ViewType, name: string): void }) {
  const m = useT();
  const mv = m.database.views;
  const [name, setName] = useState<string | null>(null);
  const [type, setType] = useState<ViewType>('table');
  const shownName = name ?? mv.types[type];
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={mv.addView} width={260} className="db-popover db-add-view" placement="bottom-start">
      <div className="db-menu-title">{mv.addView}</div>
      <div className="db-field">
        <input
          className="text-input"
          value={shownName}
          placeholder={mv.viewName}
          aria-label={mv.viewName}
          maxLength={100}
          data-testid="db-add-view-name"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            props.onAdd(type, shownName.trim());
          }}
        />
      </div>
      <div className="db-view-types" role="group" aria-label={mv.viewType}>
        {VIEW_TYPES.map((t) => {
          const Icon = VIEW_ICONS[t];
          return (
            <button
              key={t}
              type="button"
              className="menu-item"
              data-testid="db-add-view-type"
              data-type={t}
              onFocus={() => setType(t)}
              onPointerEnter={() => setType(t)}
              onClick={() => props.onAdd(t, (name ?? mv.types[t]).trim())}
            >
              <span className="menu-icon">
                <Icon size={16} aria-hidden />
              </span>
              <span className="menu-label">{mv.types[t]}</span>
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
