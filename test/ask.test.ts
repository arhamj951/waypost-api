import { afterEach, describe, expect, it } from 'vitest';
import { check, passagesOf, useWriter, type Found, type Writer } from '../src/ask';
import { parseDocument } from '../src/content';
import { arrow, db, founder, join, publish, ready, save, settle, step, type Someone } from './helpers';

const ask = (p: Someone, question: string) =>
  p
    .ok('mutation($q: String!) { ask(question: $q) { found answer byAi sources { itemId item track text } } }', {
      q: question,
    })
    .then((d) => d.ask);
async function clinic() {
  const p = await founder(),
    i = await ready(p, 'Asthma follow-up');
  await save(p, i, 2, {
    steps: [
      step('a', { title: 'Check inhaler technique', text: 'Ask the patient to show you.' }),
      step('b', { title: 'Book a review' }),
    ],
    arrows: [arrow('a', 'b')],
  });
  await p.ok('mutation { setAsk(on: true) }');
  await publish(p, i);
  return { p, i };
}
/** A pretend AI that remembers what it was sent. */
const pretend = (answer: (given: Found[]) => unknown) => {
  const seen: Found[][] = [];
  const w: Writer = {
    searchWords: async () => ['puffer', 'inhaler'],
    answer: async (_, given) => (seen.push(given), answer(given)),
  };
  useWriter(w);
  return seen;
};
afterEach(() => useWriter(null));

describe('ask the library', () => {
  it('without AI, shows matching passages and refuses what is not covered', async () => {
    const { p, i } = await clinic();
    const hit = await ask(p, "How do I check a patient's inhaler technique?");
    expect(hit).toMatchObject({ found: true, answer: '', byAi: false });
    expect(hit.sources[0]).toMatchObject({
      itemId: i,
      track: 'a',
      text: expect.stringContaining('Next: Book a review.'),
    });
    expect(await ask(p, 'How do I book a helicopter?')).toMatchObject({ found: false, sources: [] });
    expect((await p.ok('{ gaps { question times } }')).gaps).toEqual([
      { question: 'How do I book a helicopter?', times: 1 },
    ]);
  });
  it('answers from the passages it found, and names them', async () => {
    const { p } = await clinic();
    pretend(() => ({ found: true, answer: 'Ask them to show you.', why: 'The pathway says so.', sources: [1, 99] }));
    const a = await ask(p, 'puffer?');
    expect(a).toMatchObject({ found: true, byAi: true, answer: 'Ask them to show you.' });
    expect(a.sources).toHaveLength(1);
  });
  it('refuses without asking the AI when nothing matches', async () => {
    const { p } = await clinic();
    const seen = pretend(() => ({ found: true, answer: 'Made up', why: '', sources: [1] }));
    useWriter({ searchWords: async () => ['zebra'], answer: async (_, g) => (seen.push(g), null) });
    expect((await ask(p, 'zebra?')).found).toBe(false);
    expect(seen).toHaveLength(0);
  });
  it("never sends or shows another organisation's content", async () => {
    await clinic();
    const { p, i } = await clinic();
    const seen = pretend(() => ({ found: false, answer: '', why: '', sources: [] }));
    await ask(p, 'inhaler technique');
    expect(new Set(seen[0].map((s) => s.itemId))).toEqual(new Set([i]));
  });
  it('falls back to matching passages when the AI fails', async () => {
    const { p } = await clinic(),
      quiet = console.error;
    useWriter({ searchWords: () => Promise.reject(new Error('down')), answer: async () => null });
    console.error = () => {};
    const a = await ask(p, 'check inhaler technique');
    console.error = quiet;
    expect(a).toMatchObject({ found: true, byAi: false });
  });
  it('only uses what is published now', async () => {
    const { p, i } = await clinic();
    const { version } = await p.ok(`{ version(itemId: ${i}, which: DRAFT) { revision } }`);
    await save(p, i, version.revision, { steps: [step('a', { title: 'Zebra crossing' })] });
    expect((await ask(p, 'zebra crossing')).found).toBe(false);
    await publish(p, i);
    expect((await ask(p, 'zebra crossing')).found).toBe(true);
    await p.ok(`mutation { unpublish(itemId: ${i}) }`);
    expect((await ask(p, 'zebra crossing')).found).toBe(false);
  });
  it('is off until an admin switches it on, and forgets questions after 90 days', async () => {
    const p = await founder(),
      m = await join(p);
    expect((await p.fails('mutation { ask(question: "Hi") { found } }')).code).toBe('OFF');
    expect((await m.fails('mutation { setAsk(on: true) }')).code).toBe('FORBIDDEN');
    await p.ok('mutation { setAsk(on: true) }');
    await ask(p, 'Anything?');
    await db.system((q) => q.query(`update asks set at = now() - interval '91 days' where user_id = $1`, [p.id]));
    await settle();
    expect((await p.ok('{ gaps { times } }')).gaps).toEqual([]);
  });
});

it('an answer with no real source counts as no answer', () => {
  const given = [{ n: 1 } as Found];
  expect(check({ found: true, answer: 'Trust me', why: '', sources: [7] }, given).found).toBe(false);
  expect(check({ found: true, answer: ' ', why: '', sources: [1] }, given).found).toBe(false);
  expect(() => check({ answer: 'x' }, given)).toThrow();
});
it('cuts a document at its headings', () => {
  const t = (text: string) => [{ type: 'text', text }];
  const body = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: t('Before you start') },
      {
        type: 'bulletList',
        content: ['One', 'Two'].map((x) => ({ type: 'listItem', content: [{ type: 'paragraph', content: t(x) }] })),
      },
      { type: 'heading', attrs: { level: 2 }, content: t('After') },
      { type: 'paragraph', content: t('Done') },
    ],
  };
  expect(passagesOf(parseDocument({ body })).map((p) => p.text)).toEqual(['Before you start\nOne\nTwo', 'After\nDone']);
});
