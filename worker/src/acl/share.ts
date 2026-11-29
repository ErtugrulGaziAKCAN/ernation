import { effectiveLevel, isLevel, type Level } from '@ernation/shared';
import { fail, normalizeEmail } from '../auth/http';
import { createInvite, inviteUrl, PAGE_LEVELS } from '../auth/invites';
import type { AuthUser } from '../auth/session';
import { checkLevel, customizeSql, OWN_ACL, pageAccess, UUID, type Grant, type PageAccess, type PageInfo } from './acl';

// Sharing (spec §7 "Devralma"): the first change on an inheriting page copies
// the grants it inherits to c:<page>, marks it perm_custom and moves it and its
// inheriting descendants to c:<page>, all in the batch that makes the change
// (customizeSql in acl.ts).

export const PRIVATE_NOT_SHAREABLE = 'Özel bölümdeki sayfa paylaşılamaz; önce bir teamspace’e taşıyın.';
const SHARE_CONFLICT = 'Sayfanın izinleri aynı anda değişti; yeniden deneyin.';
const INVALID_PRINCIPAL = 'Geçersiz kişi.';
const INVALID_LEVEL = 'Geçersiz izin seviyesi.';

type Inherited = { kind: 'teamspace' | 'page' | 'private'; id: string; name: string | null } | null;

function inheritedFrom(page: PageInfo): Inherited {
  if (page.perm_custom) return null;
  if (page.space_kind === 'private') return { kind: 'private', id: page.space_id, name: null };
  if (page.acl_id.startsWith('c:') && page.src_id) return { kind: 'page', id: page.src_id, name: page.src_title };
  return { kind: 'teamspace', id: page.space_id, name: page.ts_name };
}

/** GET …/share: everyone who can see the page sees how it inherits; only `full` sees others' grants. One D1 round trip. */
export async function shareState(db: D1Database, me: AuthUser, pageId: string) {
  const access = checkLevel((await pageAccess(db, me, pageId)).access, 'view');
  const { page, grants, principals, level } = access;
  // Below full, only the grants that give the caller access (their own way in).
  const mine = (g: Grant) => g.level !== 'none' && principals.includes(g.principal);
  const shown = (level === 'full' ? grants : grants.filter(mine)).map((g) =>
    page.space_kind === 'private' ? { ...g, name: me.name } : g,
  );
  return { custom: page.perm_custom === 1, inherited_from: inheritedFrom(page), grants: shown };
}

/** The page shared by a caller with `full`: 404 / 403 by level, 409 for a private page. */
function requireShareable(access: PageAccess | null): PageAccess {
  const a = checkLevel(access, 'full');
  if (a.page.space_kind === 'private') fail(409, PRIVATE_NOT_SHAREABLE);
  return a;
}

/** /auth/invite with a page: the inviter needs `full` on it (404 / 403 / 409 as in sharing). */
export async function requireInviteablePage(db: D1Database, me: AuthUser, pageId: string) {
  requireShareable((await pageAccess(db, me, pageId)).access);
}

/**
 * Apply one grant change on c:<page>, customizing the page first when it still
 * inherits, and refuse a change that would take the caller's own `full` away.
 */
async function applyChange(db: D1Database, access: PageAccess, change: { principal: string; level: Level | null }) {
  const { page, grants, principals } = access;
  const next = grants.filter((g) => g.principal !== change.principal);
  if (change.level) next.push({ principal: change.principal, level: change.level, name: null });
  if (effectiveLevel(next, principals) !== 'full') fail(409, 'Kendi tam erişiminizi kaldıramazsınız.');

  const stmts: D1PreparedStatement[] = [];
  if (!page.perm_custom) {
    // Only while the page still has the ACL this request read.
    for (const sql of customizeSql(`(SELECT acl_id FROM pages WHERE id = ?1) = ?2`)) stmts.push(db.prepare(sql).bind(page.id, page.acl_id));
  }
  stmts.push(
    change.level
      ? db.prepare(
          `INSERT INTO acl_grants (acl_id, principal, level) SELECT 'c:' || ?1, ?2, ?3 WHERE ${OWN_ACL}
           ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`,
        ).bind(page.id, change.principal, change.level)
      : db.prepare(`DELETE FROM acl_grants WHERE acl_id = 'c:' || ?1 AND principal = ?2 AND ${OWN_ACL}`).bind(page.id, change.principal),
  );
  const results = await db.batch(stmts);
  if (results.at(-1)?.meta.changes !== 1) fail(409, SHARE_CONFLICT);
}

/**
 * PUT …/share {principal, level}: principal is `u:<id>`, `w`, `tm:`/`to:` of
 * the page's teamspace, or an email. An email with an account means that
 * user; an unknown one gets a guest invite tied to this page and level.
 */
export async function putShare(db: D1Database, me: AuthUser, pageId: string, body: Record<string, unknown>, origin: string) {
  const level = isLevel(body.level) ? body.level : fail(400, INVALID_LEVEL);
  const raw = typeof body.principal === 'string' ? body.principal.trim() : fail(400, INVALID_PRINCIPAL);
  const email = raw.includes('@') ? normalizeEmail(raw) ?? fail(400, 'Geçerli bir e-posta adresi yazın.') : null;
  const userId = raw.startsWith('u:') ? raw.slice(2) : null;
  if (userId !== null && !UUID.test(userId)) fail(400, INVALID_PRINCIPAL);

  const lookup = email
    ? db.prepare('SELECT id FROM users WHERE email = ?').bind(email)
    : db.prepare('SELECT id FROM users WHERE id = ?').bind(userId ?? '');
  const { access, extra } = await pageAccess(db, me, pageId, [lookup]);
  const shareable = requireShareable(access);
  const { page } = shareable;
  const found = extra[0]?.results[0] as { id: string } | undefined;

  let principal: string;
  if (email && !found) {
    // A new guest, invited to this page (spec §7). Members invite guests here; guests do not.
    if (me.role === 'guest') fail(403, 'Misafirler yeni misafir davet edemez.');
    if (me.via === 'token') fail(403, 'Davet bağlantısı için oturum açın.');
    if (level === 'none') fail(400, INVALID_LEVEL);
    const token = await createInvite(db, { email, role: 'guest', pageId: page.id, level: level as (typeof PAGE_LEVELS)[number], createdBy: me.id }, 'invite');
    if (!token) fail(409, 'Bu e-postayla kayıtlı bir hesap zaten var; yeniden deneyin.');
    return { url: inviteUrl(origin, token) };
  }
  if (email || userId) {
    if (!found) fail(400, INVALID_PRINCIPAL);
    principal = `u:${found.id}`;
  } else if (raw === 'w' || raw === `tm:${page.space_id}` || raw === `to:${page.space_id}`) {
    if (me.role === 'guest') fail(403, 'Misafirler yalnız kişilerle paylaşabilir.');
    principal = raw;
  } else {
    fail(400, INVALID_PRINCIPAL);
  }
  // Everyone in the workspace gets in only through an open teamspace.
  if (principal === 'w' && level !== 'none' && page.ts_access !== 'open') fail(400, 'Kapalı ve özel teamspace sayfaları herkesle paylaşılamaz.');
  await applyChange(db, shareable, { principal, level });
  return { ok: true };
}

/** DELETE …/share/:principal. */
export async function deleteShare(db: D1Database, me: AuthUser, pageId: string, principal: string) {
  const shareable = requireShareable((await pageAccess(db, me, pageId)).access);
  if (!shareable.grants.some((g: Grant) => g.principal === principal)) fail(404, 'Bu sayfada böyle bir izin yok.');
  await applyChange(db, shareable, { principal, level: null });
  return { ok: true };
}

/** POST …/share/reset: back to inheriting from the parent (page, teamspace or private section). */
export async function resetShare(db: D1Database, me: AuthUser, pageId: string) {
  const { page } = requireShareable((await pageAccess(db, me, pageId)).access);
  if (!page.perm_custom) return { ok: true };
  let target: string | null;
  if (page.parent_kind === 'teamspace') target = `t:${page.space_id}`;
  else if (page.parent_kind === 'private') target = `p:${page.space_id}`;
  else target = page.parent_acl_id;
  if (!target) fail(409, SHARE_CONFLICT);
  const own = `c:${page.id}`;
  const results = await db.batch([
    // The page and every descendant still on its ACL move to the parent's
    // (a descendant with its own permissions stops the walk).
    db.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT ?1
         UNION ALL
         SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id WHERE p.perm_custom = 0)
       UPDATE pages SET acl_id = ?3 WHERE id IN (SELECT id FROM sub) AND acl_id = ?2`,
    ).bind(page.id, own, target),
    db.prepare(`UPDATE pages SET perm_custom = 0 WHERE id = ?1 AND perm_custom = 1 AND acl_id = ?2`).bind(page.id, target),
    db.prepare(`DELETE FROM acl_grants WHERE acl_id = ?1 AND NOT EXISTS (SELECT 1 FROM pages WHERE acl_id = ?1)`).bind(own),
  ]);
  if (results[1]?.meta.changes !== 1) fail(409, SHARE_CONFLICT);
  return { ok: true };
}
