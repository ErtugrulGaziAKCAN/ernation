import type { AuthUser } from './auth/session';

export interface Env {
  DB: D1Database;
  /** Worker secret; lets the very first owner invite be created while `users` is empty. */
  BOOTSTRAP_SECRET?: string;
  /** Google OAuth client (Worker secrets); Google sign-in is off while either is missing. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

export type AppEnv = { Bindings: Env; Variables: { user?: AuthUser } };
