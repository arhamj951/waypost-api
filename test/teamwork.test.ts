import { describe, expect, it } from 'vitest';
import {
  db,
  draft,
  founder,
  join,
  newKey,
  publish,
  PUBLISH,
  ready,
  save,
  SAVE,
  settle,
  step,
  url,
  type Someone,
} from './helpers';

const notices = async (p: Someone) => (await p.ok('{ notices { text } }')).notices.map((n: any) => n.text);
const rename = (title: string) => ({ steps: [step('a', { title })] });

describe('comments', () => {
  it('gives a comment to someone, lets them in, and tells them', async () => {
    const p = await founder(),
      helper = await join(p),
      i = await ready(p);
    await p.ok(
      `mutation { comment(itemId: ${i}, text: "Is this right?", track: "a", urgency: HIGH, assigneeId: ${helper.id}) }`,
    );
    const { comments } = await helper.ok(`{ comments(itemId: ${i}) { id track urgency assignee resolvedBy } }`);
    expect(comments).toMatchObject([{ track: 'a', urgency: 'HIGH', assignee: helper.name, resolvedBy: null }]);
    expect(await notices(helper)).toHaveLength(1);
    await helper.ok(`mutation { comment(itemId: ${i}, text: "Yes", parentId: ${comments[0].id}) }`);
    expect((await notices(p))[0]).toContain('replied');
    await helper.ok(`mutation { resolveComment(itemId: ${i}, id: ${comments[0].id}, on: true) }`);
  });
  it('only lets people change their own', async () => {
    const p = await founder(),
      other = await join(p, 'MANAGER'),
      i = await ready(p);
    const { comment } = await p.ok(`mutation { comment(itemId: ${i}, text: "Mine") }`);
    expect((await other.fails(`mutation { editComment(itemId: ${i}, id: ${comment}, text: "Yours") }`)).code).toBe(
      'FORBIDDEN',
    );
    expect((await other.fails(`mutation { deleteComment(itemId: ${i}, id: ${comment}) }`)).code).toBe('FORBIDDEN');
    await other.ok(`mutation { comment(itemId: ${i}, text: "Reply", parentId: ${comment}) }`);
    await p.fails(`mutation { deleteComment(itemId: ${i}, id: ${comment}) }`);
  });
  it('can hold up publishing until they are resolved', async () => {
    const p = await founder(),
      i = await ready(p);
    await p.ok('mutation { setResolveComments(on: true) }');
    const { comment } = await p.ok(`mutation { comment(itemId: ${i}, text: "Wait") }`);
    expect((await p.fails(PUBLISH, { i, k: newKey(), a: {} })).message).toMatch('Resolve the open comment');
    await p.ok(`mutation { resolveComment(itemId: ${i}, id: ${comment}, on: true) }`);
    expect((await publish(p, i)).status).toBe('SUCCEEDED');
  });
});

describe('approvals', () => {
  it('holds publishing until the latest draft is approved', async () => {
    const p = await founder(),
      boss = await join(p),
      i = await ready(p);
    const blocked = async () => (await p.fails(PUBLISH, { i, k: newKey(), a: {} })).message;
    await p.ok(`mutation { requireApproval(itemId: ${i}, on: true) }`);
    expect(await blocked()).toMatch('Ask at least one person');
    await p.ok(`mutation { askForApproval(itemId: ${i}, userIds: [${boss.id}]) }`);
    expect(await blocked()).toMatch('Waiting for');
    await boss.ok(`mutation { answerApproval(itemId: ${i}, approve: false, feedback: "Too long") }`);
    expect(await blocked()).toMatch('asked for changes');
    await boss.ok(`mutation { answerApproval(itemId: ${i}, approve: true) }`);
    await save(p, i, 2, rename('Sneaky edit'));
    expect(await blocked()).toMatch('changed after');
    await boss.ok(`mutation { answerApproval(itemId: ${i}, approve: true) }`);
    expect((await publish(p, i)).status).toBe('SUCCEEDED');
    // The next version starts with no approvals.
    expect((await p.ok(`{ approvals(itemId: ${i}) { people { name } } }`)).approvals.people).toEqual([]);
  });
  it("doesn't let anyone answer who wasn't asked", async () => {
    const p = await founder(),
      other = await join(p, 'MANAGER'),
      i = await ready(p);
    expect((await other.fails(`mutation { answerApproval(itemId: ${i}, approve: true) }`)).code).toBe('FORBIDDEN');
  });
  it('reminds people once a week', async () => {
    const p = await founder(),
      boss = await join(p),
      i = await ready(p);
    await p.ok(`mutation { askForApproval(itemId: ${i}, userIds: [${boss.id}]) }`);
    await db.system((q) =>
      q.query(`update approvals set reminded_at = now() - interval '8 days' where item_id = $1`, [i]),
    );
    await settle();
    await settle();
    expect(await notices(boss)).toHaveLength(2);
  });
});

describe('locks', () => {
  const LOCK = (i: number, timed = true) => `mutation { lock(itemId: ${i}, timed: ${timed}) }`;
  it('stops other people and other tabs, however the change arrives', async () => {
    const p = await founder(),
      other = await join(p, 'MANAGER'),
      i = await ready(p);
    await p.ok(LOCK(i));
    expect((await other.fails(LOCK(i))).code).toBe('LOCKED');
    expect((await other.fails(SAVE, { i, b: 2, c: rename('x') })).code).toBe('LOCKED');
    expect((await other.fails(`mutation { restore(itemId: ${i}, saveId: 1) }`)).code).toBe('LOCKED');
    p.tab = 'tab-2';
    expect((await p.fails(SAVE, { i, b: 2, c: rename('x') })).message).toMatch('another tab');
    await p.ok(LOCK(i));
    await save(p, i, 2, rename('Moved here'));
    expect((await draft(p, i)).content.steps[0].title).toBe('Moved here');
  });
  it('ends ten minutes after the last change, unless it was open-ended', async () => {
    const p = await founder(),
      other = await join(p, 'MANAGER'),
      i = await ready(p);
    const age = () =>
      db.system((q) => q.query(`update locks set active_at = now() - interval '11 minutes' where item_id = $1`, [i]));
    await p.ok(LOCK(i));
    await age();
    expect((await other.ok(`{ lock(itemId: ${i}) { by } }`)).lock).toBeNull();
    await other.ok(LOCK(i, false));
    await age();
    expect((await p.fails(LOCK(i))).code).toBe('LOCKED');
  });
  it('lets an admin unlock, and nobody else', async () => {
    const admin = await founder(),
      holder = await join(admin, 'MANAGER'),
      other = await join(admin, 'MANAGER'),
      i = await ready(admin);
    await holder.ok(LOCK(i, false));
    expect((await other.fails(`mutation { unlock(itemId: ${i}) }`)).code).toBe('FORBIDDEN');
    await other.ok(`mutation { askForLock(itemId: ${i}) }`);
    await admin.ok(`mutation { unlock(itemId: ${i}) }`);
    expect(await notices(holder)).toHaveLength(2);
  });
});

describe('live updates', () => {
  const listen = (p: Someone, i: number, signal?: AbortSignal) =>
    fetch(url.replace('graphql', `live?item=${i}`), { headers: { cookie: p.cookie }, signal });
  it('tell other tabs that something changed', async () => {
    const p = await founder(),
      i = await ready(p),
      stop = new AbortController();
    const r = (await listen(p, i, stop.signal)).body!.getReader();
    await r.read();
    await save(p, i, 2, rename('Hello'));
    expect(new TextDecoder().decode((await r.read()).value)).toContain(
      `"what":"savePathway","by":"${p.name}","tab":"tab-1"`,
    );
    stop.abort();
  });
  it("stay closed to people who can't see the draft", async () => {
    const p = await founder(),
      i = await ready(p);
    expect((await listen(await join(p), i)).status).toBe(404);
    expect((await listen(await founder(), i)).status).toBe(404);
  });
});
