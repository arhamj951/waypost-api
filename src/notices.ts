import { inOrg, iso, type Module } from './context';
import type { Q } from './db';

/** Tell people something, once each. link is a page inside the app. */
export async function tell(q: Q, orgId: number, userIds: number[], text: string, link: string, itemId: number | null) {
  await q.query(
    `insert into notices (org_id, user_id, item_id, text, link)
     select $1, m.user_id, $3, $4, $5 from memberships m where m.user_id = any ($2::int[])`,
    [orgId, [...new Set(userIds)], itemId, text, link],
  );
}

export const notices: Module = {
  types: /* GraphQL */ `
    type Notice {
      id: Int!
      text: String!
      link: String!
      read: Boolean!
      at: String!
    }
    extend type Query {
      notices: [Notice!]!
      unread: Int!
    }
    extend type Mutation {
      "Mark one notice as read, or all of them."
      readNotices(id: Int): Boolean!
    }
  `,
  Query: {
    notices: (_, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) =>
        (
          await q.query('select id, text, link, read, at from notices where user_id = $1 order by id desc limit 100', [
            me.userId,
          ])
        ).rows.map(iso),
      ),
    unread: (_, ctx) =>
      inOrg(
        ctx,
        'ANY',
        async (q, me) =>
          (
            await q.query<{ n: number }>('select count(*)::int as n from notices where user_id = $1 and not read', [
              me.userId,
            ])
          ).rows[0].n,
      ),
  },
  Mutation: {
    readNotices: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await q.query('update notices set read = true where user_id = $1 and ($2::int is null or id = $2)', [
          me.userId,
          a.id,
        ]);
        return true;
      }),
  },
};
