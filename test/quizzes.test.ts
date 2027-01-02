import { expect, it } from 'vitest';
import { suggest } from '../src/quizzes';
import { arrow, db, founder, join, notices, publish, ready, save, step, type Someone } from './helpers';

const question = (text: string, id?: number) => ({
  id,
  text,
  choices: [
    { text: 'Right', why: 'Because', right: true },
    { text: 'Wrong', why: 'No' },
  ],
});
const SAVE_QUIZ =
  'mutation($i: Int!, $z: Int, $q: JSON!) { saveQuiz(itemId: $i, quizId: $z, name: "Quiz", questions: $q) }';
const ATTEMPT = '{ id n score finishedAt questions }';
const take = (p: Someone, z: number) => p.ok(`mutation { takeQuiz(id: ${z}) ${ATTEMPT} }`).then((d) => d.takeQuiz);
const answer = (p: Someone, a: any, n: number, choice: number) =>
  p
    .ok(
      `mutation { answerQuestion(attemptId: ${a.id}, questionId: ${a.questions[n].id}, choice: ${choice}) ${ATTEMPT} }`,
    )
    .then((d) => d.answerQuestion);
const results = (p: Someone, z: number) =>
  p.ok(`{ quizResults(id: ${z}) { state score attempts version } }`).then((d) => d.quizResults);
async function setup() {
  const p = await founder(),
    learner = await join(p, 'VIEWER'),
    i = await ready(p);
  const z = (await p.ok(SAVE_QUIZ, { i, q: [question('One?'), question('Two?')] })).saveQuiz as number;
  await publish(p, i);
  return { p, learner, i, z };
}

it('goes from an assignment to a result', async () => {
  const { p, learner, z } = await setup();
  const give = `mutation { assignQuiz(id: ${z}, userIds: [${learner.id}], dueOn: "2030-01-01") }`;
  expect((await p.ok(give)).assignQuiz).toBe(1);
  expect((await p.ok(give)).assignQuiz).toBe(0);
  expect(await notices(learner)).toHaveLength(1);
  let a = await take(learner, z);
  // Nothing in the reply gives the answer away.
  expect(JSON.stringify(a)).not.toMatch(/Because|"right"/);
  a = await answer(learner, a, 0, 0);
  expect(a.questions[0].choices[0]).toEqual({ text: 'Right', why: 'Because', right: true });
  expect(a.questions[1].choices[0]).toEqual({ text: 'Right' });
  expect((await results(p, z))[0].state).toBe('IN_PROGRESS');
  expect((await take(learner, z)).id).toBe(a.id);
  await answer(learner, a, 0, 1); // too late to change it
  a = await answer(learner, a, 1, 1);
  expect(a).toMatchObject({ score: 50, finishedAt: expect.any(String) });
  const again = await take(learner, z);
  expect(again.n).toBe(2);
  expect(await results(p, z)).toEqual([{ state: 'COMPLETE', score: 50, attempts: 2, version: '1.0.0' }]);
  await p.fails(
    `mutation { unassignQuiz(assignmentId: ${(await p.ok(`{ quizResults(id: ${z}) { id } }`)).quizResults[0].id}) }`,
  );
});
it('keeps old results right when a quiz is edited', async () => {
  const { p, learner, i, z } = await setup();
  let a = await take(learner, z);
  a = await answer(learner, a, 0, 0);
  const { questions } = (await p.ok(`{ quizToEdit(id: ${z}) }`)).quizToEdit;
  await p.ok(SAVE_QUIZ, { i, z, q: [question('One, reworded?', questions[0].id)] });
  const same = await take(learner, z);
  expect(same.questions.map((x: any) => x.text)).toEqual(['One?', 'Two?']);
  await answer(learner, same, 1, 0);
  expect((await take(learner, z)).questions.map((x: any) => x.text)).toEqual(['One, reworded?']);
  const { rows } = await db.system((q) =>
    q.query('select text from questions where quiz_id = $1 and retired order by id', [z]),
  );
  expect(rows).toEqual([{ text: 'One?' }, { text: 'Two?' }]);
});
it('keeps answers, editing and other organisations apart', async () => {
  const { p, learner, i, z } = await setup(),
    stranger = await founder();
  expect((await learner.fails(`{ quizToEdit(id: ${z}) }`)).code).toBe('FORBIDDEN');
  expect((await learner.fails(`{ quizResults(id: ${z}) { state } }`)).code).toBe('FORBIDDEN');
  expect((await stranger.fails(`mutation { takeQuiz(id: ${z}) { id } }`)).code).toBe('NOT_FOUND');
  const a = await take(learner, z);
  await p.fails(`mutation { answerQuestion(attemptId: ${a.id}, questionId: ${a.questions[0].id}, choice: 0) { id } }`);
  for (const choices of [
    [],
    [{ text: 'A', right: true }],
    [{ text: 'A' }, { text: 'B' }],
    [{ text: 'A', right: true }, { text: 'a' }],
  ])
    await p.fails(SAVE_QUIZ, { i, q: [{ text: 'Q', choices }] });
});
it('can be assigned while publishing', async () => {
  const { p, learner, i, z } = await setup();
  await publish(p, i, { assign: [{ quizId: z, userIds: [learner.id], dueOn: '2030-01-01' }] });
  expect((await learner.ok('{ myAssignments { quiz version state dueOn } }')).myAssignments).toEqual([
    { quiz: 'Quiz', version: '1.1.0', state: 'NOT_STARTED', dueOn: '2030-01-01' },
  ]);
});
it('suggests questions whose answer is what the pathway says', async () => {
  const p = await founder(),
    i = await ready(p);
  await save(p, i, 2, {
    steps: [
      step('q', { kind: 'question', title: 'Is it urgent?' }),
      step('y', { title: 'See today' }),
      step('n', { title: 'Book a visit' }),
    ],
    arrows: [
      { ...arrow('q', 'y'), label: 'Yes' },
      { ...arrow('q', 'n'), label: 'No' },
    ],
  });
  const { suggestQuestions: s } = await p.ok(`{ suggestQuestions(itemId: ${i}) }`);
  expect(s).toHaveLength(2);
  expect(s[0].choices.find((c: any) => c.right).text).toBe('See today');
  await p.ok(SAVE_QUIZ, { i, q: s });
  expect(suggest({ steps: [], arrows: [], look: { background: 'plain', grid: true } })).toEqual([]);
});
