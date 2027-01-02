import { Problem } from './accounts';
import { inOrg, iso, type Module } from './context';
import { draftOf, keep, open, read, writable } from './library';

export const history: Module = {
  types: /* GraphQL */ `
    "One moment in a draft's life. Every change makes one."
    type Save {
      id: Int!
      revision: Int!
      at: String!
      by: String!
      "Set when the save wasn't an ordinary edit, such as a restore."
      why: String!
      "The version this draft became, once it was published."
      number: String
    }
    type PastVersion {
      id: Int!
      number: String!
      state: String!
      notes: String!
      by: String
      at: String
    }
    extend type Query {
      "Newest first, 100 at a time. Pass the last revision you have to get older ones."
      saves(itemId: Int!, before: Int): [Save!]!
      versions(itemId: Int!): [PastVersion!]!
    }
    extend type Mutation {
      "Put an old save or version back into the draft. This makes a new save, so nothing is lost."
      restore(itemId: Int!, saveId: Int, versionId: Int): Int!
    }
  `,
  Query: {
    saves: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canSeeDraft');
        const { rows } = await q.query(
          `select s.id, s.revision, s.at, s.why, u.name as by, v.number from saves s
           join users u on u.id = s.user_id join versions v on v.id = s.version_id
           where s.item_id = $1 and ($2::int is null or s.revision < $2) order by s.revision desc limit 100`,
          [a.itemId, a.before],
        );
        return rows.map(iso);
      }),
    versions: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const { access } = await open(q, me, a.itemId);
        const { rows } = await q.query(
          `select v.id, v.number, v.state, v.notes, u.name as by, v.published_at as at from versions v
           left join users u on u.id = v.published_by
           where v.item_id = $1 and v.state <> 'DRAFT' and ($2 or v.state = 'LIVE') order by v.id desc`,
          [a.itemId, access.canSeeDraft],
        );
        return rows.map(iso);
      }),
  },
  Mutation: {
    restore: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        if ((a.saveId == null) === (a.versionId == null)) throw new Problem('Choose one save or version to restore.');
        await writable(q, me, a.itemId);
        const old = await read(q, me, a.itemId, a);
        const draft = await draftOf(q, a.itemId, true);
        const from =
          a.versionId != null ? `version ${old.number}` : `the save from ${old.at.slice(0, 16).replace('T', ' ')} UTC`;
        return keep(q, me, a.itemId, draft, old.content, `Restored ${from}`);
      }),
  },
};
