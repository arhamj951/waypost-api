import { Problem } from './accounts';
import { done, inOrg, type Module, type Worker } from './context';
import type { Q } from './db';
import { open } from './library';
import { tell } from './notices';

/** A timed lock ends this long after its holder's last change. */
const IDLE = `interval '10 minutes'`;
interface Lock {
  userId: number;
  name: string;
  tab: string;
  timed: boolean;
  until: Date | null;
}
/** The lock that counts right now. One that has run out is never returned, so nothing has to sweep them up. */
const current = async (q: Q, itemId: number) =>
  (
    await q.query<Lock>(
      `select l.user_id as "userId", u.name, l.tab, l.timed, case when l.timed then l.active_at + ${IDLE} end as until
       from locks l join users u on u.id = l.user_id where l.item_id = $1 and (not l.timed or l.active_at > now() - ${IDLE})`,
      [itemId],
    )
  ).rows[0] as Lock | undefined;

/** Refuse a change while somebody else, or another of your own tabs, holds the item. */
export async function checkLock(q: Q, me: Worker, itemId: number) {
  const lock = await current(q, itemId);
  if (!lock) return;
  if (lock.userId !== me.userId) throw new Problem(`${lock.name} is editing this right now.`, 'LOCKED');
  if (lock.tab !== me.tab) throw new Problem('You have this locked for editing in another tab.', 'LOCKED');
  await q.query('update locks set active_at = now() where item_id = $1', [itemId]);
}

export const locks: Module = {
  types: /* GraphQL */ `
    type Lock {
      by: String!
      mine: Boolean!
      "False when you hold it in a different tab."
      thisTab: Boolean!
      timed: Boolean!
      until: String
    }
    extend type Query {
      lock(itemId: Int!): Lock
    }
    extend type Mutation {
      "Stop anyone else changing this. A timed lock ends after 10 minutes without a change. Locking again moves your lock to this tab."
      lock(itemId: Int!, timed: Boolean!): Boolean!
      unlock(itemId: Int!): Boolean!
      askForLock(itemId: Int!): Boolean!
    }
  `,
  Query: {
    lock: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canSeeDraft');
        const l = await current(q, a.itemId);
        if (!l) return null;
        const mine = l.userId === me.userId;
        return { by: l.name, mine, thisTab: mine && l.tab === me.tab, timed: l.timed, until: l.until?.toISOString() };
      }),
  },
  Mutation: {
    lock: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canEdit');
          if (!me.tab) throw new Problem('This tab has no name. Reload the page.');
          // The condition and the write are one statement, so two people can't both win.
          const { rows } = await q.query(
            `insert into locks as l (item_id, org_id, user_id, tab, timed) values ($1, $2, $3, $4, $5)
             on conflict (item_id) do update set user_id = excluded.user_id, tab = excluded.tab, timed = excluded.timed, active_at = now()
             where l.user_id = excluded.user_id or (l.timed and l.active_at <= now() - ${IDLE}) returning item_id`,
            [a.itemId, me.orgId, me.userId, me.tab, a.timed],
          );
          if (!rows.length)
            throw new Problem(
              `${(await current(q, a.itemId))?.name ?? 'Someone else'} is editing this right now.`,
              'LOCKED',
            );
        }),
      ),
    unlock: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.itemId, 'canEdit');
          const l = await current(q, a.itemId);
          if (!l) return;
          if (l.userId !== me.userId) {
            if (me.role !== 'ADMIN') throw new Problem(`Only ${l.name} or an admin can unlock this.`, 'FORBIDDEN');
            await tell(q, me.orgId, [l.userId], `${me.name} unlocked "${item.name}".`, `item/${a.itemId}`, a.itemId);
          }
          await q.query('delete from locks where item_id = $1', [a.itemId]);
        }),
      ),
    askForLock: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.itemId, 'canEdit');
          const l = await current(q, a.itemId);
          if (!l || l.userId === me.userId) throw new Problem('This is free to edit now.');
          await tell(
            q,
            me.orgId,
            [l.userId],
            `${me.name} would like to edit "${item.name}".`,
            `item/${a.itemId}`,
            a.itemId,
          );
        }),
      ),
  },
};
