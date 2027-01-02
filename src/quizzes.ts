import { log, Problem } from './accounts';
import { isPathway, same, type Content } from './content';
import { done, inOrg, iso, type Module, type Worker } from './context';
import type { Q } from './db';
import { draftOf, open } from './library';
import { tell } from './notices';
import { followUps } from './publishing';

interface Choice {
  text: string;
  why: string;
  right: boolean;
}
interface Question {
  id: number;
  text: string;
  choices: Choice[];
}

function parseQuestion(raw: any, i: number): { id: number | null; text: string; choices: Choice[] } {
  const n = `Question ${i + 1}`,
    text = String(raw?.text ?? '').trim();
  const choices = (Array.isArray(raw?.choices) ? raw.choices : []).map((c: any) => ({
    text: String(c?.text ?? '').trim(),
    why: String(c?.why ?? '').trim(),
    right: c?.right === true,
  })) as Choice[];
  if (!text || text.length > 600) throw new Problem(`${n} needs text, up to 600 characters.`);
  if (choices.length < 2 || choices.length > 6) throw new Problem(`${n} needs 2 to 6 answers.`);
  if (choices.some((c) => !c.text || c.text.length > 300 || c.why.length > 600))
    throw new Problem(`${n} has an answer that's empty or too long.`);
  if (new Set(choices.map((c) => c.text.toLowerCase())).size < choices.length)
    throw new Problem(`${n} has the same answer twice.`);
  if (choices.filter((c) => c.right).length !== 1) throw new Problem(`Mark one right answer for question ${i + 1}.`);
  return { id: Number.isInteger(raw.id) ? raw.id : null, text, choices };
}

/** Load a quiz through its item, so the item's permissions decide who may touch it. */
async function openQuiz(q: Q, me: Worker, quizId: number, need?: 'canEdit') {
  const quiz = (
    await q.query<{ id: number; name: string; item_id: number }>(
      'select id, name, item_id from quizzes where id = $1 and not archived',
      [quizId],
    )
  ).rows[0];
  if (!quiz) throw new Problem("That quiz doesn't exist.", 'NOT_FOUND');
  return { quiz, ...(await open(q, me, quiz.item_id, need)) };
}
const questionsOf = async (q: Q, quizId: number) =>
  (
    await q.query<Question>(
      'select id, text, choices from questions where quiz_id = $1 and not retired order by pos, id',
      [quizId],
    )
  ).rows;

/**
 * Save a quiz. A question somebody has already been asked is never edited: it's set aside and a new one takes its
 * place. Old results keep showing what was really asked.
 */
async function saveQuiz(q: Q, me: Worker, a: any) {
  const { item } = await open(q, me, a.itemId, 'canEdit');
  const name = a.name.trim();
  if (!name || name.length > 140) throw new Problem('Enter a name for the quiz, up to 140 characters.');
  if (!Array.isArray(a.questions) || a.questions.length > 40)
    throw new Problem('A quiz can have at most 40 questions.');
  const next = a.questions.map(parseQuestion) as ReturnType<typeof parseQuestion>[];
  let id: number = a.quizId;
  if (id) {
    const { quiz } = await openQuiz(q, me, id, 'canEdit');
    if (quiz.item_id !== a.itemId) throw new Problem("That quiz doesn't exist.", 'NOT_FOUND');
    await q.query('update quizzes set name = $2 where id = $1', [id, name]);
  } else {
    id = (
      await q.query<{ id: number }>(
        'insert into quizzes (org_id, item_id, name, created_by) values ($1, $2, $3, $4) returning id',
        [me.orgId, a.itemId, name, me.userId],
      )
    ).rows[0].id;
    await log(q, me.orgId, me.name, `added a quiz to "${item.name}"`);
  }
  const old = new Map((await questionsOf(q, id)).map((x) => [x.id, x]));
  const asked = new Set(
    (
      await q.query<{ id: number }>('select distinct unnest(question_ids) as id from attempts where quiz_id = $1', [id])
    ).rows.map((r) => r.id),
  );
  const drop = (qid: number) =>
    asked.has(qid)
      ? q.query('update questions set retired = true where id = $1', [qid])
      : q.query('delete from questions where id = $1', [qid]);
  for (const [pos, n] of next.entries()) {
    const was = n.id !== null ? old.get(n.id) : undefined;
    if (was) old.delete(was.id);
    if (was && same([was.text, was.choices], [n.text, n.choices]))
      await q.query('update questions set pos = $2 where id = $1', [was.id, pos]);
    else {
      if (was) await drop(was.id);
      await q.query('insert into questions (org_id, quiz_id, pos, text, choices) values ($1, $2, $3, $4, $5)', [
        me.orgId,
        id,
        pos,
        n.text,
        JSON.stringify(n.choices),
      ]);
    }
  }
  for (const gone of old.keys()) await drop(gone);
  return id;
}

/** Give a quiz to people for the version that's live now. Doing it twice changes nothing. */
export async function assign(q: Q, orgId: number, by: number, quizId: number, userIds: number[], dueOn: string | null) {
  const quiz = (
    await q.query<{ name: string; item_id: number; version_id: number | null; n: number }>(
      `select z.name, z.item_id, (select id from versions where item_id = z.item_id and state = 'LIVE') as version_id,
       (select count(*)::int from questions where quiz_id = z.id and not retired) as n
       from quizzes z where z.id = $1 and not z.archived`,
      [quizId],
    )
  ).rows[0];
  if (!quiz?.version_id) throw new Problem('Publish this before you assign its quiz.');
  if (!quiz.n) throw new Problem('Add a question before you assign this quiz.');
  const { rows } = await q.query<{ user_id: number }>(
    `insert into assignments (org_id, quiz_id, user_id, version_id, due_on, assigned_by)
     select $1, $2, m.user_id, $3, $4, $5 from memberships m where m.user_id = any ($6::int[])
     on conflict (quiz_id, user_id, version_id) do nothing returning user_id`,
    [orgId, quizId, quiz.version_id, dueOn, by, userIds],
  );
  const due = dueOn ? ` It's due on ${dueOn}.` : '';
  await tell(
    q,
    orgId,
    rows.map((r) => r.user_id).filter((id) => id !== by),
    `You have a quiz to take: "${quiz.name}".${due}`,
    `quiz/${quizId}`,
    quiz.item_id,
  );
  return rows.length;
}

followUps.ASSIGN = async (q, run) => {
  for (const x of run.answers.assign ?? []) {
    const ok = await q.query(
      'select 1 from quizzes z where id = $1 and item_id = $2 and not archived and exists (select from questions where quiz_id = z.id and not retired)',
      [x.quizId, run.item_id],
    );
    if (ok.rows.length && x.userIds.length) await assign(q, run.org_id, run.user_id, x.quizId, x.userIds, x.dueOn);
  }
};

/** One attempt as its taker sees it. Right answers and explanations stay hidden until a question is answered. */
async function attemptView(q: Q, me: Worker, id: number) {
  const a = (
    await q.query<any>(
      `select a.id, a.n, a.question_ids, a.finished_at as "finishedAt", a.score, z.name, z.item_id as "itemId"
       from attempts a join quizzes z on z.id = a.quiz_id where a.id = $1 and a.user_id = $2`,
      [id, me.userId],
    )
  ).rows[0];
  if (!a) throw new Problem("That attempt doesn't exist.", 'NOT_FOUND');
  const { rows } = await q.query<Question & { choice: number | null }>(
    `select x.id, x.text, x.choices, w.choice from unnest($1::int[]) with ordinality o(id, n)
     join questions x on x.id = o.id left join answers w on w.question_id = x.id and w.attempt_id = $2 order by o.n`,
    [a.question_ids, id],
  );
  const questions = rows.map((r) => ({
    id: r.id,
    text: r.text,
    answered: r.choice,
    choices: r.choices.map((c) => (r.choice === null ? { text: c.text } : c)),
  }));
  return iso({ ...a, questions });
}

/** Carry on with an unfinished attempt, or start a new one. */
async function take(q: Q, me: Worker, quizId: number) {
  const given = (
    await q.query<{ id: number }>(
      'select id from assignments where quiz_id = $1 and user_id = $2 order by id desc limit 1',
      [quizId, me.userId],
    )
  ).rows[0];
  // Someone who was given a quiz can finish it, even if the pathway has since been unpublished.
  if (!given) await openQuiz(q, me, quizId);
  const going = (
    await q.query<{ id: number }>(
      'select id from attempts where quiz_id = $1 and user_id = $2 and finished_at is null',
      [quizId, me.userId],
    )
  ).rows[0];
  if (going) return attemptView(q, me, going.id);
  const ids = (await questionsOf(q, quizId)).map((x) => x.id);
  if (!ids.length) throw new Problem('This quiz has no questions yet.');
  const { rows } = await q.query<{ id: number }>(
    `insert into attempts (org_id, quiz_id, assignment_id, user_id, n, question_ids)
     select $1, $2, $3, $4, coalesce(max(n), 0) + 1, $5::int[] from attempts where quiz_id = $2 and user_id = $4 returning id`,
    [me.orgId, quizId, given?.id, me.userId, ids],
  );
  return attemptView(q, me, rows[0].id);
}

async function answer(q: Q, me: Worker, attemptId: number, questionId: number, choice: number) {
  const a = (
    await q.query<{ question_ids: number[]; finished_at: Date | null }>(
      'select question_ids, finished_at from attempts where id = $1 and user_id = $2 for update',
      [attemptId, me.userId],
    )
  ).rows[0];
  if (!a || !a.question_ids.includes(questionId))
    throw new Problem("That question isn't part of this quiz.", 'NOT_FOUND');
  const x = (await q.query<Question>('select choices from questions where id = $1', [questionId])).rows[0];
  if (!x.choices[choice]) throw new Problem('Choose one of the answers.');
  // The first answer stands. Sending another doesn't change it.
  await q.query(
    'insert into answers (org_id, attempt_id, question_id, choice, is_right) values ($1, $2, $3, $4, $5) on conflict do nothing',
    [me.orgId, attemptId, questionId, choice, x.choices[choice].right],
  );
  await q.query(
    `update attempts a set finished_at = now(), score = round(100.0 * s.hits / s.n) from
     (select count(*) as n, count(*) filter (where is_right) as hits from answers where attempt_id = $1) s
     where a.id = $1 and a.finished_at is null and s.n = cardinality(a.question_ids)`,
    [attemptId],
  );
  return attemptView(q, me, attemptId);
}

/** How far each person has got. The score is the last finished one, so a retake in progress doesn't hide it. */
const PROGRESS = `select g.id, g.quiz_id as "quizId", g.user_id, u.name as person, z.name as quiz, i.id as "itemId", i.name as item, v.number as version,
  g.due_on::text as "dueOn", f.score, (select count(*)::int from attempts t where t.assignment_id = g.id) as attempts,
  case when f.id is not null then 'COMPLETE' when g.due_on < current_date then 'OVERDUE'
       when exists (select from attempts t where t.assignment_id = g.id) then 'IN_PROGRESS' else 'NOT_STARTED' end as state
  from assignments g join users u on u.id = g.user_id join quizzes z on z.id = g.quiz_id join items i on i.id = z.item_id
  join versions v on v.id = g.version_id left join lateral
  (select t.id, t.score from attempts t where t.assignment_id = g.id and t.finished_at is not null order by t.n desc limit 1) f on true`;

/** Questions taken from the pathway's own branches, so the right answer is always what the pathway says. */
export function suggest(c: Content, max = 8) {
  if (!isPathway(c)) return [];
  const title = new Map(c.steps.map((s) => [s.id, s.title.trim()]));
  const out = c.steps
    .filter((s) => s.kind === 'question' && s.title.trim())
    .flatMap((s) =>
      c.arrows
        .filter((a) => a.from === s.id && a.label.trim() && title.get(a.to))
        .map((a) => {
          const right = title.get(a.to)!;
          const others = [
            ...new Set(c.steps.filter((x) => !['note', 'group', 'title'].includes(x.kind)).map((x) => x.title.trim())),
          ]
            .filter((t) => t && t !== right && t !== s.title.trim())
            .slice(0, 3);
          return { text: `${s.title.trim()} The answer is "${a.label.trim()}". What comes next?`, right, others };
        }),
    )
    .filter((x) => x.others.length)
    .slice(0, max);
  return out.map(({ text, right, others }, i) => {
    const choices = others.map((t) => ({ text: t, why: '', right: false }));
    choices.splice(i % (others.length + 1), 0, {
      text: right,
      why: 'This is the next step in the pathway.',
      right: true,
    });
    return { text, choices };
  });
}

export const quizzes: Module = {
  types: /* GraphQL */ `
    type Quiz {
      id: Int!
      itemId: Int!
      name: String!
      questions: Int!
    }
    type Attempt {
      id: Int!
      itemId: Int!
      name: String!
      n: Int!
      score: Int
      finishedAt: String
      "Each has its choices. The right one and the reasons appear once it's answered."
      questions: JSON!
    }
    enum Progress {
      NOT_STARTED
      IN_PROGRESS
      COMPLETE
      OVERDUE
    }
    type Assignment {
      id: Int!
      quizId: Int!
      quiz: String!
      itemId: Int!
      item: String!
      version: String!
      person: String!
      dueOn: String
      state: Progress!
      score: Int
      attempts: Int!
    }
    extend type Query {
      quizzes(itemId: Int!): [Quiz!]!
      "With the right answers, for people who can edit it."
      quizToEdit(id: Int!): JSON!
      suggestQuestions(itemId: Int!): JSON!
      quizResults(id: Int!): [Assignment!]!
      myAssignments: [Assignment!]!
    }
    extend type Mutation {
      saveQuiz(itemId: Int!, quizId: Int, name: String!, questions: JSON!): Int!
      archiveQuiz(itemId: Int!, id: Int!): Boolean!
      "Returns how many people were given it. Leave userIds out to give it to yourself."
      assignQuiz(id: Int!, userIds: [Int!], dueOn: String): Int!
      unassignQuiz(assignmentId: Int!): Boolean!
      takeQuiz(id: Int!): Attempt!
      answerQuestion(attemptId: Int!, questionId: Int!, choice: Int!): Attempt!
    }
  `,
  Query: {
    quizzes: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId);
        return (
          await q.query(
            `select id, item_id as "itemId", name, (select count(*)::int from questions x where x.quiz_id = z.id and not x.retired) as questions
             from quizzes z where item_id = $1 and not archived order by id`,
            [a.itemId],
          )
        ).rows;
      }),
    quizToEdit: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const { quiz } = await openQuiz(q, me, a.id, 'canEdit');
        return { id: quiz.id, itemId: quiz.item_id, name: quiz.name, questions: await questionsOf(q, quiz.id) };
      }),
    suggestQuestions: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canEdit');
        return suggest((await draftOf(q, a.itemId)).content);
      }),
    quizResults: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await openQuiz(q, me, a.id, 'canEdit');
        return (await q.query(`${PROGRESS} where g.quiz_id = $1 order by g.version_id desc, lower(u.name)`, [a.id]))
          .rows;
      }),
    myAssignments: (_, ctx) =>
      inOrg(
        ctx,
        'ANY',
        async (q, me) =>
          (
            await q.query(
              `${PROGRESS} where g.user_id = $1 order by (f.id is not null), g.due_on nulls last, g.id desc`,
              [me.userId],
            )
          ).rows,
      ),
  },
  Mutation: {
    saveQuiz: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => saveQuiz(q, me, a)),
    archiveQuiz: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await openQuiz(q, me, a.id, 'canEdit');
          await q.query('update quizzes set archived = true where id = $1', [a.id]);
        }),
      ),
    assignQuiz: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const others = a.userIds?.some((id: number) => id !== me.userId);
        await openQuiz(q, me, a.id, others ? 'canEdit' : undefined);
        const due = a.dueOn && /^\d{4}-\d\d-\d\d$/.test(a.dueOn) && !isNaN(Date.parse(a.dueOn)) ? a.dueOn : null;
        if (a.dueOn && !due) throw new Problem('Choose a real due date.');
        return assign(q, me.orgId, me.userId, a.id, a.userIds ?? [me.userId], due);
      }),
    unassignQuiz: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const g = (
            await q.query<{ quiz_id: number; started: boolean }>(
              'select quiz_id, exists (select from attempts t where t.assignment_id = g.id) as started from assignments g where id = $1',
              [a.assignmentId],
            )
          ).rows[0];
          if (!g) throw new Problem('That assignment no longer exists.', 'NOT_FOUND');
          await openQuiz(q, me, g.quiz_id, 'canEdit');
          if (g.started) throw new Problem("They've already started, so this can't be taken back.");
          await q.query('delete from assignments where id = $1', [a.assignmentId]);
        }),
      ),
    takeQuiz: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => take(q, me, a.id)),
    answerQuestion: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => answer(q, me, a.attemptId, a.questionId, a.choice)),
  },
};
