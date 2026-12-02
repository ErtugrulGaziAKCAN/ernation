// File and folder names for an export: safe on Windows, macOS and Linux, and unique per folder.

const ILLEGAL = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;
const EDGES = /^[\s.]+|[\s.]+$/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_CHARS = 100;

function clean(title: string): string {
  let s = title.replace(ILLEGAL, '').replace(EDGES, '');
  const chars = [...s];
  if (chars.length > MAX_CHARS) s = chars.slice(0, MAX_CHARS).join('').replace(EDGES, '');
  return s;
}

function unique(stem: string, ext: string, used: Set<string>): string {
  let name = stem + ext;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} ${n}${ext}`;
  used.add(name.toLowerCase());
  return name;
}

/**
 * A name for `title`: without `/ \ : * ? " < > |` and control characters, spaces and dots trimmed,
 * at most 100 characters, `_` after a Windows reserved name (CON, PRN, AUX, NUL, COM1–9, LPT1–9),
 * and " 2", " 3"… after a name `used` already holds, ignoring case; empty → `untitled`. The name is
 * added to `used`.
 */
export function safeName(title: string, used: Set<string>, untitled: string): string {
  let s = clean(title) || clean(untitled) || '_';
  if (RESERVED.test(s.split('.')[0]!)) s = s.replace(/^[^.]*/, (stem) => stem + '_');
  return unique(s, '', used);
}

/** As `safeName`, for a file name: a short extension stays at the end ("foto 2.png"). */
export function safeFileName(name: string, used: Set<string>, untitled: string): string {
  const s = clean(name) || clean(untitled) || '_';
  const m = /^(.+?)(\.[A-Za-z0-9]{1,10})$/.exec(s);
  let stem = m ? m[1]! : s;
  const ext = m ? m[2]! : '';
  if (RESERVED.test(stem.split('.')[0]!)) stem = stem.replace(/^[^.]*/, (x) => x + '_');
  return unique(stem, ext, used);
}
