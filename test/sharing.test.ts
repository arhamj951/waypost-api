import { expect, it } from 'vitest';
import { founder, join, Person, publish, ready, save, step } from './helpers';

it('opens one item for anyone with the link, until the link is removed', async () => {
  const p = await founder(),
    i = await ready(p),
    visitor = new Person();
  const link = (which: string) =>
    p.ok(`mutation { createShareLink(itemId: ${i}, which: ${which}) }`).then((d) => d.createShareLink);
  const see = (t: string) => `{ shared(token: "${t}") { name state number content } }`;
  await p.fails(`mutation { createShareLink(itemId: ${i}, which: LIVE) }`);
  const draft = await link('DRAFT');
  await save(p, i, 2, { steps: [step('a', { items: [i] })] });
  expect((await visitor.ok(see(draft))).shared).toMatchObject({
    state: 'DRAFT',
    number: null,
    content: { steps: [{ items: [] }] },
  });
  await publish(p, i);
  const live = await link('LIVE');
  expect((await visitor.ok(see(live))).shared.number).toBe('1.0.0');
  const { shareLinks } = await p.ok(`{ shareLinks(itemId: ${i}) { id which opened } }`);
  expect(shareLinks).toMatchObject([
    { which: 'LIVE', opened: 1 },
    { which: 'DRAFT', opened: 1 },
  ]);
  await p.ok(`mutation { removeShareLink(itemId: ${i}, id: ${shareLinks[1].id}) }`);
  expect((await visitor.fails(see(draft))).code).toBe('NOT_FOUND');
  await p.ok(`mutation { unpublish(itemId: ${i}) }`);
  expect((await visitor.fails(see(live))).code).toBe('NOT_FOUND');
  expect((await visitor.fails(`{ item(id: ${i}) { name } }`)).code).toBe('SIGNED_OUT');
  expect((await (await join(p)).fails(`mutation { createShareLink(itemId: ${i}, which: DRAFT) }`)).code).toBe(
    'NOT_FOUND',
  );
});
