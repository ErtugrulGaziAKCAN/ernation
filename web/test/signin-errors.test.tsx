// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_REFUSALS } from '@ernation/shared';
import { GOOGLE_WAIT_MS, GoogleButton, googleErrorText } from '../src/auth/AuthCard';
import { LoginPage } from '../src/auth/LoginPage';
import { SignedInErrorPage } from '../src/auth/SignedInErrorPage';
import { setLocale } from '../src/i18n';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// Google sign-in errors (signin-ux fix): a refusal on /login?error=… is shown
// even when the browser already has a session, and the desktop app's
// "continue in your browser" wait can be retried, cancelled and runs out.

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  setLocale('tr');
});
afterEach(() => {
  act(() => root.unmount());
  delete window.ernationDesktop;
  vi.useRealTimers();
});

/** The shell's sign-in state code, as text (the desktop package is not a workspace). */
const DESKTOP_HANDOFF = Object.values(import.meta.glob<string>('../../desktop/src/handoff.js', { query: '?raw', import: 'default', eager: true }))[0]!;

const byText = (text: string) => [...host.querySelectorAll<HTMLElement>('a, button')].find((el) => el.textContent?.trim() === text);
const role = (r: string) => host.querySelector<HTMLElement>(`[role="${r}"]`);

describe('googleErrorText', () => {
  it('gives the text of a known code, the generic Google text for an unknown one, nothing without a code', () => {
    expect(googleErrorText('kayit-kapali')).toBe(tr.googleErrors['kayit-kapali']);
    expect(googleErrorText('nope')).toBe(tr.googleErrors['google-hata']);
    expect(googleErrorText('__proto__')).toBe(tr.googleErrors['google-hata']);
    expect(googleErrorText(null)).toBeNull();
    setLocale('en');
    expect(googleErrorText('google-iptal')).toBe(en.googleErrors['google-iptal']);
  });
});

describe('SignedInErrorPage', () => {
  it('shows the refusal in Turkish and a link on to the workspace, which goes to next', () => {
    history.replaceState(null, '', '/login?error=google-hata&next=%2Fp%2Fabc');
    act(() => root.render(<SignedInErrorPage error="google-hata" next="/p/abc" />));
    expect(role('alert')?.textContent).toBe('Google ile giriş yapılamadı. Yeniden deneyin.');
    const link = byText('Çalışma alanına dön') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/p/abc');
    act(() => link.click());
    expect(location.pathname + location.search).toBe('/p/abc');
  });
});

describe('GoogleButton in the desktop app', () => {
  function stub(answers: (boolean | null)[], { cancel = true } = {}) {
    const calls = { n: 0, cancels: 0 };
    window.ernationDesktop = {
      version: '0.1.0',
      platform: 'darwin',
      onUpdate: () => () => {},
      installUpdate: async () => null,
      checkUpdate: async () => null,
      googleSignIn: async () => answers[Math.min(calls.n++, answers.length - 1)] ?? null,
      ...(cancel ? { googleCancel: async () => void calls.cancels++ } : {}),
    };
    return calls;
  }
  const click = async (el: HTMLElement | undefined) => {
    expect(el).toBeDefined();
    await act(async () => {
      el!.click();
    });
  };

  it('while it waits for the browser it offers Tekrar dene and Vazgeç', async () => {
    const calls = stub([true]);
    act(() => root.render(<GoogleButton next="/" />));
    expect(byText('Tekrar dene')).toBeUndefined();
    await click(byText('G Google ile devam et'));
    expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
    expect(calls.n).toBe(1);
    // Tekrar dene opens the browser again (the shell issues a fresh state).
    await click(byText('Tekrar dene'));
    expect(calls.n).toBe(2);
    expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
    expect(calls.cancels).toBe(0); // the shell supersedes the earlier attempt itself
    // Vazgeç stops waiting and tells the shell, so the abandoned attempt can no longer sign the app in.
    await click(byText('Vazgeç'));
    expect(calls.cancels).toBe(1);
    expect(role('status')).toBeNull();
    expect(role('alert')).toBeNull();
    expect(byText('Tekrar dene')).toBeUndefined();
    expect(calls.n).toBe(2);
  });

  it('an older shell without googleCancel still lets Vazgeç stop the wait', async () => {
    stub([true], { cancel: false });
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    await click(byText('Vazgeç'));
    expect(role('status')).toBeNull();
  });

  it('after the wait runs out it says so and Tekrar dene starts a new wait', async () => {
    vi.useFakeTimers();
    const calls = stub([true]);
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    act(() => vi.advanceTimersByTime(GOOGLE_WAIT_MS - 1));
    expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
    act(() => vi.advanceTimersByTime(1));
    expect(role('status')).toBeNull();
    expect(role('alert')?.textContent).toBe(tr.login.googleTimeout);
    // The ran-out attempt is given up in the shell too.
    expect(calls.cancels).toBe(1);
    await click(byText('Tekrar dene'));
    expect(calls.n).toBe(2);
    expect(role('alert')).toBeNull();
    expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
    // A new wait has its own full time.
    act(() => vi.advanceTimersByTime(GOOGLE_WAIT_MS - 1));
    expect(role('alert')).toBeNull();
  });

  it('a cancelled wait does not time out later', async () => {
    vi.useFakeTimers();
    stub([true]);
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    await click(byText('Vazgeç'));
    act(() => vi.advanceTimersByTime(GOOGLE_WAIT_MS * 2));
    expect(role('alert')).toBeNull();
    expect(role('status')).toBeNull();
  });

  it('the wait is the life of the state the shell issues (desktop/src/handoff.js STATE_TTL_MS)', () => {
    const m = /const STATE_TTL_MS = ([\d\s*]+);/.exec(DESKTOP_HANDOFF);
    expect(m, 'STATE_TTL_MS in desktop/src/handoff.js').not.toBeNull();
    const shell = m![1]!.split('*').reduce((a, n) => a * Number(n.trim()), 1);
    expect(shell).toBeGreaterThan(0);
    expect(GOOGLE_WAIT_MS).toBe(shell);
  });

  it("the shell's copy of the refusal codes equals shared/src/errors.ts", () => {
    const m = /const GOOGLE_REFUSALS = Object\.freeze\(\[([^\]]*)\]\)/.exec(DESKTOP_HANDOFF);
    expect(m, 'GOOGLE_REFUSALS in desktop/src/handoff.js').not.toBeNull();
    const copy = [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect(copy).toEqual([...GOOGLE_REFUSALS]);
  });

  it('leaving the page while it waits (the Google button goes away) gives the attempt up; leaving when not waiting does not', async () => {
    const calls = stub([true]);
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    act(() => root.render(null));
    expect(calls.cancels).toBe(1);
    // Not waiting (never started, or already cancelled): nothing to give up.
    act(() => root.render(<GoogleButton next="/" />));
    act(() => root.render(null));
    expect(calls.cancels).toBe(1);
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    await click(byText('Vazgeç'));
    act(() => root.render(null));
    expect(calls.cancels).toBe(2);
  });

  it('a password sign-in during the wait cancels the Google attempt, so finishing Google later cannot switch the account', async () => {
    const calls = stub([true]);
    // The browser answers of /auth/salt and /auth/login; the app then leaves the sign-in page (App.tsx).
    const fetchMock = vi.fn(async (path: string) =>
      new Response(JSON.stringify(path.startsWith('/auth/salt') ? { salt: 'AAAAAAAAAAAAAAAAAAAAAA' } : { user: { id: 'u1', email: 'b@ernation.test', name: 'B', role: 'member' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
    function Page() {
      const [signedIn, setSignedIn] = useState(false);
      return signedIn ? <p>app</p> : <LoginPage error={null} next="/" onSignedIn={() => setSignedIn(true)} />;
    }
    try {
      act(() => root.render(<Page />));
      await click(byText('G Google ile devam et'));
      expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
      const input = (label: string) => [...host.querySelectorAll('label')].find((l) => l.textContent?.includes(label))!.querySelector('input')!;
      const type = (el: HTMLInputElement, value: string) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      act(() => {
        type(input('E-posta'), 'b@ernation.test');
        type(input('Şifre'), 'sifre-123456');
      });
      expect(calls.cancels).toBe(0);
      await act(async () => {
        host.querySelector('form')!.requestSubmit();
      });
      await vi.waitFor(() => expect(host.textContent).toBe('app'), { timeout: 15_000 });
      // The shell drops the attempt (desktop/test/signin.test.js: its hand-back is then ignored) and tells the server.
      // The sign-in's answer lands outside act (the key takes ~0.2 s to derive), so React commits the
      // new page first and runs the Google button's unmount effect (googleCancel) in a later task:
      // asserted once it ran, not on the same tick as the commit (under load that task comes later).
      await vi.waitFor(() => expect(calls.cancels).toBe(1), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20_000);

  it('a shell that cannot open the browser shows an error and Tekrar dene', async () => {
    const calls = stub([false, true]);
    act(() => root.render(<GoogleButton next="/" />));
    await click(byText('G Google ile devam et'));
    expect(role('alert')?.textContent).toBe(tr.unexpected);
    await click(byText('Tekrar dene'));
    expect(calls.n).toBe(2);
    expect(role('status')?.textContent).toBe('Tarayıcında devam et…');
  });
});
