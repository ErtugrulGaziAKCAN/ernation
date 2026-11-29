import { useEffect, useState } from 'react';
import { api, ApiError, setUnauthorizedHandler, type User } from './api';
import { JoinPage } from './auth/JoinPage';
import { LoginPage } from './auth/LoginPage';
import { tr } from './i18n/tr';
import { navigate, useRoute } from './router';
import { Shell } from './shell/Shell';

// Who is signed in decides the screen: the sign-in and join pages are public,
// everything else needs a session (GET /auth/me).

type Auth = { state: 'checking' } | { state: 'out' } | { state: 'in'; user: User } | { state: 'error'; message: string };

export function App() {
  const route = useRoute();
  const [auth, setAuth] = useState<Auth>({ state: 'checking' });

  const check = () => {
    setAuth({ state: 'checking' });
    api.me().then(
      (user) => setAuth({ state: 'in', user }),
      (e: ApiError) => setAuth(e.status === 401 ? { state: 'out' } : { state: 'error', message: e.message }),
    );
  };

  useEffect(() => {
    check();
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

  const signedIn = (user: User, next: string) => {
    setAuth({ state: 'in', user });
    navigate(next, { replace: true });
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
            {tr.retry}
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
