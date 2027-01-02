import * as acc from './accounts';
import { done, inOrg, iso, signedIn, type Module } from './context';

export const team: Module = {
  types: /* GraphQL */ `
    enum Role {
      "Reads the published library"
      VIEWER
      "Creates content, and works on content they're invited to"
      MEMBER
      "Edits all content"
      MANAGER
      ADMIN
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
      canPublish: Boolean!
      organisation: Organisation
      organisations: [Organisation!]!
    }
    type Member {
      id: Int!
      name: String!
      email: String!
      role: Role!
      canPublish: Boolean!
      joinedAt: String!
    }
    type Colleague {
      id: Int!
      name: String!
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
      colleagues: [Colleague!]!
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
      setCanPublish(userId: Int!, on: Boolean!): Boolean!
      removeMember(userId: Int!): Boolean!
    }
  `,
  Query: {
    me: async (_, ctx) => {
      if (!ctx.me) return null;
      const organisations = await acc.myOrgs(ctx.db, ctx.me);
      const { userId: id, name, email, canPublish, orgId } = ctx.me;
      return { id, name, email, canPublish, organisations, organisation: organisations.find((o) => o.id === orgId) };
    },
    invitePreview: (a, ctx) => acc.previewInvite(ctx.db, a.token),
    members: (_, ctx) => inOrg(ctx, 'ANY', async (q) => (await acc.members(q)).map(iso)),
    colleagues: (_, ctx) => inOrg(ctx, 'ANY', (q) => acc.members(q)),
    invites: (_, ctx) => inOrg(ctx, ['ADMIN'], async (q) => (await acc.invites(q)).map(iso)),
    activity: (_, ctx) =>
      inOrg(ctx, ['ADMIN'], async (q) =>
        (await q.query('select id, actor, what, at from activity order by id desc limit 50')).rows.map(iso),
      ),
  },
  Mutation: {
    signUp: async (a, ctx) => (ctx.setSession(await acc.signUp(ctx.db, a)), true),
    signIn: async (a, ctx) => (ctx.setSession(await acc.signIn(ctx.db, a.email, a.password)), true),
    signOut: async (_, ctx) => {
      if (ctx.me) await acc.signOut(ctx.db, ctx.me);
      ctx.setSession(null);
      return true;
    },
    acceptInvite: async (a, ctx) => (
      ctx.setSession(await acc.acceptInvite(ctx.db, a.token, a.name ?? null, a.password)),
      true
    ),
    changePassword: (a, ctx) => done(acc.changePassword(ctx.db, signedIn(ctx), a.current, a.next)),
    createOrganisation: (a, ctx) => done(acc.createOrg(ctx.db, signedIn(ctx), a.name)),
    switchOrganisation: (a, ctx) => done(acc.switchOrg(ctx.db, signedIn(ctx), a.id)),
    invite: (a, ctx) => inOrg(ctx, ['ADMIN'], (q, me) => acc.invite(q, me, a.email, a.role)),
    cancelInvite: (a, ctx) => done(inOrg(ctx, ['ADMIN'], (q, me) => acc.cancelInvite(q, me, a.id))),
    setRole: (a, ctx) => done(inOrg(ctx, ['ADMIN'], (q, me) => acc.setRole(q, me, a.userId, a.role))),
    setCanPublish: (a, ctx) => done(inOrg(ctx, ['ADMIN'], (q, me) => acc.setCanPublish(q, me, a.userId, a.on))),
    removeMember: (a, ctx) =>
      done(
        inOrg(ctx, signedIn(ctx).userId === a.userId ? 'ANY' : ['ADMIN'], (q, me) => acc.removeMember(q, me, a.userId)),
      ),
  },
};
