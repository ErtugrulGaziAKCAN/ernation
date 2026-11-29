import { tr } from './i18n/tr';

// The web app's only door to the Worker: /auth/* and /api/*. Every error the
// server sends is JSON {"error": "<Turkish>"}; that text is what users see.

export type Role = 'owner' | 'membership_admin' | 'member' | 'guest';
export type User = { id: string; email: string; name: string; role: Role };
export type Level = 'none' | 'view' | 'comment' | 'edit_content' | 'edit' | 'full';

export type Teamspace = { id: string; name: string; icon: string | null; access: 'open' | 'closed' | 'private'; role: string | null };
export type TreePage = {
  id: string;
  parent_id: string | null;
  parent_kind: 'teamspace' | 'private' | 'page' | 'database' | null;
  kind: 'page' | 'database' | 'row';
  title: string;
  icon: string | null;
  position: string;
  space_kind: 'teamspace' | 'private';
  space_id: string | null;
  level: Level;
};
/** GET /api/tree, with the change log's epoch and seq it was read at (R15). */
export type Tree = { teamspaces: Teamspace[]; pages: TreePage[]; favorites: string[]; shared: string[]; epoch: string; seq: number };
export type PageFull = TreePage & { cover: string | null; locked: boolean };
export type TrashPage = Omit<TreePage, 'position' | 'level'> & { trashed_at: number };
export type Changes = { epoch: string; seq: number; more: boolean; changes: { seq: number; page_id: string; kind: string }[] };
export type ParentRef = { kind: 'teamspace' | 'private' | 'page'; id: string };
/** undefined: at the end; null: first; an id: right after that sibling. */
export type After = string | null | undefined;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Called on every 401 from /api (the session ended): the app shows the sign-in page. */
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, tr.offline);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // an empty or non-JSON body: only the status speaks
  }
  if (!res.ok) {
    if (res.status === 401 && path.startsWith('/api/')) onUnauthorized();
    const msg = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : tr.unexpected;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  me: () => request<{ user: User }>('GET', '/auth/me').then((r) => r.user),
  salt: (email: string) => request<{ salt: string }>('GET', `/auth/salt?email=${encodeURIComponent(email)}`).then((r) => r.salt),
  login: (email: string, key: string) => request<{ user: User }>('POST', '/auth/login', { email, key }).then((r) => r.user),
  join: (token: string, name: string, key: string, salt: string) =>
    request<{ user: User }>('POST', '/auth/join', { token, name, key, salt }).then((r) => r.user),
  logout: () => request<{ ok: true }>('POST', '/auth/logout', {}),
  googleStart: (next: string) => `/auth/google/start?next=${encodeURIComponent(next)}`,

  tree: () => request<Tree>('GET', '/api/tree'),
  changes: (since: number) => request<Changes>('GET', `/api/changes?since=${since}`),
  createPage: (parent: ParentRef, opts: { title?: string; icon?: string; after?: After } = {}) =>
    request<{ page: PageFull }>('POST', '/api/pages', { parent, ...opts }).then((r) => r.page),
  patchPage: (id: string, fields: { title?: string; icon?: string | null; cover?: string | null }) =>
    request<{ page: PageFull }>('PATCH', `/api/pages/${id}`, fields).then((r) => r.page),
  movePage: (id: string, parent: ParentRef, after?: After) =>
    request<{ page: PageFull }>('POST', `/api/pages/${id}/move`, after === undefined ? { parent } : { parent, after }).then((r) => r.page),
  trashPage: (id: string) => request<unknown>('DELETE', `/api/pages/${id}`),
  restorePage: (id: string) => request<unknown>('POST', `/api/pages/${id}/restore`, {}),
  trash: () => request<{ pages: TrashPage[] }>('GET', '/api/trash').then((r) => r.pages),
  favorite: (id: string, after?: After) => request<{ ok: true }>('PUT', `/api/favorites/${id}`, after === undefined ? {} : { after }),
  unfavorite: (id: string) => request<{ ok: true }>('DELETE', `/api/favorites/${id}`),
};
