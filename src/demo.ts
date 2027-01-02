/**
 * Fill a demo organisation, by using the API the way people would.
 * Stop the server first: the built-in database allows one program at a time.
 *
 * Everything in it is made up to show how Waypost works. None of it is medical advice.
 */
import { mkdirSync } from 'node:fs';
import { acceptInvite, readSession, signIn, signUp } from './accounts';
import { run } from './api';
import { openLocal, openServer } from './db';
import { work } from './jobs';

const PASSWORD = 'waypost-demo';
const PEOPLE = {
  admin: ['Sana Malik', 'ADMIN'],
  manager: ['Bilal Khan', 'MANAGER'],
  member: ['Hira Aslam', 'MEMBER'],
  viewer: ['Omar Farooq', 'VIEWER'],
} as const;

const url = process.env.DATABASE_URL;
if (!url) mkdirSync('data', { recursive: true });
const db = url ? await openServer(url) : await openLocal('data/postgres');

const as = (token: string) => async (query: string, variables?: Record<string, unknown>) => {
  const me = await readSession(db, token);
  const r = await run({ db, me, tab: 'demo', setSession() {}, wake() {} }, query, variables);
  if (r.errors) throw new Error(r.errors[0].message);
  return r.data as any;
};
type Call = ReturnType<typeof as>;

const at = (who: string) => `${who}@demo.test`;
async function arrive() {
  const exists = (
    await db.system((q) => q.query<{ n: number }>('select 1 as n from users where email = $1', [at('admin')]))
  ).rows.length;
  const admin = as(
    exists
      ? await signIn(db, at('admin'), PASSWORD)
      : await signUp(db, {
          name: PEOPLE.admin[0],
          email: at('admin'),
          password: PASSWORD,
          organisation: 'Demo Clinic',
        }),
  );
  const { members } = await admin('{ members { email } }');
  const out: Record<string, Call> = { admin };
  for (const who of ['manager', 'member', 'viewer'] as const) {
    if (!members.some((m: any) => m.email === at(who))) {
      const { invite } = await admin(`mutation { invite(email: "${at(who)}", role: ${PEOPLE[who][1]}) }`);
      await acceptInvite(db, invite, PEOPLE[who][0], PASSWORD);
    }
    out[who] = as(await signIn(db, at(who), PASSWORD));
  }
  return out as Record<keyof typeof PEOPLE, Call>;
}

const SIZE: Record<string, [number, number]> = {
  question: [260, 96],
  criteria: [320, 210],
  title: [420, 56],
  note: [230, 110],
  end: [240, 76],
};
/** A step centred on x. */
const step = (id: string, title: string, x: number, y: number, more: any = {}) => {
  const [w, h] = SIZE[more.kind] ?? [240, 84];
  return { id, title, kind: 'step', w, h, x: x - (more.w ?? w) / 2, y, ...more };
};
const arrow = (from: string, to: string, label = '', more: object = {}) => ({
  id: `${from}-${to}`,
  from,
  to,
  label,
  ...more,
});
const evidence = (id: string, title: string, text: string) => [
  { id, title, text, refs: ['Made-up reference for the demo, 2026'] },
];

const asthma = {
  steps: [
    step('title', 'Asthma review visit', 400, 0, { kind: 'title' }),
    step('who', "Who it's for", 400, 90, {
      kind: 'criteria',
      include: ['Adults with an asthma diagnosis', 'Booked for a yearly review'],
      exclude: ['Anyone struggling to breathe now', 'Children'],
    }),
    step('ask', 'Ask about the last 4 weeks', 400, 350, {
      text: 'Daytime symptoms, waking at night, and how often the reliever is used.',
      checklist: ['Symptoms in the day', 'Waking at night', 'Reliever use', 'Time off work or school'],
      evidence: evidence(
        'e1',
        'Why four weeks',
        'People remember the last month well enough to answer. This is example text.',
      ),
    }),
    step('control', 'Is their asthma well controlled?', 400, 550, { kind: 'question' }),
    step('same', 'Keep the same plan', 160, 720, { colour: 'green' }),
    step('technique', 'Check inhaler technique', 640, 720, {
      colour: 'yellow',
      text: 'Ask them to show you how they use it. Correct one thing at a time.',
      checklist: ['Shakes it first', 'Breathes out fully', 'Breathes in slowly', 'Holds for 10 seconds'],
    }),
    step('better', 'Was technique the problem?', 640, 890, { kind: 'question' }),
    step('doctor', 'Ask the doctor to review treatment', 860, 1070, { colour: 'red', h: 96 }),
    step('plan', 'Update the written action plan', 400, 1070, { text: 'Give them a copy to take home.' }),
    step('end', 'Book the next review', 400, 1210, { kind: 'end' }),
    step('note', 'Bring the spare inhaler from the cupboard for the demonstration.', 960, 720, { kind: 'note' }),
  ],
  arrows: [
    arrow('who', 'ask'),
    arrow('ask', 'control'),
    arrow('control', 'same', 'Yes', { fromSide: 'left' }),
    arrow('control', 'technique', 'No', { fromSide: 'right' }),
    arrow('technique', 'better'),
    arrow('better', 'plan', 'Yes', { fromSide: 'left' }),
    arrow('better', 'doctor', 'No', { fromSide: 'right' }),
    arrow('same', 'plan'),
    arrow('doctor', 'plan', '', { fromSide: 'left', toSide: 'right', dashed: true }),
    arrow('plan', 'end'),
  ],
};
const referral = {
  steps: [
    step('sent', 'Send the referral', 320, 0, {
      checklist: ['Reason for referral', 'Current medicines', 'Best phone number'],
    }),
    step('group', 'While waiting', 320, 130, { kind: 'group', w: 660, h: 300 }),
    step('heard', 'Has the clinic replied within 2 weeks?', 320, 180, { kind: 'question', parent: 'group' }),
    step('call', 'Call the clinic', 490, 320, { parent: 'group', colour: 'yellow', w: 220 }),
    step('tell', 'Tell the patient the date', 150, 320, { parent: 'group', colour: 'green', w: 220 }),
    step('done', 'Close the referral', 320, 480, { kind: 'end' }),
  ],
  arrows: [
    arrow('sent', 'heard'),
    arrow('heard', 'tell', 'Yes', { fromSide: 'left' }),
    arrow('heard', 'call', 'No', { fromSide: 'right' }),
    arrow('tell', 'done'),
    arrow('call', 'done', 'Once they reply', { dashed: true }),
  ],
};
const falls = {
  steps: [
    step('q', 'Any falls in the last year?', 320, 0, { kind: 'question' }),
    step('no', 'Ask again next year', 120, 160, { colour: 'green', w: 220 }),
    step('yes', 'Watch them stand up and walk', 520, 160, { w: 260 }),
  ],
  arrows: [arrow('q', 'no', 'No', { fromSide: 'left' }), arrow('q', 'yes', 'Yes', { fromSide: 'right' })],
};

const t = (text: string, ...marks: string[]) => ({
  type: 'text',
  text,
  ...(marks.length && { marks: marks.map((type) => ({ type })) }),
});
const p = (...content: any[]) => ({
  type: 'paragraph',
  content: content.map((c) => (typeof c === 'string' ? t(c) : c)),
});
const h = (text: string, level = 2) => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const list = (type: string, item: string, rows: string[]) => ({
  type,
  content: rows.map((r) => ({
    type: item,
    ...(item === 'taskItem' && { attrs: { checked: false } }),
    content: [p(r)],
  })),
});
const table = (...rows: string[][]) => ({
  type: 'table',
  content: rows.map((r, i) => ({
    type: 'tableRow',
    content: r.map((c) => ({ type: i ? 'tableCell' : 'tableHeader', content: [p(c)] })),
  })),
});
const doc = (...content: any[]) => ({ body: { type: 'doc', content }, page: { size: 'A4', landscape: false } });
const inhaler = doc(
  p('Use this whenever someone shows you how they take their inhaler. ', t('Watch first, then correct.', 'bold')),
  h('Before you start'),
  list('bulletList', 'listItem', [
    'Wash your hands.',
    'Have a placebo inhaler ready.',
    'Ask them to use it as they do at home.',
  ]),
  h('What to look for'),
  table(
    ['Step', 'Common problem', 'What to say'],
    ['Shaking it', 'Forgotten', 'Shake it every time'],
    ['Breathing in', 'Too fast', 'Slow and steady'],
    ['Holding', 'Too short', 'Count to ten'],
  ),
  h('Afterwards'),
  list('taskList', 'taskItem', ['Write down what you corrected', 'Offer a spacer', 'Check again at the next visit']),
);
const fridge = doc(
  p('Vaccines that get too warm or too cold may stop working. Check the fridge twice a day.'),
  h('Each check'),
  list('orderedList', 'listItem', [
    'Read the current, highest and lowest temperature.',
    'Write all three on the log.',
    'Reset the thermometer.',
  ]),
  h('If a reading is out of range'),
  list('orderedList', 'listItem', [
    'Keep the door shut.',
    'Label the stock "Do not use".',
    'Tell the practice manager straight away.',
  ]),
);
const hygiene = doc(
  p('Everyone who works here follows this policy, including visitors on placement.'),
  h('When to clean your hands'),
  list('bulletList', 'listItem', [
    'Before touching a patient',
    'After touching a patient',
    'After touching anything near them',
  ]),
);

const people = await arrive();
const { admin, manager, member } = people;
const id = Object.fromEntries(
  (await admin('{ members { id email } }')).members.map((m: any) => [m.email.split('@')[0], m.id]),
) as Record<keyof typeof PEOPLE, number>;
const sizes = (await admin('{ items { id } }')).items.length;
if (sizes) console.log(`Demo Clinic already has ${sizes} items, so nothing was added.`);
else {
  const create = async (type: string, name: string, content: any, about: object = {}) => {
    const i = (
      await admin('mutation($t: ItemType!, $n: String!) { createItem(type: $t, name: $n) }', { t: type, n: name })
    ).createItem as number;
    await admin(
      type === 'PATHWAY'
        ? 'mutation($i: Int!, $c: JSON!) { savePathway(itemId: $i, base: 1, changes: $c) { revision } }'
        : 'mutation($i: Int!, $c: JSON!) { saveDocument(itemId: $i, base: 1, content: $c) { revision } }',
      { i, c: content },
    );
    await admin(
      'mutation($id: Int!, $l: [String!], $s: String, $o: [String!]) { updateItem(id: $id, labels: $l, summary: $s, otherNames: $o) }',
      { id: i, ...about },
    );
    return i;
  };
  let key = 0;
  const soon = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const publish = async (i: number, more: object = {}) => {
    const { publishForm: f } = await admin(`{ publishForm(itemId: ${i}) { answers suggestedNotes } }`);
    await admin('mutation($i: Int!, $k: String!, $a: JSON!) { publish(itemId: $i, key: $k, answers: $a) { id } }', {
      i,
      k: `demo-${Date.now()}-${++key}`,
      a: { ...f.answers, notes: f.suggestedNotes, reviewOn: soon(180), ...more },
    });
    await work(db);
  };
  const change = async (i: number, changes: object) => {
    const { version } = await admin(`{ version(itemId: ${i}, which: DRAFT) { revision } }`);
    await admin(
      'mutation($i: Int!, $b: Int!, $c: JSON!) { savePathway(itemId: $i, base: $b, changes: $c) { revision } }',
      { i, b: version.revision, c: changes },
    );
  };

  await admin('mutation { setAsk(on: true) }');
  const technique = await create('PROCEDURE', 'Inhaler technique check', inhaler, {
    l: ['Respiratory'],
    s: 'How to watch and correct inhaler use.',
    o: ['Puffer check'],
  });
  await publish(technique);
  const fridgeId = await create('PROTOCOL', 'Vaccine fridge checks', fridge, {
    l: ['Safety', 'Vaccines'],
    s: 'Twice-daily checks, and what to do when a reading is wrong.',
  });
  await publish(fridgeId, { reviewOn: soon(20) });
  const policy = await create('POLICY', 'Hand hygiene', hygiene, {
    l: ['Safety'],
    s: 'When and how to clean your hands.',
  });
  await publish(policy);

  const review = await create('PATHWAY', 'Asthma review visit', asthma, {
    l: ['Respiratory', 'Nursing'],
    s: 'The yearly review, from first question to next appointment.',
    o: ['Asthma check-up'],
  });
  await admin(`mutation($id: Int!, $u: Int!) { setItemPerson(itemId: $id, userId: $u, role: EDITOR) }`, {
    id: review,
    u: id.member,
  });
  await publish(review);
  const find = (name: string) => asthma.steps.find((s) => s.id === name)!;
  await change(review, {
    steps: [
      { ...find('technique'), items: [technique] },
      {
        ...find('ask'),
        title: 'Ask about the last 4 weeks and triggers',
        checklist: [...find('ask').checklist, 'Smoke, pets or pollen'],
      },
      step('spacer', 'Offer a spacer', 960, 890, { colour: 'blue', text: 'It makes an inhaler easier to use.' }),
    ],
    arrows: [arrow('better', 'spacer', 'No', { fromSide: 'right', toSide: 'left' }), arrow('spacer', 'doctor')],
    removedArrows: ['better-doctor'],
  });
  const quiz = (await admin('query($i: Int!) { suggestQuestions(itemId: $i) }', { i: review })).suggestQuestions.slice(
    0,
    4,
  );
  const { saveQuiz } = await admin(
    'mutation($i: Int!, $q: JSON!) { saveQuiz(itemId: $i, name: "Asthma review basics", questions: $q) }',
    { i: review, q: quiz },
  );
  await publish(review, {
    assign: [{ quizId: saveQuiz, userIds: [id.member, id.viewer], dueOn: soon(14) }],
  });
  await change(review, {
    steps: [{ ...find('same'), text: 'Repeat the prescription and praise good control.' }],
    removedSteps: ['note'],
  });
  await member(
    'mutation($i: Int!) { comment(itemId: $i, track: "ask", text: "Should we ask about exercise here too?", urgency: NORMAL) }',
    { i: review },
  );
  await manager(
    'mutation($i: Int!, $u: Int!) { comment(itemId: $i, track: "doctor", text: "Which doctor covers this on Fridays?", urgency: HIGH, assigneeId: $u) }',
    { i: review, u: id.member },
  );
  await admin('mutation($i: Int!, $u: [Int!]!) { askForApproval(itemId: $i, userIds: $u) }', {
    i: review,
    u: [id.manager],
  });

  const refer = await create('PATHWAY', 'Referral follow-up', referral, {
    l: ['Front desk'],
    s: 'Makes sure no referral is forgotten.',
  });
  await publish(refer);
  await create('PATHWAY', 'Falls check', falls, { l: ['Nursing'], s: 'A first draft.' });
  for (const i of [review, technique]) await admin(`mutation { star(id: ${i}, on: true) }`);
  await manager('mutation { ask(question: "How do I check a patient\'s inhaler technique?") { found } }');
  await manager('mutation { ask(question: "How do I order a new stethoscope?") { found } }');
  console.log('Demo Clinic is ready.');
}
console.log(`Sign in as ${Object.keys(PEOPLE).map(at).join(', ')}. The password is ${PASSWORD}.`);
await db.close();
