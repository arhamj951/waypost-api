import { written } from '../src/jobs';
import { describe, expect, it } from 'vitest';
import { db, draft, founder, join, names, newKey, publish, PUBLISH, ready, save, settle, step } from './helpers';

const live = (p: any, id: number) =>
  p.ok(`{ version(itemId: ${id}) { number content notes authors } }`).then((d: any) => d.version);

describe('publishing', () => {
  it('makes a numbered version that readers see, while edits go to the draft', async () => {
    const p = await founder(),
      reader = await join(p, 'VIEWER'),
      id = await ready(p);
    expect(await publish(p, id, { notes: 'Hello', labels: ['Front desk'], authors: [{ id: p.id }] })).toMatchObject({
      status: 'SUCCEEDED',
      version: '1.0.0',
    });
    const { revision } = await draft(p, id);
    await save(p, id, revision, { steps: [step('a', { title: 'Changed' })] });
    expect(await live(reader, id)).toMatchObject({
      number: '1.0.0',
      notes: 'Hello',
      authors: [{ name: p.name, credited: true }],
      content: { steps: [{ title: 'a' }] },
    });
    expect(await publish(p, id, { bump: 'PATCH' })).toMatchObject({ version: '1.0.1' });
    expect(await publish(p, id, { bump: 'MAJOR' })).toMatchObject({ version: '2.0.0' });
    expect((await live(reader, id)).content.steps[0].title).toBe('Changed');
    expect((await p.ok(`{ versions(itemId: ${id}) { number state } }`)).versions).toEqual([
      { number: '2.0.0', state: 'LIVE' },
      { number: '1.0.1', state: 'PAST' },
      { number: '1.0.0', state: 'PAST' },
    ]);
  });
  it('makes one version from a double click', async () => {
    const p = await founder(),
      i = await ready(p),
      k = newKey();
    const runs = await Promise.all([1, 2, 3].map(() => p.ok(PUBLISH, { i, k, a: {} })));
    await settle();
    expect(new Set(runs.map((r) => r.publish.id)).size).toBe(1);
    expect((await p.ok(`{ versions(itemId: ${i}) { number } }`)).versions).toHaveLength(1);
  });
  it('changes nothing if any part of it fails', async () => {
    const p = await founder(),
      other = await ready(p, 'Attached'),
      i = await ready(p, 'Main');
    await save(p, i, 2, { steps: [step('a', { items: [other] })] });
    // Make the very last write fail, after both items have been released inside the transaction.
    await db.system((q) =>
      q.query(
        `create function boom() returns trigger language plpgsql as $$ begin if new.status = 'SUCCEEDED' and new.item_id = ${i} then raise exception 'boom'; end if; return new; end $$;`,
      ),
    );
    await db.system((q) =>
      q.query('create trigger boom before update on publish_runs for each row execute function boom()'),
    );
    const quiet = console.error;
    console.error = () => {};
    const run = await publish(p, i, { alsoPublish: [other], labels: ['New'] });
    console.error = quiet;
    await db.system((q) => q.query('drop trigger boom on publish_runs'));
    expect(run).toMatchObject({ status: 'FAILED', problem: expect.stringContaining('nothing was changed') });
    const { items } = await p.ok('{ items { status labels liveVersion } }');
    for (const item of items) expect(item).toEqual({ status: 'UNPUBLISHED', labels: [], liveVersion: null });
    expect(await publish(p, i, { alsoPublish: [other] })).toMatchObject({ status: 'SUCCEEDED' });
    expect(await names(p, '(status: PUBLISHED)')).toHaveLength(2);
  });
  it('leaves attached items alone when they have no changes', async () => {
    const p = await founder(),
      other = await ready(p, 'Attached'),
      i = await ready(p, 'Main');
    await publish(p, other);
    await save(p, i, 2, { steps: [step('a', { items: [other] })] });
    await publish(p, i, { alsoPublish: [other] });
    expect((await live(p, other)).number).toBe('1.0.0');
  });
  it('waits for a scheduled time and checks permission again when it comes', async () => {
    const admin = await founder(),
      p = await join(admin, 'MANAGER'),
      i = await ready(admin);
    await admin.ok(`mutation { setCanPublish(userId: ${p.id}, on: true) }`);
    const a = { scheduleFor: new Date(Date.now() + 3_600_000).toISOString() };
    const { publish: run } = await p.ok(PUBLISH, { i, k: newKey(), a });
    expect(run.status).toBe('SCHEDULED');
    await settle();
    expect(await names(p, '(status: PUBLISHED)')).toEqual([]);
    await p.fails(PUBLISH, { i, k: newKey(), a });
    const { publish: second } = await p.ok(PUBLISH, { i, k: newKey(), a, r: run.id });
    await admin.ok(`mutation { setCanPublish(userId: ${p.id}, on: false) }`);
    await db.system((q) => q.query(`update publish_runs set scheduled_for = now() where id = $1`, [second.id]));
    await settle();
    expect((await p.ok(`{ publishRun(id: ${second.id}) { status problem } }`)).publishRun).toMatchObject({
      status: 'FAILED',
      problem: expect.stringContaining('permission'),
    });
  });
  it('lets someone without the permission ask, and hands over their answers', async () => {
    const admin = await founder(),
      p = await join(admin, 'MANAGER'),
      i = await ready(p);
    expect((await p.fails(PUBLISH, { i, k: newKey(), a: {} })).code).toBe('ISSUES');
    const ask = `mutation($t: [Int!]!, $k: String!) { requestPublish(itemId: ${i}, key: $k, answers: { notes: "Please check" }, to: $t, message: "Ready") { status } }`;
    await p.fails(ask, { t: [p.id], k: newKey() });
    const k = newKey();
    await p.ok(ask, { t: [admin.id], k });
    await p.ok(ask, { t: [admin.id], k });
    expect((await admin.ok('{ notices { text } }')).notices).toHaveLength(1);
    expect((await admin.ok(`{ publishForm(itemId: ${i}) { resumed answers } }`)).publishForm).toMatchObject({
      resumed: true,
      answers: { notes: 'Please check' },
    });
    expect((await admin.ok(`{ item(id: ${i}) { requested } }`)).item.requested).toBe(true);
  });
  it('sends each notice once, even if the work runs again', async () => {
    const p = await founder(),
      reader = await join(p, 'VIEWER'),
      i = await ready(p);
    await publish(p, i, { notify: 'EVERYONE' });
    await settle();
    expect((await reader.ok('{ unread }')).unread).toBe(1);
    expect((await p.ok('{ unread }')).unread).toBe(0);
  });
  it('never reuses a number after unpublishing', async () => {
    const p = await founder(),
      reader = await join(p, 'VIEWER'),
      i = await ready(p);
    await publish(p, i);
    await p.ok(`mutation { unpublish(itemId: ${i}) }`);
    expect((await reader.fails(`{ version(itemId: ${i}) { number } }`)).code).toBe('NOT_FOUND');
    expect((await publish(p, i)).version).toBe('1.1.0');
  });
  it('reminds people once before a review date', async () => {
    const p = await founder(),
      i = await ready(p),
      soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    await publish(p, i, { reviewOn: soon, remindDays: [30, 7, 1], remindUsers: [p.id] });
    await settle();
    expect((await p.ok('{ notices { text } }')).notices.map((n: any) => n.text)).toEqual([
      `"Welcome visit" is due for review on ${written(soon)}.`,
    ]);
  });
  it('finishes a run that stopped halfway', async () => {
    const p = await founder(),
      i = await ready(p);
    const { publish: run } = await p.ok(PUBLISH, {
      i,
      k: newKey(),
      a: { scheduleFor: new Date(Date.now() + 9e6).toISOString() },
    });
    await db.system((q) =>
      q.query(
        `update publish_runs set status = 'RUNNING', started_at = now() - interval '1 hour', tries = 1 where id = $1`,
        [run.id],
      ),
    );
    await settle();
    expect((await p.ok(`{ publishRun(id: ${run.id}) { status } }`)).publishRun.status).toBe('SUCCEEDED');
  });
});
