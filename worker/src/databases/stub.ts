import { hidesTemplates } from '../acl/acl';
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
/**
 * `noTemplates: true`: a token caller (an access token or an AI connection, `hidesTemplates`;
 * P7-R88). For it every Workspace DO read and write treats a template and everything under one as
 * a missing page (P7-R68): 404 for the page a call names, left out of a list.
 */
export type Caller = { id: string; role: Role; connection?: { id: string }; emails?: false; noTemplates?: true };

/** The caller as the DO takes it (plain data: it crosses the RPC boundary). */
export function callerOf(me: AuthUser): Caller {
  const base: Caller = me.connection ? { id: me.id, role: me.role, connection: { id: me.connection.id } } : { id: me.id, role: me.role };
  const marked: Caller = hidesTemplates(me) ? { ...base, noTemplates: true } : base;
  return me.capabilities.includes('read_user_email') ? marked : { ...marked, emails: false };
}

/** Whether template content is missing for `by` (P7-R68, P7-R88): a token caller, or any caller with a connection. */
export const noTemplatesFor = (by: Caller): boolean => by.noTemplates === true || by.connection !== undefined;

/** The one Workspace object (spec §3: "tek"). */
export function workspace(env: Env): DurableObjectStub<Workspace> {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace'));
}
