import { useT } from '../i18n';
import { navigate } from '../router';
import { AuthCard, googleErrorText } from './AuthCard';

// A Google refusal (/login?error=<code>, /signup?error=<code>) in a browser
// that already has a session: the app would otherwise move the user on and the
// refusal would never show. The message stays until the user goes on.

export function SignedInErrorPage({ error, next }: { error: string; next: string }) {
  const m = useT();
  return (
    <AuthCard title={m.login.errorTitle} subtitle={m.login.signedInSubtitle}>
      <p className="form-error" role="alert">
        {googleErrorText(error)}
      </p>
      <a
        className="primary-button wide auth-continue"
        href={next}
        onClick={(e) => {
          e.preventDefault();
          navigate(next, { replace: true });
        }}
      >
        {m.login.backToWorkspace}
      </a>
    </AuthCard>
  );
}
