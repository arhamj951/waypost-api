import { log, Problem } from './accounts';
import type { Content } from './content';
import { done, inOrg, iso, type Module } from './context';
import { open } from './library';
import { hashToken, newToken } from './secrets';

export const sharing: Module = {
  types: /* GraphQL */ `
    type ShareLink {
      id: Int!
      which: Which!
      by: String!
      at: String!
      opened: Int!
    }
    "What someone with a link sees. No account needed."
    type Shared {
      organisation: String!
      name: String!
      kind: Kind!
      type: ItemType!
      state: String!
      number: String
      content: JSON!
      at: String
    }
    extend type Query {
      shareLinks(itemId: Int!): [ShareLink!]!
      shared(token: String!): Shared!
    }
    extend type Mutation {
      "Returns the secret part of the link. It's shown once and never stored."
      createShareLink(itemId: Int!, which: Which!): String!
      removeShareLink(itemId: Int!, id: Int!): Boolean!
    }
  `,
  Query: {
    shareLinks: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canEdit');
        const { rows } = await q.query(
          'select l.id, l.which, u.name as by, l.at, l.opened from share_links l join users u on u.id = l.created_by where l.item_id = $1 order by l.id desc',
          [a.itemId],
        );
        return rows.map(iso);
      }),
    shared: async (a, ctx) => {
      // The token decides the organisation, and everything after that runs inside it.
      const link = await ctx.db.system(
        async (q) =>
          (
            await q.query<{ id: number; org_id: number; item_id: number; which: string }>(
              'update share_links set opened = opened + 1 where token_hash = $1 returning id, org_id, item_id, which',
              [hashToken(a.token)],
            )
          ).rows[0],
      );
      const row =
        link &&
        (await ctx.db.org(
          link.org_id,
          async (q) =>
            (
              await q.query<any>(
                `select o.name as organisation, i.name, i.kind, i.type, v.state, v.number, v.content, v.published_at as at
                 from items i join orgs o on o.id = i.org_id join versions v on v.item_id = i.id and v.state = $2 where i.id = $1 and not i.archived`,
                [link.item_id, link.which],
              )
            ).rows[0],
        ));
      if (!row) throw new Problem("This link doesn't work any more. Ask whoever sent it for a new one.", 'NOT_FOUND');
      return iso({ ...row, content: withoutInternalLinks(row.content) });
    },
  },
  Mutation: {
    createShareLink: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const { item } = await open(q, me, a.itemId, 'canEdit');
        if (a.which === 'LIVE' && item.status !== 'PUBLISHED')
          throw new Problem('Publish this first, or share the draft.');
        const token = newToken();
        await q.query(
          'insert into share_links (org_id, item_id, which, token_hash, created_by) values ($1, $2, $3, $4, $5)',
          [me.orgId, a.itemId, a.which, hashToken(token), me.userId],
        );
        await log(q, me.orgId, me.name, `made a link to ${a.which === 'DRAFT' ? 'the draft of ' : ''}"${item.name}"`);
        return token;
      }),
    removeShareLink: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canEdit');
          await q.query('delete from share_links where id = $1 and item_id = $2', [a.id, a.itemId]);
        }),
      ),
  },
};
/** A link shares one item, so it doesn't reveal which others are attached. */
const withoutInternalLinks = (c: Content): Content =>
  'steps' in c ? { ...c, steps: c.steps.map((s) => ({ ...s, items: [] })) } : c;
