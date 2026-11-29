import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { CONSENT_COLORS } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { userFromSessionCookie, type User } from '../auth/session';
import type { AppEnv } from '../env';
import { clientNameOf, recordGrant } from './connections';
import type { McpProps } from '../mcp/server';

// /authorize: ErNation's own consent page for the MCP connector's OAuth flow
// (spec §8; @cloudflare/workers-oauth-provider docs/consent-page.md). It needs
// the ErNation web session (signed out: to /login and back here), shows who is
// asking (its self-chosen name, escaped, and where access will be sent), and
// asks "İzin ver / Reddet" in Turkish and English. The form carries only the
// provider's one-time handle, bound to this browser by a __Host- cookie; a
// decision posted from another site, or without the session, is refused.
// Colours are the web app's theme tokens (web/src/theme.css), light and dark,
// through shared/src/consent-colors.ts (checked against theme.css in web/test).

export const authorize = new Hono<AppEnv>();

const MAX_FORM = 4096;

const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Back to sign-in, then to this same authorization request. */
const toLogin = (c: Context<AppEnv>) => {
  const u = new URL(c.req.url);
  return c.redirect(`/login?next=${encodeURIComponent(u.pathname + u.search)}`, 302);
};

/** `--role:value;` for every consent colour of one theme (shared/src/consent-colors.ts: web/src/theme.css tokens). */
const vars = (theme: 'light' | 'dark') =>
  Object.entries(CONSENT_COLORS[theme]).map(([role, value]) => `--${role}:${value};`).join('');

const STYLE = `
:root{color-scheme:light dark;${vars('light')}}
@media (prefers-color-scheme:dark){:root{${vars('dark')}}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);
font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;padding:16px}
main{width:100%;max-width:460px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:28px}
.brand{font-weight:600;font-size:14px;color:var(--muted);margin:0 0 16px}h1{font-size:20px;line-height:1.3;margin:0 0 4px}
.en{color:var(--muted);font-size:13px;margin:0}p{margin:12px 0 0}.box{margin-top:16px;padding:12px;border:1px solid var(--line);border-radius:8px}
.box>p:first-child{margin-top:0}.warn{background:var(--warn-bg);color:var(--warn-text);border-color:transparent}.warn .en{color:inherit}
.actions{display:flex;gap:8px;margin-top:24px;flex-wrap:wrap}button{font:inherit;font-weight:500;padding:8px 16px;border-radius:6px;cursor:pointer;border:1px solid var(--control);background:transparent;color:var(--text)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`;

/** Headers of every page served here: never cached, never framed, never sniffed as another type. */
const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
} as const;

function page(title: string, body: string) {
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>
<p class="brand">ErNation</p>${body}</main></body></html>`;
}

/** Turkish first, English under it. */
const both = (tr: string, en: string, tag = 'p') => `<${tag}>${tr}</${tag}><p class="en" lang="en">${en}</p>`;

function consentHtml(d: ConsentDescription, handle: string, user: User) {
  const name = `<strong>${esc(d.clientName)}</strong>`;
  const host = `<strong>${esc(d.redirectHost)}</strong>`;
  const who = `${esc(user.name)} (${esc(user.email)})`;
  const origin = d.clientDomain
    ? both(`Yayımlayan: <strong>${esc(d.clientDomain)}</strong>.`, `Published by <strong>${esc(d.clientDomain)}</strong>.`)
    : both('Bu uygulama adını kendisi bildirdi; ad doğrulanmadı.', 'This app named itself; its name is not verified.');
  const loopback = d.redirectIsLoopback
    ? `<div class="box warn">${both(
        '<strong>Erişim bu bilgisayardaki bir uygulamaya gönderilecek.</strong> Yalnız bağlanmayı az önce o uygulamadan başlattıysanız devam edin.',
        '<strong>Access goes to an app on this computer.</strong> Continue only if you just started connecting from it.',
      )}</div>`
    : '';
  return page(
    'ErNation — İzin / Permission',
    `${both(`${name} ErNation hesabınıza bağlanmak istiyor`, `${name} wants to connect to your ErNation account`, 'h1')}
<p>${who}</p>
${origin}
<div class="box">${both(
      'Sizin izinlerinizle sayfaları arayabilir, açabilir, oluşturabilir, değiştirebilir, taşıyabilir, paylaşabilir ve çöp kutusuna taşıyabilir. Erişim anahtarı oluşturamaz, kimseyi davet edemez, rol ya da şifre değiştiremez.',
      'With your permissions it can search, open, create, change, move, share and trash pages. It cannot create access tokens, invite anyone, or change roles or passwords.',
    )}</div>
${both(
      'ErNation izin kapsamı (scope) kullanmaz; uygulamanın istediği kapsamlar yok sayılır, bağlantı her zaman sizin sayfa izinlerinizle çalışır.',
      'ErNation uses no scopes: whatever scopes the app asks for are ignored, and the connection always works with your own page permissions.',
    )}
${both(`Erişim şu adrese gönderilecek: ${host}`, `Access will be sent to ${host}`)}
${loopback}
${both('Bağlantıyı istediğiniz zaman Ayarlar › Bağlantılar’dan kaldırabilirsiniz.', 'You can remove it any time in Settings › Connections.')}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<div class="actions"><button class="primary" type="submit" name="decision" value="approve">İzin ver · Allow</button>
<button type="submit" name="decision" value="deny">Reddet · Deny</button></div></form>`,
  );
}

/** A pending account (waiting for the owner's approval) cannot connect apps. */
function pendingPage(c: Context<AppEnv>) {
  return errorPage(c, 403, 'Hesabınız onay bekliyor.', 'Your account is waiting for approval.');
}

function errorPage(c: Context<AppEnv>, status: 400 | 403, trText: string, enText: string) {
  return c.html(page('ErNation', both(trText, enText, 'h1')), status, PAGE_HEADERS);
}

/**
 * The consent page's answer when the server fails (D1 down, an unexpected
 * error): an HTML page for the browser, not the API's JSON. The cause is logged
 * by the caller, never shown.
 */
export function unexpectedPage(): Response {
  const html = page(
    'ErNation',
    both('Beklenmeyen bir hata oldu. Biraz sonra bağlanmayı uygulamadan yeniden deneyin.', 'Something went wrong. Try connecting again from the app in a little while.', 'h1'),
  );
  return new Response(html, { status: 500, headers: { 'content-type': 'text/html; charset=UTF-8', ...PAGE_HEADERS } });
}

const expired = (c: Context<AppEnv>) =>
  errorPage(c, 400, 'Bu yetkilendirme isteğinin süresi doldu ya da kullanıldı. Bağlanmayı uygulamadan yeniden başlatın.', 'This authorization request expired or was already used. Start connecting again from the app.');

authorize.get('/authorize', async (c) => {
  const oauth = c.env.OAUTH_PROVIDER!;
  let request;
  try {
    request = await oauth.parseAuthRequest(c.req.raw);
  } catch (e) {
    // A validated client and redirect URI get the error back; anything else is shown here, never redirected.
    if (e instanceof AuthorizationError && e.redirectTo) return c.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      return errorPage(c, 400, 'Bu yetkilendirme isteği geçersiz.', 'This authorization request is not valid.');
    }
    throw e;
  }
  // PKCE with S256 for every client, confidential ones too (the library requires it only for public clients).
  if (!request.codeChallenge || request.codeChallengeMethod !== 'S256') {
    return c.redirect(authorizationErrorRedirect(request, 'invalid_request', 'PKCE with code_challenge_method=S256 is required'), 302);
  }
  const user = await userFromSessionCookie(c);
  if (!user) return toLogin(c);
  if (user.status === 'pending') return pendingPage(c);
  const details = await oauth.describeConsent(request);
  const consent = await oauth.beginConsent(request);
  const headers: Record<string, string> = { 'x-content-type-options': 'nosniff' };
  consent.headers.forEach((v, k) => {
    if (k.toLowerCase() !== 'set-cookie') headers[k] = v;
  });
  const res = c.html(consentHtml(details, consent.handle, user), 200, headers);
  // The browser-binding cookie (Set-Cookie may repeat; each is copied as it is).
  for (const cookie of consent.headers.getSetCookie()) res.headers.append('set-cookie', cookie);
  return res;
});

authorize.post('/authorize', async (c) => {
  // The decision must come from ErNation's own page (a cross-site form post is refused). The page's
  // referrer policy is same-origin, not no-referrer: with no-referrer browsers send `Origin: null`.
  const from = c.req.header('origin');
  if (from !== undefined && from !== new URL(c.req.url).origin) {
    return errorPage(c, 403, 'Bu karar başka bir siteden gönderildi; reddedildi.', 'This decision came from another site and was refused.');
  }
  const user = await userFromSessionCookie(c);
  if (!user) return toLogin(c);
  if (user.status === 'pending') return pendingPage(c);
  if (Number(c.req.header('content-length') ?? 0) > MAX_FORM) return expired(c);
  const form = await c.req.formData();
  const handle = String(form.get('handle') ?? '');
  const oauth = c.env.OAUTH_PROVIDER!;
  try {
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // ErNation has no scopes: a connection always works with the person's own page permissions.
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: [] });
    const client = await oauth.lookupClient(approved.request.clientId);
    const clientName = clientNameOf(client?.clientName, 'MCP');
    const props: McpProps = { kind: 'oauth', userId: user.id };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata: { client: clientName },
      scope: approved.request.scope,
      props,
    });
    // The code is `userId:grantId:secret`; the grant id keys the connection row.
    const grantId = (new URL(redirectTo).searchParams.get('code') ?? '').split(':')[1] ?? '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(grantId)) throw new Error('unexpected authorization code shape');
    await recordGrant(c.env.DB, { id: grantId, userId: user.id, clientId: approved.request.clientId, clientName });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) return expired(c);
    throw e;
  }
});
