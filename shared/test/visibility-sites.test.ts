import { describe, expect, it } from 'vitest';

// The guard for Plan 5b (R27/F22, R6/F1): a page is seen through its ACL or, for a row, its row
// grant (`r:<row>`). Only `worker/src/acl/acl.ts` may write that rule; every other file asks it
// with `pageSeenSql` / `pageRankInSql` / `rankOnPageSql`. A raw "my ACL set contains the page's
// acl_id" test in any other file sees no row grant, and a granted row would be hidden (or, worse,
// a stale copy of the rule would be forgotten when the rule changes).
const SOURCES = import.meta.glob<string>('../../worker/src/**/*.ts', { query: '?raw', import: 'default', eager: true });

const PATTERNS: Record<string, RegExp> = {
  'acl_id IN (SELECT acl_id FROM': /acl_id IN \(SELECT acl_id FROM/g,
  'x.acl_id = y.acl_id)': /\.acl_id = [a-z]+\.acl_id\)/g,
  'p_acl IN (SELECT': /p_acl IN \(SELECT/g,
  'acl_id = sub.acl': /acl_id = sub\.acl/g,
  '+c.acl_id = p.acl_id OR': /\+c\.acl_id = p\.acl_id OR/g,
  'JOIN (${myAclsSql(': /JOIN \(\$\{myAclsSql\(/g,
  'ON v.acl_id = ': /ON v\.acl_id = /g,
};

type Allowed = { file: string; pattern: keyof typeof PATTERNS; count: number; why: string };

const PERMANENT: Allowed[] = [
  { file: 'pages/tree.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 2, why: 'parentPageSeen (pp.kind <> row) and favorites (fp.kind <> row): non-row pages' },
  { file: 'changes.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 2, why: 'dsNow `dp` and the left entry `lp`: both are database pages' },
  { file: 'users/routes.ts', pattern: 'JOIN (${myAclsSql(', count: 1, why: 'a set of ACL grants, not of pages (D8 adds the r: arm beside it)' },
  { file: 'users/routes.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: '/manage: the c: ACL a guest holds through an acl_grants row; rows come from row_access beside it' },
  { file: 'databases/schema-ops.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'the ACLs of the database rows, to pick the caller\'s entries from their set; the r: arm sits beside it' },
  { file: 'v1/blocks.ts', pattern: 'x.acl_id = y.acl_id)', count: 1, why: 'lists the grants of the page ACL (acl_grants), not a rank lookup' },
];

// The walk shortcuts that stay are gated by `via_acl` (R6/F1): a child inherits its parent's ACL only while
// the parent itself was reached through that ACL, never through a row grant on it.
const VIA_ACL = 'gated by via_acl (F1)';
const WALKS: Allowed[] = [
  { file: 'search/search.ts', pattern: 'acl_id = sub.acl', count: 1, why: VIA_ACL },
  { file: 'search/search.ts', pattern: 'x.acl_id = y.acl_id)', count: 1, why: 'the walk\'s own c: ACLs of the reader (a page with its own ACL; its r: grants are the other arm of `own`)' },
  { file: 'search/search.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'the walk root\'s via flag: reached through its ACL, not a row grant (F1)' },
  { file: 'export/export.ts', pattern: 'acl_id = sub.acl', count: 1, why: VIA_ACL },
  { file: 'export/export.ts', pattern: 'x.acl_id = y.acl_id)', count: 1, why: VIA_ACL },
  { file: 'export/export.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 3, why: 'the walk\'s child test and the roots\' via flags: ACL-only by design, the row grant is not an ACL (F1)' },
  { file: 'export/csv-rows.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 2, why: 'has_pages: a child under the row\'s own ACL (gated by via_acl, F1) or under an ACL the caller holds' },
];

const ALLOWED = [...PERMANENT, ...WALKS];

const files = Object.entries(SOURCES)
  .map(([path, text]) => [path.replace('../../worker/src/', ''), text] as const)
  .filter(([file]) => file !== 'acl/acl.ts');

describe('visibility sites', () => {
  it('reads the worker sources', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some(([f]) => f === 'changes.ts')).toBe(true);
  });

  it('no file outside acl/acl.ts writes the raw ACL-membership rule, beyond the allowlist', () => {
    const found: string[] = [];
    for (const [file, text] of files) {
      for (const [name, re] of Object.entries(PATTERNS)) {
        const n = text.match(re)?.length ?? 0;
        const allowed = ALLOWED.filter((a) => a.file === file && a.pattern === name).reduce((s, a) => s + a.count, 0);
        if (n !== allowed) found.push(`${file}: ${name} x${n} (allowed ${allowed})`);
      }
    }
    // Equal, not at most: a fixed site must leave the allowlist with it.
    expect(found).toEqual([]);
  });

  it('every allowlist entry names a real file', () => {
    const names = new Set(files.map(([f]) => f));
    expect(ALLOWED.filter((a) => !names.has(a.file)).map((a) => a.file)).toEqual([]);
  });
});
