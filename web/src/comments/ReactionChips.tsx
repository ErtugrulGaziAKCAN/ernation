import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { useRef, useState } from 'react';
import { currentUser } from '../me';
import { useT } from '../i18n';
import type { AnyEditor } from '../editor/actions';
import { useLayoutTick } from './BlockComments';
import { isReactionOnly } from './CommentThread';

// Text reactions (Plan 6 Task 4, F41): "Tepki ekle" on selected text makes a reaction-only thread
// (`{ anchor: 'text', quote, reaction_only: true }`, an empty first comment carrying the
// reaction). Its text is not highlighted; an emoji chip with its count sits at the end of the
// line, past the text column. A click on a chip adds or removes the reader's own reaction (a
// reader below `comment` sees the chips, not a button that does something). No composer.

type Chip = { threadId: string; commentId: string; emoji: string; count: number; mine: boolean };
/** The chips of one line: a row past the text column, as wide as its chips, wrapping before the window's edge (review M3). */
type Line = { top: number; left: number; chips: Chip[] };

const open = (t: ThreadData) => isReactionOnly(t) && !t.resolved && !t.deletedAt;

export function ReactionChips({ editor, body }: { editor: AnyEditor; body: HTMLElement | null }) {
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  const me = currentUser()?.id ?? '';
  const auth = ext.threadStore.auth;
  const reactionThreads = [...threads.values()].filter(open);
  const [lines, setLines] = useState<Line[]>([]);
  const layer = useRef<HTMLDivElement>(null);

  useLayoutTick(
    body,
    () => {
      const view = editor.prosemirrorView;
      const origin = layer.current?.getBoundingClientRect();
      if (!view || !origin) return;
      const byLine = new Map<number, Line>();
      for (const t of reactionThreads) {
        const pos = positions.get(t.id);
        const first = t.comments[0];
        if (!pos || !first || first.reactions.length === 0) continue;
        let top: number;
        let right: number;
        try {
          const end = view.coordsAtPos(Math.min(pos.to, view.state.doc.content.size));
          const block = (view.domAtPos(pos.from).node as Node).parentElement?.closest('.bn-block-content');
          top = end.top;
          right = block ? block.getBoundingClientRect().right : end.right;
        } catch {
          continue;
        }
        const lineTop = Math.round(top - origin.top);
        const line = byLine.get(lineTop) ?? { top: lineTop, left: Math.round(right - origin.left) + 8, chips: [] };
        byLine.set(lineTop, line);
        for (const r of first.reactions) line.chips.push({ threadId: t.id, commentId: first.id, emoji: r.emoji, count: r.userIds.length, mine: r.userIds.includes(me) });
      }
      const next = [...byLine.values()];
      setLines((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [threads, positions],
  );

  const toggle = (c: Chip) => {
    const store = ext.threadStore;
    const args = { threadId: c.threadId, commentId: c.commentId, emoji: c.emoji };
    // A refusal is the store's toast.
    void (c.mine ? store.deleteReaction(args) : store.addReaction(args)).catch(() => undefined);
  };

  // Reaction-only text is not drawn as commented (no highlight, no underline, no selected look).
  // BlockNote 0.57 pin: its comment mark renders `.bn-thread-mark[data-bn-thread-id]` and the
  // selected thread's `.bn-thread-mark-selected`; check both on a BlockNote upgrade (review M7).
  const unmarked = reactionThreads.map((t) => `.ern-editor .bn-thread-mark[data-bn-thread-id="${t.id}"]`).join(',');
  return (
    <>
      {unmarked && <style>{`${unmarked}{background:none;border-bottom:0}${reactionThreads.map((t) => `.ern-editor .bn-thread-mark[data-bn-thread-id="${t.id}"] .bn-thread-mark-selected`).join(',')}{background:none}`}</style>}
      <div ref={layer} className="ern-comment-overlay" data-testid="reaction-chips">
        {lines.map((line) => (
          <div key={line.top} className="ern-reaction-line" style={{ top: line.top, left: line.left, maxWidth: `max(120px, calc(100vw - ${Math.max(0, line.left) + 24}px))` }}>
            {line.chips.map((c) => {
              // A reader below `comment` reads the counts (focusable, aria-disabled) but changes nothing (review M5).
              const allowed = auth.canCreateThread();
              return (
                <button
                  key={`${c.threadId}:${c.emoji}`}
                  type="button"
                  className="ern-reaction-chip"
                  data-testid="reaction-chip"
                  data-thread-id={c.threadId}
                  aria-pressed={c.mine}
                  aria-disabled={allowed ? undefined : true}
                  aria-label={m.comments.reaction(c.emoji, c.count)}
                  title={m.comments.reaction(c.emoji, c.count)}
                  onClick={() => allowed && toggle(c)}
                >
                  <span aria-hidden>{c.emoji}</span>
                  <span aria-hidden>{c.count}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}
