import { expect, it } from 'vitest';
import { create, draft, founder, join, save, step } from './helpers';

it('keeps every save, and restoring one adds to the history', async () => {
  const p = await founder(),
    id = await create(p);
  await save(p, id, 1, { steps: [step('a', { title: 'First' })] });
  await save(p, id, 2, { steps: [step('a', { title: 'Second' })] });
  const list = async () => (await p.ok(`{ saves(itemId: ${id}) { id revision by why } }`)).saves;
  const before = await list();
  expect(before.map((s: any) => s.revision)).toEqual([3, 2, 1]);
  expect((await p.ok(`mutation { restore(itemId: ${id}, saveId: ${before[1].id}) }`)).restore).toBe(4);
  expect((await draft(p, id)).content.steps[0].title).toBe('First');
  const after = await list();
  expect(after).toHaveLength(4);
  expect(after[0].why).toMatch(/^Restored the save from/);
  const old = await p.ok(`{ version(itemId: ${id}, saveId: ${before[0].id}) { content } }`);
  expect(old.version.content.steps[0].title).toBe('Second');
});
it("won't open or restore a save through another item", async () => {
  const p = await founder(),
    a = await create(p),
    b = await create(p);
  const { saves } = await p.ok(`{ saves(itemId: ${a}) { id } }`);
  expect((await p.fails(`mutation { restore(itemId: ${b}, saveId: ${saves[0].id}) }`)).code).toBe('NOT_FOUND');
});
it('keeps history away from people who only read', async () => {
  const p = await founder(),
    reader = await join(p, 'VIEWER'),
    id = await create(p);
  expect((await reader.fails(`{ saves(itemId: ${id}) { id } }`)).code).toBe('NOT_FOUND');
});
