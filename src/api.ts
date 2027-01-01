import { buildSchema, graphql, GraphQLError, type GraphQLObjectType } from 'graphql';
import * as acc from './accounts';
import type { Role, Session } from './accounts';
import type { Db, Q } from './db';

export const schema = buildSchema(/* GraphQL */ `
  enum Role {
    ADMIN
    EDITOR
    REVIEWER
    MEMBER
  }
  type Organisation {
    id: Int!
    name: String!
    role: Role!
  }
  "The signed-in person. organisation is null if they've left every team."
  type Me {
    id: Int!
    name: String!
    email: String!
    organisation: Organisation
    organisations: [Organisation!]!
  }
  type Member {
    id: Int!
    name: String!
    email: String!
    role: Role!
    joinedAt: String!
  }
  type Invite {
    id: Int!
    email: String!
    role: Role!
    invitedBy: String!
    expiresAt: String!
    expired: Boolean!
  }
  type InvitePreview {
    organisation: String!
    email: String!
    role: Role!
    hasAccount: Boolean!
  }
  type Event {
    id: Int!
    actor: String!
    what: String!
    at: String!
  }
  type Query {
    me: Me
    invitePreview(token: String!): InvitePreview!
    members: [Member!]!
    invites: [Invite!]!
    activity: [Event!]!
  }
  type Mutation {
    signUp(name: String!, email: String!, password: String!, organisation: String!): Boolean!
    signIn(email: String!, password: String!): Boolean!
    signOut: Boolean!
    acceptInvite(token: String!, name: String, password: String!): Boolean!
    changePassword(current: String!, next: String!): Boolean!
    createOrganisation(name: String!): Boolean!
    switchOrganisation(id: Int!): Boolean!
    "Returns the secret part of the invite link. It's shown once and never stored."
    invite(email: String!, role: Role!): String!
    cancelInvite(id: Int!): Boolean!
    setRole(userId: Int!, role: Role!): Boolean!
    removeMember(userId: Int!): Boolean!
  }
`);

export interface Ctx {
  db: Db;
  me: Session | null;
  setSession(token: string | null): void;
}
type Args = Record<string, never>;
type Resolver = (args: any, ctx: Ctx) => unknown;

const signedIn = (ctx: Ctx) => {
  if (!ctx.me) throw new acc.Problem('Sign in to continue.', 'SIGNED_OUT');
  return ctx.me;
};
/** Run inside the person's current organisation, if their role allows it. */
const inOrg = <T>(ctx: Ctx, roles: Role[] | 'ANY', fn: (q: Q, me: Session) => Promise<T>) => {
  const me = signedIn(ctx);
  if (!me.orgId || !me.role) throw new acc.Problem('Join or create an organisation first.', 'NO_ORG');
  if (roles !== 'ANY' && !roles.includes(me.role)) throw new acc.Problem('Only an admin can do that.', 'FORBIDDEN');
  return ctx.db.org(me.orgId, (q) => fn(q, me));
};
const done = async (p: Promise<unknown>) => {
  await p;
  return true;
};
const iso = <T extends object>(rows: T[]) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));

const Query: Record<string, Resolver> = {
  me: async (_: Args, ctx) => {
    if (!ctx.me) return null;
    const organisations = await acc.myOrgs(ctx.db, ctx.me);
    return {
      id: ctx.me.userId,
      name: ctx.me.name,
      email: ctx.me.email,
      organisations,
      organisation: organisations.find((o) => o.id === ctx.me!.orgId) ?? null,
    };
  },
  invitePreview: (a, ctx) => acc.previewInvite(ctx.db, a.token),
  members: (_, ctx) => inOrg(ctx, 'ANY', async (q) => iso(await acc.members(q))),
  invites: (_, ctx) => inOrg(ctx, ['ADMIN'], async (q) => iso(await acc.invites(q))),
  activity: (_, ctx) =>
    inOrg(ctx, ['ADMIN'], async (q) =>
      iso((await q.query('select id, actor, what, at from activity order by id desc limit 50')).rows),
    ),
};
const Mutation: Record<string, Resolver> = {
  signUp: async (a, ctx) => {
    ctx.setSession(await acc.signUp(ctx.db, a));
    return true;
  },
  signIn: async (a, ctx) => {
    ctx.setSession(await acc.signIn(ctx.db, a.email, a.password));
    return true;
  },
  signOut: async (_, ctx) => {
    if (ctx.me) await acc.signOut(ctx.db, ctx.me);
    ctx.setSession(null);
    return true;
  },
  acceptInvite: async (a, ctx) => {
    ctx.setSession(await acc.acceptInvite(ctx.db, a.token, a.name ?? null, a.password));
    return true;
  },
  changePassword: (a, ctx) => done(acc.changePassword(ctx.db, signedIn(ctx), a.current, a.next)),
  createOrganisation: (a, ctx) => done(acc.createOrg(ctx.db, signedIn(ctx), a.name)),
  switchOrganisation: (a, ctx) => done(acc.switchOrg(ctx.db, signedIn(ctx), a.id)),
  invite: (a, ctx) => inOrg(ctx, ['ADMIN'], (q, me) => acc.invite(q, me, a.email, a.role)),
  cancelInvite: (a, ctx) => done(inOrg(ctx, ['ADMIN'], (q, me) => acc.cancelInvite(q, me, a.id))),
  setRole: (a, ctx) => done(inOrg(ctx, ['ADMIN'], (q, me) => acc.setRole(q, me, a.userId, a.role))),
  removeMember: (a, ctx) =>
    done(
      inOrg(ctx, signedIn(ctx).userId === a.userId ? 'ANY' : ['ADMIN'], (q, me) => acc.removeMember(q, me, a.userId)),
    ),
};
for (const [type, fields] of Object.entries({ Query, Mutation }))
  for (const [name, fn] of Object.entries(fields)) {
    (schema.getType(type) as GraphQLObjectType).getFields()[name].resolve = (_src, args, ctx) => fn(args, ctx);
  }

export async function run(ctx: Ctx, source: string, variableValues?: Record<string, unknown>) {
  const out = await graphql({ schema, source, variableValues, contextValue: ctx });
  const errors = out.errors?.map((e: GraphQLError) => {
    const cause = e.originalError;
    if (cause instanceof acc.Problem) return { message: cause.message, code: cause.code };
    if (!cause) return { message: e.message, code: 'BAD_REQUEST' };
    console.error(cause);
    return { message: 'Something went wrong on our side. Try again.', code: 'INTERNAL' };
  });
  return errors ? { data: out.data ?? null, errors } : { data: out.data };
}
