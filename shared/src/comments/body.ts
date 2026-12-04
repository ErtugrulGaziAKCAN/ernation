// Comment bodies: untrusted BlockNote JSON from the REST API, checked before the room stores it.
import { stripRefTitles } from '../blocks/ref-titles';
import { parseBlocks } from '../blocks/validate';
import { blocksToSearchText } from '../blocks/text';
import type { Block, InlineContent } from '../blocks/types';
import { MAX_COMMENT_BODY_BYTES, MAX_COMMENT_CHARS } from './types';

/** The block types of the comment editor's schema (BlockNote's comment editor: text, lists, attachments). */
const COMMENT_BLOCKS = new Set(['paragraph', 'bulletListItem', 'numberedListItem', 'image', 'file']);
/** Attachments are URLs: an uploaded file of the app, or a web address. */
const ATTACHMENT_URL = /^(?:\/api\/files\/|https?:\/\/)/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type CommentBodyResult =
  | { ok: true; blocks: Block[]; text: string; mentions: string[] }
  | { ok: false; code: 'invalid_comment' | 'comment_too_large'; params?: { max: number } };

const INVALID = { ok: false, code: 'invalid_comment' } as const;
const TOO_LARGE = { ok: false, code: 'comment_too_large', params: { max: MAX_COMMENT_CHARS } } as const;

/** Inline content the comment schema allows (styled text, links, mentions), collecting user mentions. */
function inlineOk(items: InlineContent[], mentions: Set<string>): boolean {
  for (const i of items) {
    if (i.type === 'inlineEquation') return false;
    if (i.type === 'mention' && i.props.kind === 'user') {
      if (!UUID.test(i.props.id)) return false;
      mentions.add(i.props.id);
    }
  }
  return true;
}

/**
 * A comment body: at most MAX_COMMENT_BODY_BYTES of JSON (measured before it is read, and again as
 * stored, with the ids and default props parsing adds) and
 * MAX_COMMENT_CHARS characters of text; paragraph, list item, image and file blocks with styled
 * text, link and mention content. `text` is its `blocksToSearchText` (F1: no page-reference
 * labels), `mentions` the user ids it mentions, in order, once each. Whether those people may be
 * mentioned by the writer is checked by the room. An empty body (no text, no attachment) passes
 * only with `allowEmpty` (a reaction-only thread's first comment).
 */
export function validateCommentBody(input: unknown, opts: { allowEmpty: boolean }): CommentBodyResult {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    return INVALID;
  }
  if (json === undefined) return INVALID;
  if (new TextEncoder().encode(json).byteLength > MAX_COMMENT_BODY_BYTES) return TOO_LARGE;
  const parsed = parseBlocks(input);
  if (parsed === null) return INVALID;
  // A page mention keeps its page's id only (P5b-R45): comment bodies sit in the page's shared Yjs document.
  const blocks = stripRefTitles(parsed);
  // What is stored: parsing adds ids, default props and children, so bare blocks grow several-fold.
  if (new TextEncoder().encode(JSON.stringify(blocks)).byteLength > MAX_COMMENT_BODY_BYTES) return TOO_LARGE;
  const mentions = new Set<string>();
  let attachments = 0;
  const stack = [...blocks];
  while (stack.length > 0) {
    const b = stack.pop()!;
    if (!COMMENT_BLOCKS.has(b.type)) return INVALID;
    if (b.type === 'image' || b.type === 'file') {
      if (!ATTACHMENT_URL.test(String(b.props.url))) return INVALID;
      attachments++;
    }
    if (Array.isArray(b.content) && !inlineOk(b.content, mentions)) return INVALID;
    stack.push(...b.children);
  }
  const text = blocksToSearchText(blocks);
  if (Array.from(text).length > MAX_COMMENT_CHARS) return TOO_LARGE;
  if (!opts.allowEmpty && attachments === 0 && text.trim() === '' && mentions.size === 0) return INVALID;
  // Mentions in document order (the stack walks blocks backwards).
  return { ok: true, blocks, text, mentions: orderedMentions(blocks, mentions) };
}

function orderedMentions(blocks: Block[], found: Set<string>): string[] {
  if (found.size < 2) return [...found];
  const out: string[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (Array.isArray(b.content)) {
        for (const i of b.content) if (i.type === 'mention' && i.props.kind === 'user' && !out.includes(i.props.id)) out.push(i.props.id);
      }
      walk(b.children);
    }
  };
  walk(blocks);
  return out;
}

/** A reaction: exactly one emoji grapheme of at most 16 UTF-16 units (the avatar rule's emoji test). */
export function isReactionEmoji(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 16) return false;
  if ([...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(v)].length !== 1) return false;
  return /^[\p{Extended_Pictographic}\p{Emoji_Component}‍️⃣]+$/u.test(v) && /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(v);
}
