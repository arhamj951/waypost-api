import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll } from 'vitest';
import { openLocal, type Db } from '../src/db';
import { makeServer } from '../src/http';
import { work } from '../src/jobs';
import { hashToken, newToken } from '../src/secrets';

export let db: Db;
export let url: string;
let server: ReturnType<typeof makeServer>;
beforeAll(async () => {
  db = await openLocal();
  server = makeServer(db);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/graphql`;
});
afterAll(async () => {
  server.close();
  await db.close();
});

/** A browser, more or less: it keeps its own cookie. */
export class Person {
  cookie = '';
  tab = 'tab-1';
  async call(query: string, variables?: object) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.cookie, 'x-tab': this.tab },
      body: JSON.stringify({ query, variables }),
    });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    return r.json() as Promise<{ data: any; errors?: { message: string; code: string }[] }>;
  }
  async ok(query: string, variables?: object) {
    const r = await this.call(query, variables);
    if (r.errors) throw new Error(r.errors[0].message);
    return r.data;
  }
  async fails(query: string, variables?: object) {
    const r = await this.call(query, variables);
    if (!r.errors) throw new Error('expected a failure');
    return r.errors[0];
  }
}
let count = 0;
/** Someone who's already signed in. Skips the sign-up form and its slow password hashing, which accounts.test.ts covers. */
async function arrive(orgId: number, role: string) {
  const p = new Person(),
    token = newToken(),
    name = `Person ${++count}`,
    email = `person${count}@example.com`;
  const id = await db.system(async (q) => {
    const user = await q.query<{ id: number }>(
      `insert into users (email, name, password) values ($1, $2, 'none') returning id`,
      [email, name],
    );
    await q.query('insert into memberships (org_id, user_id, role) values ($1, $2, $3)', [
      orgId,
      user.rows[0].id,
      role,
    ]);
    await q.query(
      `insert into sessions (token_hash, user_id, org_id, expires_at) values ($1, $2, $3, now() + interval '1 day')`,
      [hashToken(token), user.rows[0].id, orgId],
    );
    return user.rows[0].id;
  });
  p.cookie = `waypost_session=${token}`;
  return Object.assign(p, { id, name, email, orgId });
}
export type Someone = Awaited<ReturnType<typeof arrive>>;
export const founder = async () => {
  const org = await db.system((q) => q.query<{ id: number }>(`insert into orgs (name) values ('Org') returning id`));
  return arrive(org.rows[0].id, 'ADMIN');
};
export const join = (admin: Someone, role = 'MEMBER') => arrive(admin.orgId, role);

export const step = (id: string, more: object = {}) => ({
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
export const arrow = (from: string, to: string) => ({ id: `${from}-${to}`, from, to });
export const create = async (p: Person, type = 'PATHWAY', name = 'Welcome visit'): Promise<number> =>
  (await p.ok('mutation($t: ItemType!, $n: String!) { createItem(type: $t, name: $n) }', { t: type, n: name }))
    .createItem;
export const SAVE = `mutation($i: Int!, $b: Int!, $c: JSON!, $f: Boolean) { savePathway(itemId: $i, base: $b, changes: $c, force: $f) { revision content } }`;
export const save = (p: Person, i: number, b: number, c: object, f = false) =>
  p.ok(SAVE, { i, b, c, f }).then((d) => d.savePathway);
export const draft = (p: Person, id: number) =>
  p.ok(`{ version(itemId: ${id}, which: DRAFT) { revision content } }`).then((d) => d.version);
export const names = (p: Person, args = '') =>
  p.ok(`{ items${args} { name } }`).then((d) => d.items.map((i: any) => i.name));

/** Wait for background work to finish. */
export const settle = () => work(db);
let keys = 0;
export const newKey = () => `test-key-${++keys}`;
export const PUBLISH = `mutation($i: Int!, $k: String!, $a: JSON!, $r: Int) { publish(itemId: $i, key: $k, answers: $a, replaces: $r) { id status version problem scheduledFor } }`;
/** Publish and wait for the result. */
export async function publish(p: Person, i: number, answers: object = {}) {
  const { id } = (await p.ok(PUBLISH, { i, k: newKey(), a: answers })).publish;
  await settle();
  return (await p.ok(`{ publishRun(id: ${id}) { id status version problem } }`)).publishRun;
}
/** A pathway with one step, ready to publish. */
export async function ready(p: Person, name?: string) {
  const id = await create(p, 'PATHWAY', name);
  await save(p, id, 1, { steps: [step('a')] });
  return id;
}
export const notices = async (p: Person): Promise<string[]> =>
  (await p.ok('{ notices { text } }')).notices.map((n: any) => n.text);
