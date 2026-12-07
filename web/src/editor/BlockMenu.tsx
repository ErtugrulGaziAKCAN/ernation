import { SideMenuExtension, SuggestionMenu } from '@blocknote/core/extensions';
import { useBlockNoteEditor, useComponentsContext, useExtension, useExtensionState } from '@blocknote/react';
import { ArrowDown, ArrowUp, ChevronRight, Copy, CornerUpRight, FileText, GripVertical, Link, Link2, MessageSquare, MousePointerClick, Palette, Plus, Repeat2, Table2, Trash2 } from 'lucide-react';
import { api } from '../api';
import { errorText } from '../i18n';
import { refreshTree, treeModel } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { isChildOf } from './subpage-sync';
import { blockSource } from './database-blocks';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { normalizeForSearch } from '@ernation/shared';
import { useT, type Messages } from '../i18n';
import { menuMove } from '../ui/menu-keys';
import { isPhone, useIsTouch } from '../ui/viewport';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import {
  canMoveBlock,
  canTurnInto,
  COLORS,
  copyBlockLink,
  deleteBlock,
  duplicateBlock,
  editorHost,
  focusTextLater,
  isRefDatabase,
  moveBlockBy,
  setBlockColor,
  turnTableIntoDatabase,
  TURN_INTO,
  turnInto,
  turnIntoKeyOf,
  type AnyEditor,
  type TurnIntoKey,
} from './actions';
import { openButtonSettings } from './blocks/button';
import { TableMenuItems } from './blocks/table';
import { currentPlatform, shortcutLabel } from './shortcuts';

// The block menu (parity 2.8 "Blok tutamacı menüsü", 2.22): a click on a block's handle, or ⌘/,
// opens it with "Eylem ara…" on top. Sil (Del), Çoğalt (⌘D), Dönüştür ›, Bloğa bağlantı kopyala
// (⌥⇧L), Taşı (⌘⇧P) and Renk › (10 text colours and 10 backgrounds); a table adds its header
// and width items. Plan 5 Task 10: a table adds "Veritabanına dönüştür"; an inline database's
// block "Tam sayfaya çevir"; a full-page database's subpage block "Satır içine çevir"; a database
// block outside its database's page "Bağlantılı görünüme çevir". Typing in the search lists every action, turn-into type and colour that
// matches. Plan 6 Task 4 adds "Yorum" for a reader who may comment (a text block's text, or the
// block itself: comments/anchors.ts). Each action reads the block when it runs (actions.ts). The side menu in the left
// gutter shows "+" (on an empty line it opens the slash menu, else it adds a block below) and
// the handle, which drags the block (with Alt/Option held, a copy stays behind).

type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: unknown[] };

/** A turn-into target's name (the slash menu's titles). */
export function turnIntoTitle(m: Messages, key: TurnIntoKey): string {
  const items = m.editor.slash.items;
  return key === 'page' ? items.page.title : items[key].title;
}

/** True when the block has block colours (text and background props). */
function hasColors(editor: AnyEditor, block: Block): boolean {
  const schema = editor.schema.blockSchema[block.type]?.propSchema as Record<string, unknown> | undefined;
  return !!schema && ('textColor' in schema || 'backgroundColor' in schema);
}

/** A row that opens a submenu to its right (→ or Enter); ← in the submenu closes it. */
function SubmenuItem({ icon, label, open, onOpen }: { icon: ReactNode; label: string; open: boolean; onOpen: (el: HTMLElement) => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={open}
      className="menu-item"
      onClick={(e) => onOpen(e.currentTarget)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          onOpen(e.currentTarget);
        }
      }}
    >
      <span className="menu-icon">{icon}</span>
      <span className="menu-label">{label}</span>
      <span className="menu-hint" aria-hidden>
        <ChevronRight size={14} />
      </span>
    </button>
  );
}

/** ← closes a submenu (its parent row keeps focus). */
const closeOnLeft = (close: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    close();
  }
};

function TurnIntoMenu({ m, anchor, current, onPick, onClose }: { m: Messages; anchor: HTMLElement; current: TurnIntoKey | null; onPick: (k: TurnIntoKey) => void; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" role="menu" label={m.editor.blockMenu.turnInto} width={240}>
      <div onKeyDown={closeOnLeft(onClose)}>
        {TURN_INTO.map((k) => (
          <MenuItem key={k} kind="radio" checked={k === current} label={turnIntoTitle(m, k)} onSelect={() => onPick(k)} />
        ))}
      </div>
    </Popover>
  );
}

/** The colour swatch of a menu row: a letter mark in the text colour, or on the background. */
const SWATCH_GLYPH = 'A';
export function Swatch({ text, background }: { text?: string; background?: string }) {
  return (
    <span className="ern-menu-swatch" data-text-color={text ?? 'default'} data-background-color={background ?? 'default'} aria-hidden>
      {SWATCH_GLYPH}
    </span>
  );
}

function ColorMenu({ m, anchor, block, onPick, onClose }: { m: Messages; anchor: HTMLElement; block: Block; onPick: (c: { text?: string; background?: string }) => void; onClose: () => void }) {
  const t = block.props.textColor ?? 'default';
  const b = block.props.backgroundColor ?? 'default';
  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" role="menu" label={m.editor.blockMenu.color} width={220}>
      <div onKeyDown={closeOnLeft(onClose)}>
        <div className="menu-heading">{m.editor.blockMenu.textColors}</div>
        {(['default', ...COLORS] as const).map((c) => (
          <MenuItem
            key={`t-${c}`}
            kind="radio"
            checked={t === c}
            icon={<Swatch text={c} />}
            label={c === 'default' ? m.editor.blockMenu.default : m.colors[c]}
            onSelect={() => onPick({ text: c })}
          />
        ))}
        <div className="menu-heading">{m.editor.blockMenu.backgrounds}</div>
        {(['default', ...COLORS] as const).map((c) => (
          <MenuItem
            key={`b-${c}`}
            kind="radio"
            checked={b === c}
            icon={<Swatch background={c} />}
            label={c === 'default' ? m.editor.slash.background(m.editor.blockMenu.default) : m.editor.slash.background(m.colors[c])}
            onSelect={() => onPick({ background: c })}
          />
        ))}
      </div>
    </Popover>
  );
}

/** The Delete key's name on keyboards (a key cap, the same in both languages). */
const DELETE_KEY = 'Del';

type Action = { key: string; label: string; icon: ReactNode; hint?: string; run: () => void };

/** The block menu itself. `onClose` runs after any action and on Esc / a press outside. */
export function BlockMenu({ editor, blockId, anchor, onClose }: { editor: AnyEditor; blockId: string; anchor: Anchor; onClose: () => void }) {
  const m = useT();
  // Drawn outside BlockNoteView (EditorPopups): BlockNote's texts come from the editor itself.
  const dict = editor.dictionary;
  const platform = currentPlatform();
  const [query, setQuery] = useState('');
  const [sub, setSub] = useState<{ kind: 'turnInto' | 'color'; anchor: HTMLElement } | null>(null);
  // On touch a block cannot be dragged reliably: the menu moves it up and down instead.
  const touch = useIsTouch() || isPhone();
  const searchRef = useRef<HTMLInputElement>(null);
  // A phone has no keyboard shortcuts to show.
  const key = (label: string) => (touch ? undefined : label);
  const listRef = useRef<HTMLDivElement>(null);
  // Every hook runs above: a collaborator may delete the block while its menu is open.
  // Drawn from the document as it is now; every action reads it again when it runs.
  const block = editor.getBlock(blockId) as Block | undefined;
  const t = m.editor.blockMenu;

  const done = (fn: () => void) => () => {
    onClose();
    fn();
    focusTextLater(editor);
  };

  if (!block) return null;
  const host = editorHost(editor);
  const actions: Action[] = [
      { key: 'delete', label: t.delete, icon: <Trash2 size={16} />, hint: key(DELETE_KEY), run: () => deleteBlock(editor, blockId) },
      { key: 'duplicate', label: t.duplicate, icon: <Copy size={16} />, hint: key(shortcutLabel(platform, { mod: true, key: 'D' })), run: () => void duplicateBlock(editor, blockId) },
      { key: 'copyLink', label: t.copyLink, icon: <Link size={16} />, hint: key(shortcutLabel(platform, { alt: true, shift: true, key: 'L' })), run: () => void copyBlockLink(editor, blockId) },
    ...(editor.isEditable && host
        ? [{ key: 'moveTo', label: t.moveTo, icon: <CornerUpRight size={16} />, hint: key(shortcutLabel(platform, { mod: true, shift: true, key: 'P' })), run: () => host.openMove(blockId, anchor instanceof HTMLElement ? anchor : null) }]
        : []),
  ];
  // Database conversions (Plan 5 Task 10): a table into a database, an inline database into a full
  // page and back, a database block outside its database's page into a linked view.
  const extra: Action[] =
    editor.isEditable && host
      ? [
          ...databaseActions(editor, block, host.pageId, t),
          ...(block.type === 'button' ? [{ key: 'editButton', label: t.editButton, icon: <MousePointerClick size={16} />, run: () => openButtonSettings(editor, block.id) }] : []),
        ]
      : [];
  // "Yorum" (Plan 6 Task 4): also for a reader who may comment but not edit.
  const comment: Action | null = host?.comments?.can()
    ? { key: 'comment', label: m.comments.comment, icon: <MessageSquare size={16} />, hint: key(shortcutLabel(platform, { mod: true, shift: true, key: 'M' })), run: () => host.comments!.onBlock(blockId) }
    : null;
  const turnable = canTurnInto(block);
  const colorful = hasColors(editor, block);
  const q = normalizeForSearch(query.trim());

  // Search: every action, turn-into type and colour whose name matches.
  const found: Action[] = q
    ? [
        ...actions,
        ...(comment ? [comment] : []),
        ...extra,
        ...(turnable ? TURN_INTO.map((k) => ({ key: `turn-${k}`, label: turnIntoTitle(m, k), hint: t.turnInto, icon: <Repeat2 size={16} />, run: () => turnInto(editor, blockId, k) })) : []),
        ...(colorful
          ? (['default', ...COLORS] as const).flatMap((c) => [
              { key: `text-${c}`, label: c === 'default' ? t.default : m.colors[c], hint: t.color, icon: <Swatch text={c} />, run: () => setBlockColor(editor, blockId, { text: c }) },
              {
                key: `bg-${c}`,
                label: m.editor.slash.background(c === 'default' ? t.default : m.colors[c]),
                hint: t.color,
                icon: <Swatch background={c} />,
                run: () => setBlockColor(editor, blockId, { background: c }),
              },
            ])
          : []),
      ].filter((a) => normalizeForSearch(a.label).includes(q) || normalizeForSearch(a.hint ?? '').startsWith(q))
    : [];

  const items = () => [...(listRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
  const onListKey = (e: KeyboardEvent) => {
    const all = items();
    const next = menuMove(e.key, all.indexOf(document.activeElement as HTMLElement), all.length);
    if (next === null) return;
    e.preventDefault();
    all[next]?.focus();
  };
  const runFirst = () => {
    const first = found[0];
    if (first) done(first.run)();
  };
  const editable = editor.isEditable;

  return (
    <Popover anchor={anchor} onClose={onClose} label={t.label} className="ern-block-menu">
      <div className="ern-block-menu-search">
        <input
          ref={searchRef}
          // On touch, focusing the search would raise the on-screen keyboard over the sheet.
          autoFocus={!touch}
          className="text-input"
          aria-label={t.search}
          placeholder={t.search}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              runFirst();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const all = items();
              all[e.key === 'ArrowDown' ? 0 : all.length - 1]?.focus();
            }
          }}
        />
      </div>
      {/* The actions: a menu after the search box; ↑/↓, Home and End move through it, ↓ from the box enters it. */}
      <div role="menu" aria-label={t.label} className="ern-block-menu-items" ref={listRef} onKeyDown={onListKey}>
      {q ? (
        found.length === 0 ? (
          <div className="menu-empty">{t.noResults}</div>
        ) : (
          found.filter((a) => editable || a.key === 'copyLink' || a.key === 'comment').map((a) => <MenuItem key={a.key} icon={a.icon} label={a.label} hint={a.hint} onSelect={done(a.run)} />)
        )
      ) : (
        <>
          {editable && <MenuItem icon={<Trash2 size={16} />} label={t.delete} hint={key(DELETE_KEY)} onSelect={done(actions[0]!.run)} />}
          {editable && <MenuItem icon={<Copy size={16} />} label={t.duplicate} hint={actions[1]!.hint} onSelect={done(actions[1]!.run)} />}
          {editable && turnable && (
            <SubmenuItem icon={<Repeat2 size={16} />} label={t.turnInto} open={sub?.kind === 'turnInto'} onOpen={(el) => setSub({ kind: 'turnInto', anchor: el })} />
          )}
          {extra.map((a) => (
            <MenuItem key={a.key} icon={a.icon} label={a.label} onSelect={done(a.run)} />
          ))}
          {comment && <MenuItem icon={comment.icon} label={comment.label} hint={comment.hint} onSelect={done(comment.run)} />}
          <MenuItem icon={<Link size={16} />} label={t.copyLink} hint={actions[2]!.hint} onSelect={done(actions[2]!.run)} />
          {editable && touch && (
            <>
              <MenuItem icon={<ArrowUp size={16} />} label={t.moveUp} disabled={!canMoveBlock(editor, blockId, 'up')} onSelect={done(() => moveBlockBy(editor, blockId, 'up'))} />
              <MenuItem icon={<ArrowDown size={16} />} label={t.moveDown} disabled={!canMoveBlock(editor, blockId, 'down')} onSelect={done(() => moveBlockBy(editor, blockId, 'down'))} />
            </>
          )}
          {actions[3] && <MenuItem icon={<CornerUpRight size={16} />} label={t.moveTo} hint={actions[3].hint} onSelect={() => (onClose(), actions[3]!.run())} />}
          {editable && colorful && (
            <>
              <MenuDivider />
              <SubmenuItem icon={<Palette size={16} />} label={t.color} open={sub?.kind === 'color'} onOpen={(el) => setSub({ kind: 'color', anchor: el })} />
            </>
          )}
          {editable && block.type === 'table' && (
            <>
              <MenuDivider />
              <TableMenuItems editor={editor as never} blockId={blockId} header={{ row: dict.drag_handle.header_row_menuitem, col: dict.drag_handle.header_column_menuitem }} done={done} />
            </>
          )}
        </>
      )}
      </div>
      {sub?.kind === 'turnInto' && (
        <TurnIntoMenu m={m} anchor={sub.anchor} current={turnIntoKeyOf(block)} onClose={() => setSub(null)} onPick={(k) => done(() => turnInto(editor, blockId, k))()} />
      )}
      {sub?.kind === 'color' && <ColorMenu m={m} anchor={sub.anchor} block={block} onClose={() => setSub(null)} onPick={(c) => done(() => setBlockColor(editor, blockId, c))()} />}
    </Popover>
  );
}

/** Runs a database placement change (the server swaps the block in this page's body); a refusal is a toast. */
const place = (db: string, inline: boolean) => () =>
  void api.placeDatabase(db, inline).then(
    () => void refreshTree(),
    (e: unknown) => toast(errorText(e)),
  );

/** A database block outside its database's page becomes a linked view of it (its own link, F13). */
async function toLinkedView(editor: AnyEditor, blockId: string, databaseId: string, host: string) {
  try {
    const link = await api.linkedViews.create({ host, block: blockId, database: databaseId });
    if (editor.getBlock(blockId)) editor.updateBlock(blockId, { props: { linkId: link.id } } as never);
  } catch (e) {
    toast(errorText(e));
  }
}

/** Levels that may change a database's placement (`edit` on it). */
const EDITS: ReadonlySet<string> = new Set(['edit', 'full']);

/** The block menu's database items for `block` on page `host` (Plan 5 Task 10). */
function databaseActions(editor: AnyEditor, block: Block, host: string, t: Messages['editor']['blockMenu']): Action[] {
  if (block.type === 'table') {
    return [{ key: 'toDatabase', label: t.turnIntoDatabase, icon: <Table2 size={16} />, run: () => void turnTableIntoDatabase(editor, block.id) }];
  }
  if (isRefDatabase(block)) {
    // Only what the block's own read showed (review M7): nothing before it, or for a hidden database.
    const seen = blockSource(block.id);
    const db = String(block.props.databaseId);
    if (!seen || seen.database !== db) return [];
    if (seen.inPage) return EDITS.has(seen.level) ? [{ key: 'toPage', label: t.turnIntoPage, icon: <FileText size={16} />, run: place(db, false) }] : [];
    return [{ key: 'toLinked', label: t.turnIntoLinked, icon: <Link2 size={16} />, run: () => void toLinkedView(editor, block.id, db, host) }];
  }
  if (block.type === 'subpage') {
    const id = String(block.props.pageId ?? '');
    const page = id ? treeModel()?.byId.get(id) : undefined;
    if (page?.kind === 'database' && EDITS.has(page.level) && isChildOf(id, host)) {
      return [{ key: 'toInline', label: t.turnIntoInline, icon: <Table2 size={16} />, run: place(id, true) }];
    }
  }
  return [];
}

/** The gutter's "+" and handle; the handle's click opens the block menu (PageEditor draws it). */
export function EditorSideMenu() {
  const editor = useBlockNoteEditor() as unknown as AnyEditor;
  const Components = useComponentsContext()!;
  const m = useT();
  const sideMenu = useExtension(SideMenuExtension);
  const suggestion = useExtension(SuggestionMenu);
  const block = useExtensionState(SideMenuExtension, { selector: (s) => s?.block as Block | undefined });
  if (!block) return null;

  const add = () => {
    const now = editor.getBlock(block.id) as Block | undefined;
    if (!now) return;
    const empty = Array.isArray(now.content) && now.content.length === 0;
    if (empty) editor.setTextCursorPosition(now.id);
    else editor.setTextCursorPosition((editor.insertBlocks([{ type: 'paragraph' }] as never, now.id, 'after')[0] as Block).id);
    suggestion.openSuggestionMenu('/');
  };

  return (
    <Components.SideMenu.Root className="bn-side-menu">
      {editor.isEditable && <Components.SideMenu.Button className="bn-button ern-side-add" label={m.editor.blockMenu.addBlock} icon={<Plus size={18} />} onClick={add} />}
      <Components.SideMenu.Button
        className="bn-button ern-side-handle"
        label={m.editor.blockMenu.dragHandle}
        icon={<GripVertical size={18} />}
        draggable={editor.isEditable}
        onDragStart={(e) => {
          sideMenu.blockDragStart(e, block as never);
          // Alt/Option held at the drop copies the block (the editor's dragCopies), so a copy must be allowed.
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove';
        }}
        onDragEnd={sideMenu.blockDragEnd}
        onClick={(e) => {
          sideMenu.freezeMenu();
          editorHost(editor)?.openBlockMenu(block.id, e.currentTarget as HTMLElement);
        }}
      />
    </Components.SideMenu.Root>
  );
}
