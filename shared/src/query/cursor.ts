/**
 * A query page cursor (P4-R33): base64url JSON of the database, the offset after the rows sent and
 * the version they were read at. The Workspace DO makes and reads it; the web store makes one after
 * a live re-read (the next page starts after every row loaded). One encoding for both sides.
 */
export function encodeCursor(db: string, offset: number, version: number): string {
  return btoa(JSON.stringify({ d: db, o: offset, v: version })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
