// A property rename rewritten into formula text: only the name literals of `prop("…")` calls
// whose row belongs to the renamed property's database change; spacing, comments and every
// other character stay as typed.
import { check } from './check';
import { parse } from './parser';
import { defaultRegistry, type Registry, type TypeEnv } from './types';

/** `name` as a formula text literal. */
const quote = (name: string) => `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

/**
 * `src` with `prop("from")` → `prop("to")` wherever the call reads a row of `rename.db` (the
 * formula's own row, or a page of that database through a relation). `env` must still hold the
 * schemas from before the rename. Text that does not parse comes back unchanged. The check is
 * lenient, so a formula that already has an error (a retyped or deleted property, an unknown
 * function) still gets every call it can place renamed.
 */
export function renameInFormula(
  src: string,
  env: TypeEnv,
  rename: { db: string; from: string; to: string },
  registry: Registry = defaultRegistry,
): string {
  const parsed = parse(src);
  if (!parsed.ok) return src;
  const spans: { start: number; end: number }[] = [];
  check(parsed.node, env, registry, {
    lenient: true,
    seen: (nameNode, db) => {
      if (db === rename.db && nameNode.k === 'str' && nameNode.v === rename.from) spans.push({ start: nameNode.start, end: nameNode.end });
    },
  });
  let out = src;
  for (const s of spans.sort((a, b) => b.start - a.start)) out = out.slice(0, s.start) + quote(rename.to) + out.slice(s.end);
  return out;
}
