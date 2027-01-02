import { Problem, type Role, type Session } from './accounts';
import type { Db, Q } from './db';

export interface Ctx {
  db: Db;
  me: Session | null;
  /** The browser tab that sent this, so a lock can belong to one tab. */
  tab: string;
  setSession(token: string | null): void;
  /** Start any background work that's waiting. Returns at once. */
  wake(): void;
}
/** A signed-in person inside one of their organisations. */
export interface Worker extends Session {
  orgId: number;
  role: Role;
  tab: string;
}
export type Resolver = (args: any, ctx: Ctx) => unknown;
export interface Module {
  types: string;
  Query?: Record<string, Resolver>;
  Mutation?: Record<string, Resolver>;
}

export const signedIn = (ctx: Ctx) => {
  if (!ctx.me) throw new Problem('Sign in to continue.', 'SIGNED_OUT');
  return ctx.me;
};
/** Run inside the person's current organisation, if their role allows it. */
export const inOrg = <T>(ctx: Ctx, roles: Role[] | 'ANY', fn: (q: Q, me: Worker) => Promise<T>) => {
  const me = signedIn(ctx);
  if (!me.orgId || !me.role) throw new Problem('Join or create an organisation first.', 'NO_ORG');
  if (roles !== 'ANY' && !roles.includes(me.role))
    throw new Problem(roles.length === 1 ? 'Only an admin can do that.' : "Your role can't do that.", 'FORBIDDEN');
  return ctx.db.org(me.orgId, (q) => fn(q, { ...me, tab: ctx.tab } as Worker));
};
export const done = async (p: Promise<unknown>) => {
  await p;
  return true;
};
/** Dates leave the API as ISO text. */
export const iso = <T extends object>(row: T): T =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) as T;
