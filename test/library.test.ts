import { describe, expect, it } from 'vitest';
import { db, founder, join, type Person } from './helpers';

const step = (id: string, more: object = {}) => ({
  id,
  track: id,
  kind: 'step',
  title: id,
  x: 0,
  y: 0,
  w: 180,
  h: 60,
  ...more,
});
const arrow = (from: string, to: string) => ({ id: `${from}-${to}`, from, to });
const create = async (p: Person, type = 'PATHWAY', name = 'Welcome visit'): Promise<number> =>
  (await p.ok('mutation($t: ItemType!, $n: String!) { createItem(type: $t, name: $n) }', { t: type, n: name }))
    .createItem;
const SAVE = `mutation($i: Int!, $b: Int!, $c: JSON!, $f: Boolean) { savePathway(itemId: $i, base: $b, changes: $c, force: $f) { revision content } }`;
const save = (p: Person, i: number, b: number, c: object, f = false) =>
  p.ok(SAVE, { i, b, c, f }).then((d) => d.savePathway);
const draft = (p: Person, id: number) =>
  p.ok(`{ version(itemId: ${id}, which: DRAFT) { revision content } }`).then((d) => d.version);
const names = (p: Person, args = '') => p.ok(`{ items${args} { name } }`).then((d) => d.items.map((i: any) => i.name));

describe('library', () => {
  it('finds items by name, other name and label, and keeps stars personal', async () => {
    const admin = await founder(),
      other = await join(admin, 'MANAGER');
    const id = await create(admin, 'POLICY', 'Cleaning shared equipment');
    await create(admin, 'PATHWAY', '100% ready');
    await admin.ok(
      `mutation { updateItem(id: ${id}, otherNames: ["Wipe down", "wipe down"], labels: ["Safety"]) star(id: ${id}, on: true) }`,
    );
    expect(await names(admin, '(search: "wipe")')).toEqual(['Cleaning shared equipment']);
    expect(await names(admin, '(label: "Safety")')).toHaveLength(1);
    expect(await names(admin, '(search: "%")')).toEqual(['100% ready']);
    expect(await names(admin, '(starred: true)')).toHaveLength(1);
    expect(await names(other, '(starred: true)')).toHaveLength(0);
  });
  it('hides drafts from people who have no role on them', async () => {
    const admin = await founder(),
      reader = await join(admin, 'MEMBER');
    const id = await create(admin);
    expect(await names(reader)).toEqual([]);
    expect((await reader.fails(`{ item(id: ${id}) { name } }`)).code).toBe('NOT_FOUND');
    await admin.ok(`mutation { setItemPerson(itemId: ${id}, userId: ${reader.id}, role: COMMENTER) }`);
    expect((await reader.ok(`{ item(id: ${id}) { access { canEdit canComment canPublish } } }`)).item.access).toEqual({
      canEdit: false,
      canComment: true,
      canPublish: false,
    });
    expect((await reader.fails(SAVE, { i: id, b: 1, c: { steps: [step('a')] } })).code).toBe('FORBIDDEN');
  });
  it('never shows one organisation the items of another', async () => {
    const a = await founder(),
      b = await founder(),
      id = await create(a);
    for (const q of [
      `{ item(id: ${id}) { name } }`,
      `{ version(itemId: ${id}, which: DRAFT) { revision } }`,
      `{ itemPeople(itemId: ${id}) { name } }`,
      `mutation { updateItem(id: ${id}, name: "Mine now") }`,
      `mutation { star(id: ${id}, on: true) }`,
      `mutation { duplicateItem(id: ${id}, name: "Copy") }`,
    ])
      expect((await b.fails(q)).code).toBe('NOT_FOUND');
  });
  it('stops viewers creating and keeps the last owner', async () => {
    const admin = await founder(),
      viewer = await join(admin, 'VIEWER'),
      id = await create(admin);
    expect((await viewer.fails('mutation { createItem(type: PATHWAY, name: "X") }')).code).toBe('FORBIDDEN');
    const me = (await admin.ok('{ me { id } }')).me.id;
    expect((await admin.fails(`mutation { setItemPerson(itemId: ${id}, userId: ${me}) }`)).message).toMatch(
      'at least one owner',
    );
  });
});

describe('saving a pathway', () => {
  it('stores what changed, and nothing when nothing did', async () => {
    const p = await founder(),
      id = await create(p);
    const first = await save(p, id, 1, { steps: [step('a'), step('b')], arrows: [arrow('a', 'b')] });
    expect(first.revision).toBe(2);
    expect((await save(p, id, 2, { steps: [step('a')] })).revision).toBe(2);
    await save(p, id, 2, { removedSteps: ['b'] });
    expect((await draft(p, id)).content).toMatchObject({ steps: [{ id: 'a' }], arrows: [] });
  });
  it('merges edits to different steps and hands back the result', async () => {
    const a = await founder(),
      b = await join(a, 'MANAGER'),
      id = await create(a);
    await save(a, id, 1, { steps: [step('a'), step('b')] });
    await save(a, id, 2, { steps: [step('a', { title: 'From A' })] });
    const merged = await save(b, id, 2, { steps: [step('b', { title: 'From B' })] });
    expect(merged.content.steps.map((s: any) => s.title)).toEqual(['From A', 'From B']);
  });
  it('refuses to write over a colleague on the same step, unless told to', async () => {
    const a = await founder(),
      b = await join(a, 'MANAGER'),
      id = await create(a);
    await save(a, id, 1, { steps: [step('a')] });
    await save(a, id, 2, { steps: [step('a', { title: 'Theirs' })] });
    const c = { steps: [step('a', { title: 'Mine' })] };
    expect(await b.fails(SAVE, { i: id, b: 2, c })).toMatchObject({ code: 'CONFLICT', steps: ['a'], revision: 3 });
    expect((await draft(a, id)).content.steps[0].title).toBe('Theirs');
    expect((await save(b, id, 2, c, true)).revision).toBe(4);
  });
  it('drops unknown fields and refuses unsafe links', async () => {
    const p = await founder(),
      id = await create(p);
    await save(p, id, 1, { steps: [step('a', { onclick: 'x', kind: 'script', w: 9e9 })] });
    const s = (await draft(p, id)).content.steps[0];
    expect(s).toMatchObject({ kind: 'step', w: 4000 });
    expect(s.onclick).toBeUndefined();
    await p.fails(SAVE, {
      i: id,
      b: 2,
      c: { steps: [step('b', { links: [{ label: 'x', url: 'javascript:alert(1)' }] })] },
    });
  });
  it('copies steps with new ids and the same tracking numbers', async () => {
    const p = await founder(),
      id = await create(p);
    await save(p, id, 1, {
      steps: [step('g', { kind: 'group' }), step('a', { parent: 'g' }), step('b')],
      arrows: [arrow('a', 'b')],
    });
    const { duplicateItem } = await p.ok(`mutation { duplicateItem(id: ${id}, name: "Copy") }`);
    const { steps, arrows } = (await draft(p, duplicateItem)).content;
    expect(steps.map((s: any) => s.track)).toEqual(['g', 'a', 'b']);
    expect(steps[1].id).not.toBe('a');
    expect(steps[1].parent).toBe(steps[0].id);
    expect(arrows[0]).toMatchObject({ from: steps[1].id, to: steps[2].id });
  });
});

describe('saving a document', () => {
  const SAVE_DOC =
    'mutation($i: Int!, $b: Int!, $c: JSON!) { saveDocument(itemId: $i, base: $b, content: $c) { revision } }';
  const doc = (text: string, marks: object[] = []) => ({
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text, marks }] }] },
  });
  it('saves, refuses old copies and refuses anything unknown', async () => {
    const p = await founder(),
      i = await create(p, 'POLICY');
    await p.ok(SAVE_DOC, { i, b: 1, c: doc('One') });
    expect((await p.fails(SAVE_DOC, { i, b: 1, c: doc('Two') })).code).toBe('CONFLICT');
    await p.fails(SAVE_DOC, { i, b: 2, c: { body: { type: 'doc', content: [{ type: 'iframe' }] } } });
    await p.fails(SAVE_DOC, { i, b: 2, c: doc('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]) });
    await p.fails(SAVE, { i, b: 2, c: {} });
  });
});

it('the database itself refuses to change a published version', async () => {
  const p = await founder(),
    id = await create(p);
  await db.system((q) => q.query(`update versions set state = 'LIVE', number = '1.0.0' where item_id = $1`, [id]));
  await expect(
    db.system((q) => q.query(`update versions set content = '{}' where item_id = $1`, [id])),
  ).rejects.toThrow('cannot be changed');
});
