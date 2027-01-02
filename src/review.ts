import { log, Problem } from './accounts';
import { done, inOrg, iso, type Module, type Worker } from './context';
import type { Q } from './db';
import { accessOf, draftOf, open, type ItemRole } from './library';
import { tell } from './notices';
import { gates } from './publishing';

const colleague = async (q: Q, itemId: number, userId: number) => {
  const p = (
    await q.query<any>(
      `select m.user_id as "userId", u.name, m.role, m.role = 'ADMIN' or m.can_publish as "canPublish", p.role as "itemRole"
       from memberships m join users u on u.id = m.user_id left join item_people p on p.user_id = m.user_id and p.item_id = $1
       where m.user_id = $2`,
      [itemId, userId],
    )
  ).rows[0];
  if (!p) throw new Problem("That person isn't in your organisation.");
  return { name: p.name as string, access: accessOf(p as Worker, p.itemRole as ItemRole | null) };
};
/** Someone who's asked to comment or approve has to be able to see the draft. Only an editor can let them in. */
async function letIn(q: Q, me: Worker, itemId: number, userId: number, canEdit: boolean) {
  const p = await colleague(q, itemId, userId);
  if (p.access.canComment) return p;
  if (!canEdit) throw new Problem(`${p.name} can't see this draft. Ask an editor to add them.`);
  await q.query(
    `insert into item_people (org_id, item_id, user_id, role) values ($1, $2, $3, 'COMMENTER')
     on conflict (item_id, user_id) do update set role = 'COMMENTER'`,
    [me.orgId, itemId, userId],
  );
  return p;
}
const short = (t: string) => (t.length > 120 ? t.slice(0, 117) + '...' : t);

async function addComment(q: Q, me: Worker, a: any) {
  const { item, access } = await open(q, me, a.itemId, 'canComment');
  const text = a.text.trim();
  if (!text || text.length > 4000) throw new Problem('Write a comment of up to 4000 characters.');
  let parent: { id: number; parent_id: number | null; track: string | null } | undefined;
  if (a.parentId) {
    parent = (
      await q.query<any>('select id, parent_id, track from comments where id = $1 and item_id = $2', [
        a.parentId,
        a.itemId,
      ])
    ).rows[0];
    if (!parent || parent.parent_id) throw new Problem("That comment doesn't exist any more.", 'NOT_FOUND');
  }
  if (a.assigneeId) await letIn(q, me, a.itemId, a.assigneeId, access.canEdit);
  const { rows } = await q.query<{ id: number }>(
    `insert into comments (org_id, item_id, parent_id, track, user_id, text, urgency, assignee_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [
      me.orgId,
      a.itemId,
      parent?.id,
      parent ? parent.track : a.track,
      me.userId,
      text,
      a.urgency ?? 'NORMAL',
      a.assigneeId,
    ],
  );
  const link = `item/${a.itemId}/comments`;
  if (parent) {
    // A reply reopens the conversation, and goes to everyone in it.
    await q.query('update comments set resolved_at = null, resolved_by = null where id = $1', [parent.id]);
    const thread = await q.query<{ id: number }>(
      `select user_id as id from comments where id = $1 or parent_id = $1 union select assignee_id from comments where id = $1 and assignee_id is not null`,
      [parent.id],
    );
    const people = thread.rows.map((r) => r.id).filter((id) => id !== me.userId);
    await tell(q, me.orgId, people, `${me.name} replied on "${item.name}": "${short(text)}"`, link, a.itemId);
  } else if (a.assigneeId && a.assigneeId !== me.userId) {
    await tell(
      q,
      me.orgId,
      [a.assigneeId],
      `${me.name} gave you a comment on "${item.name}": "${short(text)}"`,
      link,
      a.itemId,
    );
  } else if (!a.assigneeId) {
    const owners = await q.query<{ id: number }>(
      `select user_id as id from item_people where item_id = $1 and role = 'OWNER' and user_id <> $2`,
      [a.itemId, me.userId],
    );
    await tell(
      q,
      me.orgId,
      owners.rows.map((r) => r.id),
      `${me.name} commented on "${item.name}": "${short(text)}"`,
      link,
      a.itemId,
    );
  }
  return rows[0].id;
}

const waiting = async (q: Q, itemId: number) =>
  (
    await q.query<any>(
      `select a.id, a.user_id as "userId", u.name, a.state, a.feedback, a.answered_at as "answeredAt", a.asked_at as "askedAt",
       a.state <> 'WAITING' and a.revision < v.revision as stale
       from approvals a join versions v on v.id = a.version_id and v.state = 'DRAFT' join users u on u.id = a.user_id
       where a.item_id = $1 order by a.id`,
      [itemId],
    )
  ).rows;

gates.push(
  async function commentsResolved(q, itemId) {
    const { rows } = await q.query<{ n: number }>(
      `select count(*)::int as n from comments c, orgs o where o.resolve_comments and c.item_id = $1 and c.parent_id is null and c.resolved_at is null`,
      [itemId],
    );
    const n = rows[0].n;
    return n
      ? [{ step: 'General', text: `Resolve ${n === 1 ? 'the open comment' : `all ${n} open comments`} first.` }]
      : [];
  },
  async function approved(q, itemId) {
    const { rows } = await q.query<{ needs: boolean }>('select needs_approval as needs from items where id = $1', [
      itemId,
    ]);
    if (!rows[0].needs) return [];
    const all = await waiting(q, itemId);
    if (!all.length) return [{ step: 'Approvals', text: 'Ask at least one person to approve this.' }];
    return all
      .filter((a) => a.state !== 'APPROVED' || a.stale)
      .map((a) => ({
        step: 'Approvals',
        text: a.stale
          ? `This changed after ${a.name} answered. Ask them again.`
          : a.state === 'CHANGES'
            ? `${a.name} asked for changes.`
            : `Waiting for ${a.name} to approve.`,
      }));
  },
);

export const review: Module = {
  types: /* GraphQL */ `
    enum Urgency {
      LOW
      NORMAL
      HIGH
    }
    enum ApprovalState {
      WAITING
      APPROVED
      CHANGES
    }
    type Comment {
      id: Int!
      parentId: Int
      "The step it's about, by tracking number. Null means the whole item."
      track: String
      userId: Int!
      by: String!
      text: String!
      urgency: Urgency!
      assigneeId: Int
      assignee: String
      resolvedBy: String
      at: String!
    }
    type Approval {
      id: Int!
      userId: Int!
      name: String!
      state: ApprovalState!
      feedback: String!
      askedAt: String!
      answeredAt: String
      "The draft changed after they answered."
      stale: Boolean!
    }
    type Approvals {
      required: Boolean!
      people: [Approval!]!
    }
    type Settings {
      resolveComments: Boolean!
    }
    extend type Query {
      comments(itemId: Int!): [Comment!]!
      approvals(itemId: Int!): Approvals!
      settings: Settings!
    }
    extend type Mutation {
      comment(itemId: Int!, text: String!, track: String, parentId: Int, urgency: Urgency, assigneeId: Int): Int!
      editComment(itemId: Int!, id: Int!, text: String!): Boolean!
      deleteComment(itemId: Int!, id: Int!): Boolean!
      resolveComment(itemId: Int!, id: Int!, on: Boolean!): Boolean!
      askForApproval(itemId: Int!, userIds: [Int!]!): Boolean!
      withdrawApproval(itemId: Int!, userId: Int!): Boolean!
      answerApproval(itemId: Int!, approve: Boolean!, feedback: String): Boolean!
      requireApproval(itemId: Int!, on: Boolean!): Boolean!
      setResolveComments(on: Boolean!): Boolean!
    }
  `,
  Query: {
    comments: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canSeeDraft');
        const { rows } = await q.query(
          `select c.id, c.parent_id as "parentId", c.track, c.user_id as "userId", u.name as by, c.text, c.urgency,
           c.assignee_id as "assigneeId", x.name as assignee, r.name as "resolvedBy", c.at
           from comments c join users u on u.id = c.user_id left join users x on x.id = c.assignee_id left join users r on r.id = c.resolved_by
           where c.item_id = $1 order by c.id`,
          [a.itemId],
        );
        return rows.map(iso);
      }),
    approvals: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canSeeDraft');
        const { rows } = await q.query<{ needs: boolean }>('select needs_approval as needs from items where id = $1', [
          a.itemId,
        ]);
        return { required: rows[0].needs, people: (await waiting(q, a.itemId)).map(iso) };
      }),
    settings: (_, ctx) =>
      inOrg(ctx, 'ANY', async (q) => (await q.query('select resolve_comments as "resolveComments" from orgs')).rows[0]),
  },
  Mutation: {
    comment: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => addComment(q, me, a)),
    editComment: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canComment');
          const text = a.text.trim();
          if (!text || text.length > 4000) throw new Problem('Write a comment of up to 4000 characters.');
          const { rows } = await q.query(
            'update comments set text = $1 where id = $2 and item_id = $3 and user_id = $4 returning id',
            [text, a.id, a.itemId, me.userId],
          );
          if (!rows.length) throw new Problem('You can only change your own comments.', 'FORBIDDEN');
        }),
      ),
    deleteComment: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canComment');
          const { rows } = await q.query<{ user_id: number; replies: boolean }>(
            `select c.user_id, exists (select from comments r where r.parent_id = c.id and r.user_id <> c.user_id) as replies
             from comments c where c.id = $1 and c.item_id = $2`,
            [a.id, a.itemId],
          );
          if (rows[0]?.user_id !== me.userId) throw new Problem('You can only delete your own comments.', 'FORBIDDEN');
          if (rows[0].replies) throw new Problem('Other people have replied. Resolve this comment instead.');
          await q.query('delete from comments where id = $1', [a.id]);
        }),
      ),
    resolveComment: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canComment');
          await q.query(
            `update comments set resolved_by = case when $3 then $4::int end, resolved_at = case when $3 then now() end
             where id = $1 and item_id = $2 and parent_id is null`,
            [a.id, a.itemId, a.on, me.userId],
          );
        }),
      ),
    askForApproval: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.itemId, 'canEdit');
          if (!a.userIds.length) throw new Problem('Choose at least one person.');
          const draft = await draftOf(q, a.itemId);
          for (const id of new Set<number>(a.userIds)) {
            await letIn(q, me, a.itemId, id, true);
            await q.query(
              `insert into approvals (org_id, item_id, version_id, user_id, asked_by) values ($1, $2, $3, $4, $5)
               on conflict (version_id, user_id) do update
               set state = 'WAITING', feedback = '', revision = null, answered_at = null, asked_by = excluded.asked_by, asked_at = now(), reminded_at = now()`,
              [me.orgId, a.itemId, draft.id, id, me.userId],
            );
          }
          await tell(
            q,
            me.orgId,
            a.userIds,
            `${me.name} asked you to approve "${item.name}".`,
            `item/${a.itemId}`,
            a.itemId,
          );
          await log(q, me.orgId, me.name, `asked for approval of "${item.name}"`);
        }),
      ),
    withdrawApproval: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canEdit');
          const draft = await draftOf(q, a.itemId);
          await q.query(`delete from approvals where version_id = $1 and user_id = $2 and state = 'WAITING'`, [
            draft.id,
            a.userId,
          ]);
        }),
      ),
    answerApproval: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.itemId, 'canSeeDraft');
          const draft = await draftOf(q, a.itemId, true);
          if ((a.feedback ?? '').length > 2000) throw new Problem('Feedback can be at most 2000 characters.');
          const { rows } = await q.query<{ asked_by: number }>(
            `update approvals set state = $1, feedback = $2, revision = $3, answered_at = now() where version_id = $4 and user_id = $5 returning asked_by`,
            [a.approve ? 'APPROVED' : 'CHANGES', (a.feedback ?? '').trim(), draft.revision, draft.id, me.userId],
          );
          if (!rows[0]) throw new Problem("You haven't been asked to approve this version.", 'FORBIDDEN');
          const said = a.approve ? 'approved' : 'asked for changes to';
          if (rows[0].asked_by !== me.userId)
            await tell(
              q,
              me.orgId,
              [rows[0].asked_by],
              `${me.name} ${said} "${item.name}".`,
              `item/${a.itemId}`,
              a.itemId,
            );
          await log(q, me.orgId, me.name, `${said} "${item.name}"`);
        }),
      ),
    requireApproval: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canManage');
          await q.query('update items set needs_approval = $2 where id = $1', [a.itemId, a.on]);
        }),
      ),
    setResolveComments: (a, ctx) =>
      done(
        inOrg(ctx, ['ADMIN'], async (q, me) => {
          await q.query('update orgs set resolve_comments = $1', [a.on]);
          await log(
            q,
            me.orgId,
            me.name,
            `${a.on ? 'made' : 'stopped making'} people resolve comments before publishing`,
          );
        }),
      ),
  },
};
