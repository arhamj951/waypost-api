import { log, Problem, type Role } from './accounts';
import { suggestNotes } from './compare';
import { attachedItems, isPathway, same, type Content, type Pathway } from './content';
import { done, inOrg, iso, type Module, type Worker } from './context';
import type { Db, Q } from './db';
import { addSave, draftOf, open, words, writable, type Version } from './library';
import { announce } from './live';
import { tell } from './notices';

const BUMPS = ['PATCH', 'MINOR', 'MAJOR'] as const;
type Bump = (typeof BUMPS)[number];
export interface Answers {
  bump: Bump;
  notes: string;
  authors: { id: number; name: string; credited: boolean }[];
  labels: string[];
  otherNames: string[];
  summary: string;
  reviewOn: string | null;
  remindDays: number[];
  remindUsers: number[];
  notify: 'NOBODY' | 'CONTRIBUTORS' | 'EVERYONE';
  alsoPublish: number[];
  scheduleFor: string | null;
  /** Quizzes to give people once it's live. */
  assign: { quizId: number; userIds: number[]; dueOn: string | null }[];
}
/** Something to put right, and the wizard step where it's put right. */
export interface Issue {
  step: string;
  text: string;
}
export interface Run {
  id: number;
  org_id: number;
  item_id: number;
  user_id: number;
  answers: Answers;
  todo: string[];
  result: { version?: string; attached?: number[] };
}

const ints = (v: unknown): number[] => (Array.isArray(v) ? [...new Set(v.filter((n) => Number.isInteger(n)))] : []);
const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !isNaN(Date.parse(v)) ? v : null);

/** Rebuild the wizard's answers from untrusted input. Only names of real colleagues are kept as authors. */
async function parseAnswers(q: Q, raw: any): Promise<Answers> {
  const people = new Map(
    (
      await q.query<{ id: number; name: string }>(
        'select u.id, u.name from memberships m join users u on u.id = m.user_id',
      )
    ).rows.map((p) => [p.id, p.name]),
  );
  const authors = (Array.isArray(raw?.authors) ? raw.authors : []).filter((a: any) => people.has(a?.id));
  const at = typeof raw?.scheduleFor === 'string' ? new Date(raw.scheduleFor) : null;
  return {
    bump: BUMPS.includes(raw?.bump) ? raw.bump : 'MINOR',
    notes: String(raw?.notes ?? '').trim(),
    authors: authors.map((a: any) => ({ id: a.id, name: people.get(a.id)!, credited: a.credited !== false })),
    labels: words(Array.isArray(raw?.labels) ? raw.labels.map(String) : [], 'labels'),
    otherNames: words(Array.isArray(raw?.otherNames) ? raw.otherNames.map(String) : [], 'other names'),
    summary: String(raw?.summary ?? '').trim(),
    reviewOn: day(raw?.reviewOn),
    remindDays: ints(raw?.remindDays).filter((n) => n >= 0 && n <= 366),
    remindUsers: ints(raw?.remindUsers).filter((id) => people.has(id)),
    notify: ['NOBODY', 'EVERYONE'].includes(raw?.notify) ? raw.notify : 'CONTRIBUTORS',
    alsoPublish: ints(raw?.alsoPublish),
    scheduleFor: at && !isNaN(+at) ? at.toISOString() : null,
    assign: (Array.isArray(raw?.assign) ? raw.assign.slice(0, 20) : [])
      .filter((x: any) => Number.isInteger(x?.quizId))
      .map((x: any) => ({
        quizId: x.quizId,
        userIds: ints(x.userIds).filter((id) => people.has(id)),
        dueOn: day(x.dueOn),
      })),
  };
}

const parts = (v: string) => v.split('.').map(Number) as [number, number, number];
export function nextNumber(last: string | null, bump: Bump) {
  if (!last) return '1.0.0';
  const [x, y, z] = parts(last);
  return bump === 'MAJOR' ? `${x + 1}.0.0` : bump === 'MINOR' ? `${x}.${y + 1}.0` : `${x}.${y}.${z + 1}`;
}
/** The highest number ever published, so a number is never used twice, even after unpublishing. */
async function lastNumber(q: Q, itemId: number) {
  const { rows } = await q.query<{ number: string }>(
    'select number from versions where item_id = $1 and number is not null',
    [itemId],
  );
  const order = (a: string, b: string) =>
    parts(a)
      .map((n, i) => n - parts(b)[i])
      .find((d) => d) ?? 0;
  return (
    rows
      .map((r) => r.number)
      .sort(order)
      .at(-1) ?? null
  );
}
const liveOf = async (q: Q, itemId: number) =>
  (
    await q.query<Version>(
      `select id, state, number, content, revision from versions where item_id = $1 and state = 'LIVE'`,
      [itemId],
    )
  ).rows[0] as Version | undefined;
const isEmpty = (c: Content) => (isPathway(c) ? !c.steps.length : !JSON.stringify(c.body).includes('"text":'));

/** Extra reasons not to publish, added by other features such as comments and approvals. */
type Gate = (q: Q, itemId: number, draft: Version) => Promise<Issue[]>;
export const gates: Gate[] = [];

/** Everything that has to be true before a release. Runs when Finish is pressed, and again just before the release. */
async function findIssues(q: Q, me: Worker, itemId: number, a: Answers, mode: 'PUBLISH' | 'REQUEST'): Promise<Issue[]> {
  const out: Issue[] = [];
  const add = (step: string, text: string) => out.push({ step, text });
  const { item, access } = await open(q, me, itemId);
  if (mode === 'PUBLISH' ? !access.canPublish : !access.canEdit) {
    add('Finish', `${mode === 'PUBLISH' ? 'You no longer have' : "You don't have"} permission to publish this.`);
    return out;
  }
  const draft = await draftOf(q, itemId);
  if (item.archived) add('General', 'Bring this back from the archive first.');
  if (isEmpty(draft.content)) add('General', "There's nothing to publish yet.");
  if (a.summary.length > 1000) add('General', 'A summary can be at most 1000 characters.');
  if (a.notes.length > 4000) add('Notes', 'Release notes can be at most 4000 characters.');
  if (a.reviewOn && a.reviewOn <= new Date().toISOString().slice(0, 10))
    add('Review', 'Choose a review date in the future.');
  if (a.reviewOn && a.remindDays.length && !a.remindUsers.length) add('Review', 'Choose who gets the reminders.');
  const attached = new Set(attachedItems(draft.content));
  for (const id of a.alsoPublish) {
    if (!attached.has(id)) add('General', "One of the chosen items isn't attached any more.");
    else {
      const other = await open(q, me, id).catch(() => null);
      if (!other?.access.canPublish) add('General', `You can't publish "${other?.item.name ?? 'an attached item'}".`);
      else if (isEmpty((await draftOf(q, id)).content)) add('General', `"${other.item.name}" is empty.`);
    }
  }
  if (mode === 'PUBLISH') for (const gate of gates) out.push(...(await gate(q, itemId, draft)));
  return out;
}

const stop = (issues: Issue[]) => {
  if (issues.length) throw new Problem(issues[0].text, 'ISSUES', { issues });
};
const RUN = `id, status, kind, problem, scheduled_for as "scheduledFor", finished_at as "finishedAt", result->>'version' as version`;
const findRun = async (q: Q, me: Worker, key: string) =>
  (await q.query<any>(`select ${RUN} from publish_runs where user_id = $1 and key = $2`, [me.userId, key])).rows[0];

/**
 * Turn a press of Finish into a run. The browser makes one key each time the wizard opens, so a double click or a
 * retried request gets the same run back. The work itself happens in the background.
 */
async function start(q: Q, me: Worker, itemId: number, key: string, raw: unknown, replaces: number | null) {
  const existing = await findRun(q, me, key);
  if (existing) return iso(existing);
  await writable(q, me, itemId);
  const a = await parseAnswers(q, raw);
  const issues = await findIssues(q, me, itemId, a, 'PUBLISH');
  if (a.scheduleFor && Date.parse(a.scheduleFor) < Date.now() + 60_000)
    issues.push({ step: 'Finish', text: 'Choose a time at least a minute from now.' });
  stop(issues);
  // Changing a scheduled release: the old one stays until this one takes its place.
  if (replaces) {
    const gone = await q.query(
      `update publish_runs set status = 'CANCELLED', finished_at = now() where id = $1 and item_id = $2 and status = 'SCHEDULED' returning id`,
      [replaces, itemId],
    );
    if (!gone.rows.length)
      throw new Problem(
        'That scheduled release has already started or been cancelled. Reload to see where it stands.',
        'ISSUES',
      );
  }
  const busy = await q.query(
    `select 1 from publish_runs where item_id = $1 and kind = 'PUBLISH' and status in ('SCHEDULED','QUEUED','RUNNING')`,
    [itemId],
  );
  if (busy.rows.length) throw new Problem('A release of this is already on its way.', 'ISSUES');
  const { rows } = await q.query<any>(
    `insert into publish_runs (org_id, item_id, user_id, key, kind, status, answers, scheduled_for)
     values ($1, $2, $3, $4, 'PUBLISH', $5, $6, $7) returning ${RUN}`,
    [me.orgId, itemId, me.userId, key, a.scheduleFor ? 'SCHEDULED' : 'QUEUED', JSON.stringify(a), a.scheduleFor],
  );
  return iso(rows[0]);
}

const publishersOf = async (q: Q, itemId: number) =>
  (
    await q.query<{ id: number; name: string }>(
      `select u.id, u.name from memberships m join users u on u.id = m.user_id
       left join item_people p on p.item_id = $1 and p.user_id = m.user_id
       where m.role = 'ADMIN' or (m.can_publish and (m.role = 'MANAGER' or p.role in ('OWNER','EDITOR'))) order by lower(u.name)`,
      [itemId],
    )
  ).rows;

/** For people who can't publish: keep their answers, and ask someone who can. That person finds the wizard filled in. */
async function request(q: Q, me: Worker, itemId: number, key: string, raw: unknown, to: number[], message: string) {
  const existing = await findRun(q, me, key);
  if (existing) return iso(existing);
  const item = await writable(q, me, itemId);
  const a = { ...(await parseAnswers(q, raw)), scheduleFor: null, alsoPublish: [] };
  const allowed = new Set((await publishersOf(q, itemId)).map((p) => p.id));
  const ask = ints(to).filter((id) => allowed.has(id));
  const issues = await findIssues(q, me, itemId, a, 'REQUEST');
  if (!ask.length) issues.push({ step: 'Finish', text: 'Choose at least one person to publish this.' });
  if (message.length > 1000) issues.push({ step: 'Finish', text: 'A message can be at most 1000 characters.' });
  stop(issues);
  for (const id of ask) await keepAnswers(q, me.orgId, itemId, id, a);
  await q.query('delete from publish_drafts where item_id = $1 and user_id = $2', [itemId, me.userId]);
  await q.query('update items set requested = true where id = $1', [itemId]);
  const { rows } = await q.query<any>(
    `insert into publish_runs (org_id, item_id, user_id, key, kind, status, answers, finished_at)
     values ($1, $2, $3, $4, 'REQUEST', 'SUCCEEDED', $5, now()) returning ${RUN}`,
    [me.orgId, itemId, me.userId, key, JSON.stringify(a)],
  );
  const note = message.trim() ? `: "${message.trim()}"` : '.';
  await tell(
    q,
    me.orgId,
    ask,
    `${me.name} asked you to publish "${item.name}"${note}`,
    `item/${itemId}/publish`,
    itemId,
  );
  await log(q, me.orgId, me.name, `asked for "${item.name}" to be published`);
  return iso(rows[0]);
}
const keepAnswers = (q: Q, orgId: number, itemId: number, userId: number, answers: unknown) =>
  q.query(
    `insert into publish_drafts (org_id, item_id, user_id, answers) values ($1, $2, $3, $4)
     on conflict (item_id, user_id) do update set answers = excluded.answers, at = now()`,
    [orgId, itemId, userId, JSON.stringify(answers)],
  );

/** Make one item's draft its live version, and start the next draft from it. */
async function release(q: Q, me: Worker, itemId: number, a: Pick<Answers, 'bump' | 'notes' | 'authors'>) {
  const draft = await draftOf(q, itemId, true);
  const number = nextNumber(await lastNumber(q, itemId), a.bump);
  const attached = (
    await q.query(
      `select v.item_id as "itemId", v.id as "versionId", v.number, i.name from versions v join items i on i.id = v.item_id
       where v.item_id = any ($1::int[]) and v.state = 'LIVE'`,
      [attachedItems(draft.content)],
    )
  ).rows;
  await q.query(`update versions set state = 'PAST' where item_id = $1 and state = 'LIVE'`, [itemId]);
  await q.query(
    `update versions set state = 'LIVE', number = $2, notes = $3, authors = $4, attached = $5, published_by = $6, published_at = now() where id = $1`,
    [draft.id, number, a.notes, JSON.stringify(a.authors), JSON.stringify(attached), me.userId],
  );
  const next = await q.query<{ id: number }>(
    `insert into versions (org_id, item_id, state, content, revision) values ($1, $2, 'DRAFT', $3, $4) returning id`,
    [me.orgId, itemId, JSON.stringify(draft.content), draft.revision + 1],
  );
  await addSave(q, me, itemId, next.rows[0].id, draft.revision + 1, draft.content, `Published ${number}`);
  await q.query(`update items set status = 'PUBLISHED', requested = false, updated_at = now() where id = $1`, [itemId]);
  return number;
}

/** What has to happen after a release. Other features add their own. */
export const followUps: Record<string, (q: Q, run: Run) => Promise<void>> = {
  async NOTIFY(q, run) {
    const { notify } = run.answers;
    if (notify === 'NOBODY') return;
    const { rows } = await q.query<{ id: number }>(
      notify === 'EVERYONE'
        ? 'select user_id as id from memberships where $1::int is not null'
        : 'select user_id as id from item_people where item_id = $1',
      [run.item_id],
    );
    const item = await q.query<{ name: string }>('select name from items where id = $1', [run.item_id]);
    const people = rows.map((r) => r.id).filter((id) => id !== run.user_id);
    await tell(
      q,
      run.org_id,
      people,
      `"${item.rows[0].name}" ${run.result.version} is published.`,
      `item/${run.item_id}`,
      run.item_id,
    );
  },
};

const GENERIC = 'Publishing failed and nothing was changed. Try again.';

/** Carry out one claimed run. Either everything in here lands or none of it does. */
export async function carryOut(db: Db, run: Run) {
  const fail = (problem: string) =>
    db.org(run.org_id, async (q) => {
      await q.query(`update publish_runs set status = 'FAILED', finished_at = now(), problem = $2 where id = $1`, [
        run.id,
        problem,
      ]);
      const item = await q.query<{ name: string }>('select name from items where id = $1', [run.item_id]);
      await tell(
        q,
        run.org_id,
        [run.user_id],
        `"${item.rows[0].name}" wasn't published. ${problem}`,
        `item/${run.item_id}/publish`,
        run.item_id,
      );
    });
  try {
    await db.org(run.org_id, async (q) => {
      const person = (
        await q.query<{ name: string; role: Role; can: boolean }>(
          `select u.name, m.role, m.role = 'ADMIN' or m.can_publish as can from memberships m join users u on u.id = m.user_id where m.user_id = $1`,
          [run.user_id],
        )
      ).rows[0];
      if (!person) throw new Problem('The person who started this has left the organisation.');
      const me: Worker = {
        tokenHash: '',
        email: '',
        userId: run.user_id,
        name: person.name,
        orgId: run.org_id,
        role: person.role,
        canPublish: person.can,
        tab: '',
      };
      const a = run.answers;
      // Always lock in the same order, so two releases that share an attachment queue up and never deadlock.
      await q.query('select id from items where id = any ($1::int[]) order by id for update', [
        [run.item_id, ...a.alsoPublish],
      ]);
      stop(await findIssues(q, me, run.item_id, a, 'PUBLISH'));
      const attached: number[] = [];
      for (const id of a.alsoPublish) {
        const live = await liveOf(q, id);
        if (live && same(live.content, (await draftOf(q, id)).content)) continue;
        await release(q, me, id, a);
        attached.push(id);
      }
      const version = await release(q, me, run.item_id, a);
      await q.query(
        `update items set labels = $2, other_names = $3, summary = $4, review_on = $5, remind_days = $6, remind_users = $7 where id = $1`,
        [run.item_id, a.labels, a.otherNames, a.summary, a.reviewOn, a.remindDays, a.remindUsers],
      );
      await q.query('delete from publish_drafts where item_id = $1', [run.item_id]);
      const { rows } = await q.query<{ name: string }>('select name from items where id = $1', [run.item_id]);
      await log(q, me.orgId, me.name, `published "${rows[0].name}" ${version}`);
      await q.query(
        `update publish_runs set status = 'SUCCEEDED', finished_at = now(), result = $2, todo = $3 where id = $1`,
        [run.id, JSON.stringify({ version, attached }), Object.keys(followUps)],
      );
    });
  } catch (e) {
    if (!(e instanceof Problem)) console.error(e);
    await fail(e instanceof Problem ? e.message : GENERIC);
  }
  for (const id of [run.item_id, ...run.answers.alsoPublish])
    announce({ itemId: id, what: 'published', by: '', tab: '' });
}

/** Do one follow-up, and cross it off in the same transaction. A retry can't repeat one that finished. */
export const followUp = (db: Db, run: Run, name: string) =>
  db.org(run.org_id, async (q) => {
    const { rows } = await q.query('select 1 from publish_runs where id = $1 and $2 = any (todo) for update', [
      run.id,
      name,
    ]);
    if (!rows.length) return;
    await followUps[name]?.(q, run);
    await q.query('update publish_runs set todo = array_remove(todo, $2) where id = $1', [run.id, name]);
  });

/** Everything the wizard needs when it opens. */
async function prepare(q: Q, me: Worker, itemId: number) {
  const { item, access } = await open(q, me, itemId, 'canEdit');
  const draft = await draftOf(q, itemId),
    live = await liveOf(q, itemId),
    last = await lastNumber(q, itemId);
  const saved = (
    await q.query<{ answers: Answers }>('select answers from publish_drafts where item_id = $1 and user_id = $2', [
      itemId,
      me.userId,
    ])
  ).rows[0];
  const about = (
    await q.query<any>('select labels, other_names, summary, remind_days, remind_users from items where id = $1', [
      itemId,
    ])
  ).rows[0];
  const people = (
    await q.query<{ id: number; name: string }>(
      `select u.id, u.name from item_people p join users u on u.id = p.user_id where p.item_id = $1 and p.role in ('OWNER','EDITOR') order by p.role desc, lower(u.name)`,
      [itemId],
    )
  ).rows;
  const before = (
    await q.query<{ authors: Answers['authors'] }>(`select authors from versions where id = $1`, [live?.id ?? null])
  ).rows[0];
  const linked = (
    await q.query<{ id: number; name: string; status: string; live: Content | null; draft: Content }>(
      `select i.id, i.name, i.status, (select content from versions where item_id = i.id and state = 'LIVE') as live, d.content as draft
       from items i join versions d on d.item_id = i.id and d.state = 'DRAFT' where i.id = any ($1::int[]) and not i.archived`,
      [attachedItems(draft.content)],
    )
  ).rows;
  const usedIn = await q.query<{ id: number; name: string }>(
    `select distinct i.id, i.name from items i join versions v on v.item_id = i.id, jsonb_array_elements(v.content->'steps') s
     where v.state in ('DRAFT','LIVE') and s->'items' @> to_jsonb($1::int) and i.id <> $1`,
    [itemId],
  );
  const suggested = isPathway(draft.content)
    ? suggestNotes((live?.content as Pathway) ?? null, draft.content)
    : live
      ? ''
      : 'First version.';
  const scheduled = (
    await q.query<any>(
      `select ${RUN}, answers from publish_runs where item_id = $1 and kind = 'PUBLISH' and status = 'SCHEDULED'`,
      [itemId],
    )
  ).rows[0];
  const fresh = {
    bump: 'MINOR',
    notes: '',
    authors: before?.authors ?? people.map((p) => ({ ...p, credited: true })),
    labels: about.labels,
    otherNames: about.other_names,
    summary: about.summary,
    reviewOn: null,
    remindDays: about.remind_days.length ? about.remind_days : [30, 7],
    remindUsers: about.remind_users.length ? about.remind_users : [me.userId],
    notify: 'CONTRIBUTORS',
    alsoPublish: [],
    scheduleFor: null,
    assign: [],
  };
  return {
    canPublish: access.canPublish,
    answers: scheduled?.answers ?? saved?.answers ?? fresh,
    resumed: !!saved,
    liveNumber: live?.number ?? null,
    unchanged: !!live && same(live.content, draft.content),
    next: Object.fromEntries(BUMPS.map((b) => [b, nextNumber(last, b)])),
    suggestedNotes: suggested,
    attached: linked
      .filter((l) => !l.live || !same(l.live, l.draft))
      .map((l) => ({ id: l.id, name: l.name, published: l.status === 'PUBLISHED' })),
    usedIn: usedIn.rows,
    publishers: await publishersOf(q, itemId),
    issues: (await Promise.all(gates.map((g) => g(q, itemId, draft)))).flat(),
    scheduled: scheduled ? iso({ ...scheduled, answers: undefined }) : null,
    name: item.name,
  };
}

export const publishing: Module = {
  types: /* GraphQL */ `
    type PublishRun {
      id: Int!
      kind: String!
      status: String!
      version: String
      problem: String
      scheduledFor: String
      finishedAt: String
    }
    type Issue {
      step: String!
      text: String!
    }
    type NamedItem {
      id: Int!
      name: String!
      published: Boolean
    }
    "Everything the publishing wizard needs when it opens."
    type PublishForm {
      name: String!
      canPublish: Boolean!
      answers: JSON!
      "True when these are answers somebody kept from last time."
      resumed: Boolean!
      liveNumber: String
      "The draft is the same as the live version."
      unchanged: Boolean!
      next: JSON!
      suggestedNotes: String!
      "Attached items with changes that aren't published."
      attached: [NamedItem!]!
      usedIn: [NamedItem!]!
      publishers: [Colleague!]!
      issues: [Issue!]!
      scheduled: PublishRun
    }
    extend type Query {
      publishForm(itemId: Int!): PublishForm!
      publishRun(id: Int!): PublishRun!
    }
    extend type Mutation {
      "key is made once each time the wizard opens. The same key always gives the same run."
      publish(itemId: Int!, key: String!, answers: JSON!, replaces: Int): PublishRun!
      requestPublish(itemId: Int!, key: String!, answers: JSON!, to: [Int!]!, message: String): PublishRun!
      cancelScheduled(id: Int!): Boolean!
      "Leave answers out to discard what was kept."
      keepPublishAnswers(itemId: Int!, answers: JSON): Boolean!
      unpublish(itemId: Int!): Boolean!
    }
  `,
  Query: {
    publishForm: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => prepare(q, me, a.itemId)),
    publishRun: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const run = (await q.query<any>(`select ${RUN}, item_id from publish_runs where id = $1`, [a.id])).rows[0];
        if (!run) throw new Problem("That release doesn't exist.", 'NOT_FOUND');
        await open(q, me, run.item_id, 'canSeeDraft');
        return iso(run);
      }),
  },
  Mutation: {
    publish: async (a, ctx) => {
      const go = () => inOrg(ctx, 'ANY', (q, me) => start(q, me, a.itemId, a.key, a.answers, a.replaces ?? null));
      // Two presses at the same instant: the database keeps one, and the second asks again to find it.
      const run = await go().catch((e) => (e?.code === '23505' ? go() : Promise.reject(e)));
      ctx.wake();
      return run;
    },
    requestPublish: (a, ctx) =>
      inOrg(ctx, 'ANY', (q, me) => request(q, me, a.itemId, a.key, a.answers, a.to, a.message ?? '')),
    cancelScheduled: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const run = (await q.query<{ item_id: number }>('select item_id from publish_runs where id = $1', [a.id]))
          .rows[0];
        if (!run) throw new Problem("That release doesn't exist.", 'NOT_FOUND');
        await open(q, me, run.item_id, 'canPublish');
        const { rows } = await q.query(
          `update publish_runs set status = 'CANCELLED', finished_at = now() where id = $1 and status = 'SCHEDULED' returning id`,
          [a.id],
        );
        if (!rows.length) throw new Problem('That release has already started.');
        return true;
      }),
    keepPublishAnswers: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.itemId, 'canEdit');
          if (a.answers) await keepAnswers(q, me.orgId, a.itemId, me.userId, await parseAnswers(q, a.answers));
          else await q.query('delete from publish_drafts where item_id = $1 and user_id = $2', [a.itemId, me.userId]);
        }),
      ),
    unpublish: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.itemId, 'canPublish');
          if (item.status !== 'PUBLISHED') throw new Problem("This isn't published.");
          await q.query(`update versions set state = 'PAST' where item_id = $1 and state = 'LIVE'`, [a.itemId]);
          await q.query(`update items set status = 'UNPUBLISHED', review_on = null, updated_at = now() where id = $1`, [
            a.itemId,
          ]);
          for (const f of onUnpublish) await f(q, a.itemId);
          await log(q, me.orgId, me.name, `unpublished "${item.name}"`);
        }),
      ),
  },
};
/** Clean-up that other features need when an item stops being published. */
export const onUnpublish: ((q: Q, itemId: number) => Promise<unknown>)[] = [];
