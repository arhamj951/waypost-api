import { forgetOldQuestions } from './ask';
import type { Db } from './db';
import { tell } from './notices';
import { carryOut, followUp, type Run } from './publishing';

/** 2027-01-22 as 22 Jan 2027. */
export const written = (on: string) =>
  new Date(`${on}T00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

const MAX_TRIES = 3;
const RUN = 'id, org_id, item_id, user_id, answers, todo, result';

let last: Promise<void> = Promise.resolve();
/** Do all the background work that's waiting. Calls queue up, so one process never does a job twice at once. */
export const work = (db: Db) =>
  (last = last.then(() => pass(db)).catch((e) => console.error('Background work failed', e)));

async function pass(db: Db) {
  await recover(db);
  for (let run = await claim(db); run; run = await claim(db)) await carryOut(db, run);
  await finishFollowUps(db);
  await remind(db);
  await remindApprovers(db);
  await forgetOldQuestions(db);
}

/** Take one due run. SKIP LOCKED lets several servers share the queue without taking the same run. */
const claim = (db: Db) =>
  db.system(
    async (q) =>
      (
        await q.query<Run>(
          `update publish_runs set status = 'RUNNING', started_at = now(), tries = tries + 1 where id = (
             select id from publish_runs where status = 'QUEUED' or (status = 'SCHEDULED' and scheduled_for <= now())
             order by id limit 1 for update skip locked) returning ${RUN}`,
        )
      ).rows[0],
  );

/** A run that stopped halfway changed nothing, because a release is one transaction. So it's safe to try again. */
const recover = (db: Db) =>
  db.system((q) =>
    q.query(
      `update publish_runs set status = case when tries < $1 then 'QUEUED' else 'FAILED' end,
       problem = case when tries < $1 then null else 'Publishing kept stopping. Nothing was changed.' end
       where status = 'RUNNING' and started_at < now() - interval '10 minutes'`,
      [MAX_TRIES],
    ),
  );

async function finishFollowUps(db: Db) {
  const { rows } = await db.system((q) =>
    q.query<Run>(
      `select ${RUN} from publish_runs where status = 'SUCCEEDED' and cardinality(todo) > 0 order by id limit 50`,
    ),
  );
  for (const run of rows)
    for (const name of run.todo)
      // A notice that fails to send never undoes a release. It's tried again on the next pass.
      await followUp(db, run, name).catch((e) => console.error(`Follow-up ${name} of run ${run.id} failed`, e));
}

/** Remind people before a review date. If several reminders are due at once, such as after a shutdown, send one. */
async function remind(db: Db) {
  const { rows } = await db.system((q) =>
    q.query<{ id: number; org_id: number }>(
      `select distinct i.id, i.org_id from items i, unnest(i.remind_days) d
       where i.status = 'PUBLISHED' and i.review_on is not null and i.review_on - d <= current_date
       and not exists (select from reminders_sent r where r.item_id = i.id and r.review_on = i.review_on and r.days = d) limit 200`,
    ),
  );
  for (const due of rows)
    await db.org(due.org_id, async (q) => {
      const sent = await q.query(
        `insert into reminders_sent (org_id, item_id, review_on, days)
         select org_id, id, review_on, d from items, unnest(remind_days) d where id = $1 and review_on - d <= current_date
         on conflict do nothing returning days`,
        [due.id],
      );
      if (!sent.rows.length) return;
      const item = (
        await q.query<{ name: string; on: string; users: number[] }>(
          `select name, review_on::text as on, remind_users as users from items where id = $1`,
          [due.id],
        )
      ).rows[0];
      await tell(
        q,
        due.org_id,
        item.users,
        `"${item.name}" is due for review on ${written(item.on)}.`,
        `item/${due.id}`,
        due.id,
      );
    });
}

/** Once a week, remind people who haven't answered a request for approval. */
async function remindApprovers(db: Db) {
  const due = `a.state = 'WAITING' and a.reminded_at < now() - interval '7 days' and v.state = 'DRAFT'`;
  const { rows } = await db.system((q) =>
    q.query<{ org_id: number }>(
      `select distinct a.org_id from approvals a join versions v on v.id = a.version_id where ${due}`,
    ),
  );
  for (const { org_id } of rows)
    await db.org(org_id, async (q) => {
      const late = await q.query<{ user_id: number; item_id: number; name: string }>(
        `update approvals a set reminded_at = now() from versions v, items i
         where v.id = a.version_id and i.id = a.item_id and ${due} returning a.user_id, a.item_id, i.name`,
      );
      for (const l of late.rows)
        await tell(
          q,
          org_id,
          [l.user_id],
          `"${l.name}" is still waiting for your approval.`,
          `item/${l.item_id}`,
          l.item_id,
        );
    });
}
