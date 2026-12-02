/**
 * A query page cursor (P4-R33): base64url JSON (UTF-8) of the database, the offset after the rows
 * sent and the version they were read at. The Workspace DO makes and reads it; the web store makes
 * one after a live re-read (the next page starts after every row loaded). One encoding for both
 * sides. `group` (Plan 5 F23): a board column's cursor, `g` the group key its offset counts in;
 * the DO refuses it for another group (`invalid_cursor`).
 */
export function encodeCursor(db: string, offset: number, version: number, group?: string): string {
  const c = group === undefined ? { d: db, o: offset, v: version } : { d: db, o: offset, v: version, g: group };
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(c))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The JSON a cursor holds (`encodeCursor`), or undefined when it is no base64url UTF-8 JSON. */
export function cursorJson(raw: string): unknown {
  try {
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch {
    return undefined;
  }
}
