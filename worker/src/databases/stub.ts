import type { Role } from '../auth/http';
import type { AuthUser } from '../auth/session';
import type { Env } from '../env';
import type { Workspace } from './workspace-do';

/**
 * Whoever calls the Workspace DO: a change-log `Writer` (id and, for an agent, its connection)
 * plus the workspace role the permission engine needs.
 */
export type Caller = { id: string; role: Role; connection?: { id: string } };

/** The caller as the DO takes it (plain data: it crosses the RPC boundary). */
export function callerOf(me: AuthUser): Caller {
  return me.connection ? { id: me.id, role: me.role, connection: { id: me.connection.id } } : { id: me.id, role: me.role };
}

/** The one Workspace object (spec §3: "tek"). */
export function workspace(env: Env): DurableObjectStub<Workspace> {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace'));
}
