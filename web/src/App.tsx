import { useEffect, useState } from 'react';
import { api, ApiError, setUnauthorizedHandler, type User } from './api';
import { JoinPage } from './auth/JoinPage';
import { LoginPage } from './auth/LoginPage';
import { isLocale, setLocale, useT } from './i18n';
import { setMeHandlers } from './me';
import { navigate, useRoute } from './router';
import { Shell } from './shell/Shell';
import { isThemeChoice, setTheme } from './theme';

// Who is signed in decides the screen: the sign-in and join pages are public,
// everything else needs a session (GET /auth/me). The account's theme and
// language (users.prefs) are applied once /auth/me answers; their local
// copies painted the first frame.

type Auth = { state: 'checking' } | { state: 'out' } | { state: 'in'; user: User } | { state: 'error'; message: string };

export function App() {
  const m = useT();
  const route = useRoute();
  const [auth, setAuth] = useState<Auth>({ state: 'checking' });

  const check = () => {
    setAuth({ state: 'checking' });
    api.me().then(
      (user) => setAuth({ state: 'in', user }),
      (e: ApiError) => setAuth(e.status === 401 ? { state: 'out' } : { state: 'error', message: e.message }),
    );
  };

  // GET /auth/me without the "checking" screen (after sign-in, a role change).
  const reload = () => {
    api.me().then(
      (user) => setAuth((a) => (a.state === 'in' && a.user.id !== user.id ? a : { state: 'in', user })),
      () => undefined,
    );
  };

  useEffect(() => {
    check();
    setMeHandlers({
      update: (fields) => setAuth((a) => (a.state === 'in' ? { state: 'in', user: { ...a.user, ...fields } } : a)),
      reload,
    });
    setUnauthorizedHandler(() => setAuth({ state: 'out' }));
    const out = () => setAuth({ state: 'out' });
    window.addEventListener('ern:signed-out', out);
    return () => window.removeEventListener('ern:signed-out', out);
  }, []);

  // Signed out on an app route: to the sign-in page, coming back here after.
  useEffect(() => {
    if (auth.state === 'out' && route.name !== 'login' && route.name !== 'join') {
      const next = location.pathname + location.search;
      navigate(next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`, { replace: true });
    }
  }, [auth.state, route.name]);

  // Signed in on the sign-in page (a bookmark, the back button): on to `next`.
  const loginNext = route.name === 'login' ? route.next : null;
  useEffect(() => {
    if (auth.state === 'in' && loginNext !== null) navigate(loginNext, { replace: true });
  }, [auth.state, loginNext]);

  const theme = auth.state === 'in' ? auth.user.prefs?.theme : undefined;
  useEffect(() => {
    if (isThemeChoice(theme)) setTheme(theme);
  }, [theme]);

  // Once /auth/me has the preferences (a sign-in answer has none): the
  // account's language, or the browser's when the account has no choice.
  const prefsLoaded = auth.state === 'in' && auth.user.prefs !== undefined;
  const lang = auth.state === 'in' ? auth.user.prefs?.lang : undefined;
  useEffect(() => {
    if (prefsLoaded) setLocale(isLocale(lang) ? lang : null);
  }, [prefsLoaded, lang]);

  const signedIn = (user: User, next: string) => {
    setAuth({ state: 'in', user });
    navigate(next, { replace: true });
    reload(); // the sign-in answer has no avatar or preferences
  };

  if (route.name === 'join') return <JoinPage onJoined={(u) => signedIn(u, '/')} />;
  if (auth.state === 'checking') return <div className="boot" aria-busy="true" />;
  if (auth.state === 'error')
    return (
      <div className="auth-page">
        <div className="auth-card">
          <p role="alert" className="form-error">
            {auth.message}
          </p>
          <button type="button" className="primary-button" onClick={check}>
            {m.retry}
          </button>
        </div>
      </div>
    );
  if (route.name === 'login') {
    if (auth.state === 'in') return null; // the effect above sends a signed-in user on
    return <LoginPage error={route.error} next={route.next} onSignedIn={(u) => signedIn(u, route.next)} />;
  }
  if (auth.state !== 'in') return null;
  return <Shell key={auth.user.id} user={auth.user} />;
}
