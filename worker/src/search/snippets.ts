import { INACCESSIBLE_PAGE } from '@ernation/shared';
import type { AuthUser } from '../auth/session';
import { visiblePagesStmt } from '../comments/agent';

// Search snippets for agents (Plan 7 Task 6 review F4, P7-R65): a body hit's snippet is plain text cut
// from the page's `content_text`, where a pasted link keeps its address. An agent (MCP, or an access
// token on /api/search) never reads the address or the id of a page it cannot see through a snippet,
// as `fetch` and /v1 never show it: every word holding such an id (dashed or not, any case; an own
// address, a bare id) becomes the "Erişilemeyen sayfa" placeholder. A word cut by the snippet's edge
// that holds a run of id characters is replaced too, since what it named cannot be checked. An id
// of no page reads like a hidden one (hidden == missing). One D1 call, only when a snippet holds an id.

const ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
/** A run of id characters long enough to be a piece of one (an edge word cut through an id). */
const PIECE = /\/p\/|[0-9a-f]{8,}|[0-9a-f]{4}-[0-9a-f]{4}/i;

const dashed = (raw: string) => {
  const h = raw.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

type Hit = { snippet?: string | null };

/** `json` (searchPages' 'mcp' or 'rest' answer) with every snippet masked for `me` (see the header). */
export async function maskSnippets(db: D1Database, me: AuthUser, json: string, lang: 'tr' | 'en' = 'tr'): Promise<string> {
  if (!json.includes('"snippet":"')) return json;
  const answer = JSON.parse(json) as { results: Hit[] };
  const ids = new Set<string>();
  for (const r of answer.results) for (const m of r.snippet?.matchAll(ID) ?? []) ids.add(dashed(m[0]));
  const seen = new Set<string>();
  if (ids.size > 0) for (const row of (await visiblePagesStmt(db, me, [...ids]).all<{ id: string }>()).results) seen.add(row.id);
  const placeholder = INACCESSIBLE_PAGE[lang];
  let changed = false;
  for (const r of answer.results) {
    if (typeof r.snippet !== 'string' || r.snippet === '') continue;
    const words = r.snippet.split(/(\s+)/);
    const last = words.length - 1;
    const out = words.map((w, i) => {
      if (/^\s*$/.test(w)) return w;
      const found = [...w.matchAll(ID)].map((m) => dashed(m[0]));
      if (found.some((id) => !seen.has(id))) return placeholder;
      // A word at either edge may be the cut-off end of an address or id.
      if ((i === 0 || i === last) && found.length === 0 && PIECE.test(w)) return placeholder;
      return w;
    });
    const masked = out.join('');
    if (masked !== r.snippet) {
      r.snippet = masked;
      changed = true;
    }
  }
  return changed ? JSON.stringify(answer) : json;
}
