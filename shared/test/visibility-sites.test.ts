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

// Fixed by Task 6 (and `v1/blocks.ts` by Task 7): each entry is deleted with its site.
const FIXED_BY_TASK_6: Allowed[] = [
  { file: 'search/search.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'Task 6' },
  { file: 'search/search.ts', pattern: 'x.acl_id = y.acl_id)', count: 1, why: 'Task 6' },
  { file: 'search/search.ts', pattern: 'acl_id = sub.acl', count: 1, why: 'Task 6' },
  { file: 'inbox/inbox.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 2, why: 'Task 6' },
  { file: 'inbox/inbox.ts', pattern: 'p_acl IN (SELECT', count: 2, why: 'Task 6' },
  { file: 'pages/backlinks.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'Task 6' },
  { file: 'export/export.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 4, why: 'Task 6' },
  { file: 'export/export.ts', pattern: 'acl_id = sub.acl', count: 1, why: 'Task 6: the same-ACL shortcut in the walk (F1)' },
  { file: 'export/csv-rows.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'Task 6' },
  { file: 'export/csv-rows.ts', pattern: '+c.acl_id = p.acl_id OR', count: 1, why: 'Task 6' },
  { file: 'comments/agent.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 2, why: 'Task 6' },
  { file: 'mcp/tools.ts', pattern: 'acl_id IN (SELECT acl_id FROM', count: 1, why: 'Task 6' },
  { file: 'mcp/tools.ts', pattern: 'x.acl_id = y.acl_id)', count: 1, why: 'Task 6' },
];

const ALLOWED = [...PERMANENT, ...FIXED_BY_TASK_6];
const TASK_6_FILES = new Set(FIXED_BY_TASK_6.map((a) => a.file));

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

  it('the temporary block holds only the Task 6 sites', () => {
    expect([...TASK_6_FILES].sort()).toEqual(
      ['comments/agent.ts', 'export/csv-rows.ts', 'export/export.ts', 'inbox/inbox.ts', 'mcp/tools.ts', 'pages/backlinks.ts', 'search/search.ts'],
    );
  });
});
