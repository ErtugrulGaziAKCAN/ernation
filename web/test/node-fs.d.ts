// The tests read files straight from disk; no @types/node needed for these few calls.
declare module 'node:fs' {
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
  export function readFileSync(path: URL | string): Uint8Array;
  export function readdirSync(path: URL | string, options: { recursive: true }): string[];
  export function existsSync(path: URL | string): boolean;
}
