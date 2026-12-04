// Ids and links as Notion clients and the AI skill write them (Plan 7 Task 2). parseRef only
// parses: the Worker's one resolver (`resolveIds` + `addressesStmt`) turns them into pages and
// databases the caller can see (P7-R14/F7).
import { ROW_ADDRESS } from '../database/schema';
import { UUID_PART } from './util';

export type ParsedRef = { kind: 'id'; id: string } | { kind: 'unique'; ref: string };

const HEX32 = '[0-9a-f]{32}';
const DASHED = UUID_PART;
const UUID = new RegExp(`^(?:${HEX32}|${DASHED})$`, 'i');
const COLLECTION = new RegExp(`^collection://(${HEX32}|${DASHED})$`, 'i');
/** notion.so and <workspace>.notion.site page links: the id ends the last path segment (`Title-<32 hex>`). */
const NOTION_LINK = new RegExp(`^https://(?:www\\.)?notion\\.so/(?:[^?#]*[/-])?(${HEX32})(?:[?#].*)?$|^https://[a-z0-9-]+\\.notion\\.site/(?:[^?#]*[/-])?(${HEX32})(?:[?#].*)?$`, 'i');
/** A notion.so peek link's page (`…/<database>?v=<view>&p=<page>`): the page, not the database the path names. */
const PEEK = new RegExp(`[?&]p=(${HEX32})(?:[&#]|$)`, 'i');
/** An ErNation page link of any origin. */
const PAGE_LINK = new RegExp(`^https?://[^/?#\\s]+/p/(${DASHED})/?(?:[?#].*)?$`, 'i');
/** `PREFIX-n`, as worker/src/databases/address.ts reads a row address (any-case prefix, hyphens inside it). */
const UNIQUE = ROW_ADDRESS;

/** A UUID's 32 hex digits, lower-case and dashed 8-4-4-4-12. */
function dashed(id: string): string {
  const hex = id.replace(/-/g, '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * An id written as a UUID (dashed or not, any version and case), `collection://<uuid>`, a
 * notion.so or notion.site link (a peek link's `p=` page first), or an ErNation `/p/<uuid>` link → `{ kind: 'id', id }` (lower-case,
 * dashed); `PREFIX-n` → `{ kind: 'unique', ref }` (prefix upper-cased, number without leading
 * zeros); anything else → null.
 */
export function parseRef(input: string): ParsedRef | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (UUID.test(s)) return { kind: 'id', id: dashed(s) };
  const m = COLLECTION.exec(s) ?? PAGE_LINK.exec(s);
  if (m) return { kind: 'id', id: dashed(m[1]!) };
  const n = NOTION_LINK.exec(s);
  if (n) return { kind: 'id', id: dashed(PEEK.exec(s)?.[1] ?? (n[1] ?? n[2])!) };
  const u = UNIQUE.exec(s);
  if (u) return { kind: 'unique', ref: `${u[1]!.toUpperCase()}-${Number(u[2])}` };
  return null;
}

/** The lower-case dashed id of a UUID written with or without dashes; null for anything else. */
export function uuidOf(v: unknown): string | null {
  return typeof v === 'string' && UUID.test(v) ? dashed(v) : null;
}

// Addresses of this workspace (P7-R12/F5, P7-R52). A link is resolved as a browser on one of the
// workspace's screens would resolve it (relative, protocol-relative, dot segments, backslashes,
// surrounding spaces, percent-escapes, either scheme), so every spelling of an address of the same
// page is one page: the reads that hide it and the writes that refuse it agree. A relative path is
// read from both a page (`/p/<id>`) and the root, since the app shows text on either. Ids may be
// dashed or 32 hex digits (the router and parseRef take both); a host may end in a dot (DNS's root).
const ID_PART = `${UUID_PART}|${HEX32}`;
const OWN_PAGE_PATH = new RegExp(`^/p/(${ID_PART})(?:/|$)`, 'i');
const OWN_FILE_PATH = new RegExp(`^/api/files/(${ID_PART})/(${ID_PART})$`, 'i');
/** A host without DNS's trailing root dot (`name.` and `name` are one host). */
const bareHost = (host: string) => host.replace(/\.(?=:\d+$|$)/, '');

/** The workspace's host (`name[:port]`) from its origin; null when the origin is not an http(s) address (writes then fail closed). */
export function workspaceHost(origin: string): string | null {
  try {
    const u = new URL(origin);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.host !== '' ? u.host : null;
  } catch {
    return null;
  }
}

/**
 * `href` resolved from a screen of the workspace at `origin` (a page, `/p/_`, unless `from` says
 * otherwise), when it lands on the workspace's own host (any scheme); else null.
 */
export function ownAddress(href: string, origin: string, from = '/p/_'): URL | null {
  const host = workspaceHost(origin);
  if (typeof href !== 'string') return null;
  // Without a usable origin only relative addresses are known to be the workspace's.
  const base = host === null ? 'https://workspace.invalid' : new URL(origin).origin;
  let u: URL;
  try {
    u = new URL(href, `${base}${from}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (bareHost(u.host) !== bareHost(host ?? 'workspace.invalid')) return null;
  return u;
}

function decodedPath(u: URL): string {
  try {
    return decodeURIComponent(u.pathname);
  } catch {
    return u.pathname;
  }
}

/** `href` resolved from a page or from the root, where `path` matches its decoded path: the captured ids (dashed, lower-case) and the address. */
function ownMatch(href: string, origin: string, path: RegExp): { id: string; ids: string[]; url: URL } | null {
  for (const from of ['/p/_', '/_']) {
    const url = ownAddress(href, origin, from);
    const m = url ? path.exec(decodedPath(url)) : null;
    if (url && m) {
      const ids = m.slice(1).map((x) => uuidOf(x)!);
      return { id: ids[0]!, ids, url };
    }
  }
  return null;
}

/** The page of this workspace a link names (`/p/<id>` however it is spelled, relative or on the workspace's host); null for anything else. */
export const pageOfHref = (href: string, origin: string): string | null => ownMatch(href, origin, OWN_PAGE_PATH)?.id ?? null;

/** The page an uploaded file of this workspace belongs to (`/api/files/<page>/<file>`, however spelled); null for anything else. */
export const filePageOfHref = (href: string, origin: string): string | null => ownMatch(href, origin, OWN_FILE_PATH)?.id ?? null;

/**
 * A page or file address of this workspace, however spelled, in the form the app stores it: a
 * page as `/p/<id>` with its query and anchor, a file as `/api/files/<page>/<file>`; null for
 * any other address.
 */
export function ownPathOf(href: string, origin: string): string | null {
  const page = ownMatch(href, origin, OWN_PAGE_PATH);
  if (page) return `/p/${page.id}${page.url.search}${page.url.hash}`;
  const file = ownMatch(href, origin, OWN_FILE_PATH);
  return file ? `/api/files/${file.ids[0]}/${file.ids[1]}` : null;
}

/** Query parameters whose ids name no page: `v`, a database view the address shows (Plan 5). */
const NOT_PAGE_PARAMS: ReadonlySet<string> = new Set(['v']);

/**
 * Every page or row of this workspace an address names, however spelled: a page (`/p/<id>`), the
 * page an uploaded file belongs to (`/api/files/<page>/…`), a peeked row (`?peek=<row>`, the
 * address the app shows while a row is open over its database) and any other id in its query
 * (P7-R71: every id a link carries counts), except a view's (`?v=`). A reader must see all of them
 * for the address to be shown or written (P7-R12/F5, P7-R52).
 */
export function refsOfHref(href: string, origin: string): string[] {
  const out = new Set<string>();
  for (const from of ['/p/_', '/_']) {
    const url = ownAddress(href, origin, from);
    if (!url) continue;
    const path = decodedPath(url);
    const page = OWN_PAGE_PATH.exec(path)?.[1];
    const file = OWN_FILE_PATH.exec(path)?.[1];
    const query = [...url.searchParams].filter(([k]) => !NOT_PAGE_PARAMS.has(k)).map(([, v]) => v);
    for (const id of [page, file, ...query]) {
      const u = uuidOf(id);
      if (u) out.add(u);
    }
  }
  return [...out];
}

/** Whether an address names a page or row (refsOfHref) the reader cannot see. */
export const unseenHref = (href: string, origin: string, visible: (id: string) => boolean): boolean => refsOfHref(href, origin).some((id) => !visible(id));

/**
 * A media block's address while it names a staged upload (`{ type: 'file_upload', file_upload: { id } }`
 * in Notion's block input, P7-R39/F32): `file_upload:<id>`. The block converter writes it; the Worker
 * attaches the upload to the page and puts the file's own address in its place before the write
 * (worker/src/v1/file-uploads.ts `resolveBlockUploads`), so no block is ever stored with one.
 */
export const fileUploadAddress = (id: string): string => `file_upload:${id}`;

/** The upload id of a `file_upload:<id>` address (fileUploadAddress), lower-case; null for anything else. */
export function uploadOfAddress(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('file_upload:')) return null;
  return uuidOf(url.slice('file_upload:'.length));
}
