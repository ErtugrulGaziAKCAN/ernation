// The tests read theme.css straight from disk; no @types/node needed for that one call.
declare module 'node:fs' {
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
}
