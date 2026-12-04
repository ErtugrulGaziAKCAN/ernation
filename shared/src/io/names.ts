// File and folder names for an export: safe on Windows, macOS and Linux, and unique per folder.

const ILLEGAL = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;
const EDGES = /^[\s.]+|[\s.]+$/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i;
const MAX_CHARS = 100;

/** NFC (an NFD and an NFC "Şirket" are one file on APFS and Windows), without illegal characters, trimmed, at most `max` characters. */
function clean(title: string, max: number): string {
  let s = title.normalize('NFC').replace(ILLEGAL, '').replace(EDGES, '');
  const chars = [...s];
  if (chars.length > max) s = chars.slice(0, max).join('').replace(EDGES, '');
  return s;
}

/** Windows takes `CON`, `con.txt` and `CON .txt` alike: the part before the first dot, its trailing spaces and dots dropped. */
const reserved = (s: string) => RESERVED.test(s.split('.')[0]!.replace(/[ .]+$/, ''));

/**
 * The key two names collide under on macOS and Windows: NFC, then a case fold that also folds the
 * Turkish dotted and dotless i (ı, I, i, İ all to `i`; NTFS's upcase table maps ı to I), so "Işık"
 * and "ışık" are one file (Plan 9 Task 7 review F14). Sets of used names hold these keys.
 */
export function nameKey(name: string): string {
  return name.normalize('NFC').replace(/[İIı]/g, 'i').toLowerCase();
}

function unique(stem: string, ext: string, used: Set<string>): string {
  let name = stem + ext;
  for (let n = 2; used.has(nameKey(name)); n++) name = `${stem} ${n}${ext}`;
  used.add(nameKey(name));
  return name;
}

/**
 * A name for `title`: without `/ \ : * ? " < > |` and control characters, spaces and dots trimmed,
 * in NFC, at most `max` (100) characters, `_` after a Windows reserved name (CON, PRN, AUX, NUL, COM1–9,
 * LPT1–9, CONIN$, CONOUT$; also before an extension or trailing spaces),
 * and " 2", " 3"… after a name `used` already holds, ignoring case (`nameKey`); empty → `untitled`. The name is
 * added to `used`.
 */
export function safeName(title: string, used: Set<string>, untitled: string, max = MAX_CHARS): string {
  let s = clean(title, max) || clean(untitled, max) || '_';
  if (reserved(s)) s = s.replace(/^[^.]*/, (stem) => stem.replace(/[ .]+$/, '') + '_');
  return unique(s, '', used);
}

/** As `safeName`, for a file name: a short extension stays at the end ("foto 2.png"). */
export function safeFileName(name: string, used: Set<string>, untitled: string, max = MAX_CHARS): string {
  // The extension is kept whole; the stem is cut to what is left of `max`.
  const whole = clean(name, Number.MAX_SAFE_INTEGER) || clean(untitled, Number.MAX_SAFE_INTEGER) || '_';
  const m = /^(.+?)(\.[A-Za-z0-9]{1,10})$/.exec(whole);
  const ext = m ? m[2]! : '';
  let stem = clean(m ? m[1]! : whole, Math.max(1, max - ext.length)) || '_';
  if (reserved(stem)) stem = stem.replace(/^[^.]*/, (x) => x.replace(/[ .]+$/, '') + '_');
  return unique(stem, ext, used);
}
