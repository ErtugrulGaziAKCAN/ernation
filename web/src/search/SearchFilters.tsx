import { instantOfWall, SEARCH_SORTS, todayIn, type SearchSort } from '@ernation/shared';
import { ArrowUpDown, Calendar, ChevronDown, FileText, Type, User as UserIcon, Users, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api, type Person } from '../api';
import { useT } from '../i18n';
import { currentUser } from '../me';
import { PagePicker } from '../shell/MovePicker';
import type { Model } from '../shell/tree-model';
import { MenuItem, Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import type { SearchFilters as Filters } from './search-store';

// The filter row under the quick find's box (parity 2.18): only titles, created by (people), the
// teamspaces the reader joined, in (up to 5 pages and everything under them, each a chip of its
// own that removes it), a date range on the last
// edit or the creation (today, the last 7 or 30 days, or a custom range, in the reader's time
// zone), the sort, and "clear filters". Each change sends the search again at once (search-store.ts).

const DAY = 86_400_000;
/** The server's limits (worker/src/search/routes.ts): pages of "in", people of "created by", teamspaces. */
export const MAX_IN_PAGES = 5;
export const MAX_CHOICES = 10;
type Preset = 'today' | 'last7' | 'last30' | 'custom';
type Panel = 'people' | 'teamspaces' | 'in' | 'date' | 'sort';

/** The reader's IANA zone: their choice (settings, preferences), else the device's. */
function readerZone(): string {
  const chosen = currentUser()?.prefs?.time_zone;
  if (chosen) return chosen;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const dayOfInput = (s: string): number | null => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? Math.round(Date.parse(`${s}T00:00:00Z`) / DAY) : null);

/**
 * The instants a date choice covers in zone `tz`, `now` being the current time: from the start of
 * today, or of the day 6 or 29 days before it, with no end; a custom range from the start of its
 * first day to the end of its last (either side may be open).
 */
export function dateRange(preset: Preset, now: number, tz: string, custom: { from: string; to: string } = { from: '', to: '' }): { from?: number; to?: number } {
  const startOf = (day: number) => instantOfWall(day * DAY, tz);
  const today = todayIn(now, tz);
  if (preset === 'today') return { from: startOf(today) };
  if (preset === 'last7') return { from: startOf(today - 6) };
  if (preset === 'last30') return { from: startOf(today - 29) };
  let a = dayOfInput(custom.from);
  let b = dayOfInput(custom.to);
  if (a !== null && b !== null && a > b) [a, b] = [b, a];
  return { ...(a !== null ? { from: startOf(a) } : {}), ...(b !== null ? { to: startOf(b + 1) - 1 } : {}) };
}

export function SearchFilters(props: { model: Model; filters: Filters; sort: SearchSort; onFilters: (f: Filters) => void; onSort: (s: SearchSort) => void }) {
  const m = useT();
  const t = m.search;
  const { model, filters, sort, onFilters, onSort } = props;
  const [panel, setPanel] = useState<{ kind: Panel; anchor: HTMLElement } | null>(null);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [preset, setPreset] = useState<Preset | null>(null);
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [field, setField] = useState<'edited' | 'created'>(filters.date?.field ?? 'edited');
  const joined = model.teamspaces.filter((ts) => ts.role);

  const toggle = (kind: Panel, anchor: HTMLElement) => {
    setPanel((p) => (p?.kind === kind ? null : { kind, anchor }));
    if (kind === 'people' && !people) void api.users().then(setPeople, () => setPeople([]));
  };
  const close = () => setPanel(null);
  const set = (patch: Partial<Filters>) => onFilters({ ...filters, ...patch });
  /** `list` with `id` added or removed; a choice past `max` is refused, and the reader is told. */
  const flip = (list: string[] | undefined, id: string, max: number): string[] | null => {
    if (list?.includes(id)) return list.filter((x) => x !== id);
    if ((list?.length ?? 0) >= max) {
      toast(t.limit(max));
      return null;
    }
    return [...(list ?? []), id];
  };
  const choose = (key: 'created_by' | 'teamspaces' | 'in', id: string, max: number) => {
    const next = flip(filters[key], id, max);
    if (next) set({ [key]: next });
  };
  const applyDate = (p: Preset | null, f: 'edited' | 'created', range = custom) => {
    setPreset(p);
    setField(f);
    if (!p) return set({ date: undefined });
    const r = dateRange(p, Date.now(), readerZone(), range);
    set({ date: r.from === undefined && r.to === undefined ? undefined : { field: f, ...r } });
  };

  const names = (ids: string[] | undefined, nameOf: (id: string) => string | undefined, label: string) =>
    ids?.length ? t.chosen(label, nameOf(ids[0]!) ?? m.untitled, ids.length - 1) : label;
  const any = !!(filters.title_only || filters.created_by?.length || filters.teamspaces?.length || filters.in?.length || filters.date);
  const presetLabel: Record<Preset, string> = { today: t.today, last7: t.last7, last30: t.last30, custom: t.custom };

  return (
    <div className="search-filters" role="group" aria-label={t.filters}>
      <Chip icon={<Type size={14} />} label={t.titleOnly} pressed={!!filters.title_only} onClick={() => set({ title_only: !filters.title_only })} />
      <Chip
        icon={<UserIcon size={14} />}
        label={names(filters.created_by, (id) => people?.find((p) => p.id === id)?.name, t.createdBy)}
        on={!!filters.created_by?.length}
        popup="menu"
        open={panel?.kind === 'people'}
        onClick={(el) => toggle('people', el)}
      />
      {joined.length > 0 && (
        <Chip
          icon={<Users size={14} />}
          label={names(filters.teamspaces, (id) => joined.find((ts) => ts.id === id)?.name, t.teamspace)}
          on={!!filters.teamspaces?.length}
          popup="menu"
          open={panel?.kind === 'teamspaces'}
          onClick={(el) => toggle('teamspaces', el)}
        />
      )}
      <Chip icon={<FileText size={14} />} label={t.in} popup="dialog" open={panel?.kind === 'in'} onClick={(el) => toggle('in', el)} />
      {filters.in?.map((id) => {
        const title = model.byId.get(id)?.title || m.untitled;
        return (
          <span key={id} className="search-chip on search-in-page" data-testid="search-in-page">
            <span className="search-chip-label" title={title}>
              {title}
            </span>
            <button type="button" className="search-chip-remove" aria-label={t.removeIn(title)} title={t.removeIn(title)} onClick={() => choose('in', id, MAX_IN_PAGES)}>
              <X size={12} aria-hidden />
            </button>
          </span>
        );
      })}
      <Chip
        icon={<Calendar size={14} />}
        label={preset && filters.date ? t.chosen(field === 'created' ? t.created : t.edited, presetLabel[preset], 0) : t.date}
        on={!!filters.date}
        popup="dialog"
        open={panel?.kind === 'date'}
        onClick={(el) => toggle('date', el)}
      />
      <Chip icon={<ArrowUpDown size={14} />} label={t.sorts[sort]} popup="menu" open={panel?.kind === 'sort'} on={sort !== 'best'} onClick={(el) => toggle('sort', el)} />
      {any && (
        <button
          type="button"
          className="search-clear"
          onClick={() => {
            setPreset(null);
            setField('edited');
            setCustom({ from: '', to: '' });
            onFilters({});
          }}
        >
          <X size={14} aria-hidden />
          {t.clear}
        </button>
      )}

      {panel?.kind === 'people' && (
        <Popover anchor={panel.anchor} onClose={close} role="menu" label={t.createdBy} width={260}>
          {(people ?? []).map((p) => (
            <MenuItem key={p.id} kind="checkbox" label={p.name || p.email} checked={!!filters.created_by?.includes(p.id)} onSelect={() => choose('created_by', p.id, MAX_CHOICES)} />
          ))}
        </Popover>
      )}
      {panel?.kind === 'teamspaces' && (
        <Popover anchor={panel.anchor} onClose={close} role="menu" label={t.teamspace} width={260}>
          {joined.map((ts) => (
            <MenuItem key={ts.id} kind="checkbox" label={ts.name} checked={!!filters.teamspaces?.includes(ts.id)} onSelect={() => choose('teamspaces', ts.id, MAX_CHOICES)} />
          ))}
        </Popover>
      )}
      {panel?.kind === 'in' && (
        <PagePicker anchor={panel.anchor} model={model} label={t.in} placeholder={t.inPlaceholder} onClose={close} onPick={(p) => !filters.in?.includes(p.id) && choose('in', p.id, MAX_IN_PAGES)} />
      )}
      {panel?.kind === 'date' && (
        <Popover anchor={panel.anchor} onClose={close} label={t.date} width={260}>
          <div className="search-date">
            <div className="search-date-row">
              {(['edited', 'created'] as const).map((f) => (
                <button key={f} type="button" className="search-option" aria-pressed={field === f} onClick={() => applyDate(preset, f)}>
                  {f === 'edited' ? t.edited : t.created}
                </button>
              ))}
            </div>
            <div className="search-date-presets">
              {(['today', 'last7', 'last30', 'custom'] as const).map((p) => (
                <button key={p} type="button" className="search-option" aria-pressed={preset === p} onClick={() => applyDate(preset === p ? null : p, field)}>
                  {presetLabel[p]}
                </button>
              ))}
            </div>
            {preset === 'custom' && (
              <div className="search-date-custom">
                {(['from', 'to'] as const).map((side) => (
                  <label key={side} className="search-date-field">
                    <span>{side === 'from' ? t.from : t.to}</span>
                    <input
                      type="date"
                      className="text-input"
                      value={custom[side]}
                      onChange={(e) => {
                        const next = { ...custom, [side]: e.target.value };
                        setCustom(next);
                        applyDate('custom', field, next);
                      }}
                    />
                  </label>
                ))}
              </div>
            )}
          </div>
        </Popover>
      )}
      {panel?.kind === 'sort' && (
        <Popover anchor={panel.anchor} onClose={close} role="menu" label={t.sort} width={260}>
          {SEARCH_SORTS.map((s) => (
            <MenuItem
              key={s}
              kind="radio"
              label={t.sorts[s]}
              checked={sort === s}
              onSelect={() => {
                close();
                onSort(s);
              }}
            />
          ))}
        </Popover>
      )}
    </div>
  );
}

/** A filter button: a switch (`pressed`) or the opener of its `popup` (`open`); `on` when it filters. */
function Chip(props: { icon: ReactNode; label: string; pressed?: boolean; on?: boolean; popup?: 'menu' | 'dialog'; open?: boolean; onClick: (el: HTMLElement) => void }) {
  const { icon, label, pressed, on, popup, open, onClick } = props;
  const isSwitch = pressed !== undefined;
  return (
    <button
      type="button"
      className={`search-chip${pressed || on ? ' on' : ''}`}
      aria-pressed={isSwitch ? pressed : undefined}
      aria-haspopup={popup}
      aria-expanded={isSwitch ? undefined : !!open}
      onClick={(e) => onClick(e.currentTarget)}
    >
      <span className="search-chip-icon" aria-hidden>
        {icon}
      </span>
      <span className="search-chip-label">{label}</span>
      {!isSwitch && <ChevronDown size={12} aria-hidden />}
    </button>
  );
}
