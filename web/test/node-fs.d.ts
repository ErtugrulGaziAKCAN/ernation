// The tests read files straight from disk; no @types/node needed for these few calls.
declare module 'node:fs' {
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
  export function readFileSync(path: URL | string): Uint8Array;
  export function readdirSync(path: URL | string, options: { recursive: true }): string[];
  export function existsSync(path: URL | string): boolean;
}

// first-load-size.test.ts builds the bundle into a temporary folder.
declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options: { recursive: true; force: true }): void;
  export function statSync(path: string): { size: number };
}
declare module 'node:os' {
  export function tmpdir(): string;
}
declare module 'node:child_process' {
  export function execFileSync(file: string, args: string[], options: { cwd: string; stdio: 'pipe'; timeout: number; env: Record<string, string | undefined> }): Uint8Array;
}
declare const process: { execPath: string; env: Record<string, string | undefined> };
