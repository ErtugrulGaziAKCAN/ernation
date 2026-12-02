import type { Role } from '../auth/http';
import type { AuthUser } from '../auth/session';
import type { Env } from '../env';
import type { Workspace } from './workspace-do';

/**
 * Whoever calls the Workspace DO: a change-log `Writer` (id and, for an agent, its connection)
 * plus the workspace role the permission engine needs.
 */
/**
 * `emails: false`: an access token without `read_user_email` (P7-R51): agent reads show every
 * person as `{ id, name }`, never an email. What an agent may write is unchanged.
 */
export type Caller = { id: string; role: Role; connection?: { id: string }; emails?: false };

/** The caller as the DO takes it (plain data: it crosses the RPC boundary). */
export function callerOf(me: AuthUser): Caller {
  const base: Caller = me.connection ? { id: me.id, role: me.role, connection: { id: me.connection.id } } : { id: me.id, role: me.role };
  return me.capabilities.includes('read_user_email') ? base : { ...base, emails: false };
}

/** The one Workspace object (spec §3: "tek"). */
export function workspace(env: Env): DurableObjectStub<Workspace> {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace'));
}
