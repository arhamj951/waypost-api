import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openLocal, type Db } from '../src/db';
import { makeServer } from '../src/http';

let db: Db, url: string, server: ReturnType<typeof makeServer>;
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
class Person {
  cookie = '';
  async call(query: string, variables?: object) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: this.cookie },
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
const PASSWORD = 'a long enough one';
let count = 0;
const founder = async (organisation = 'Org ' + ++count) => {
  const p = new Person(),
    email = `founder${++count}@example.com`;
  await p.ok(
    `mutation($e: String!, $o: String!) { signUp(name: "Founder", email: $e, password: "${PASSWORD}", organisation: $o) }`,
    { e: email, o: organisation },
  );
  return Object.assign(p, { email });
};
const join = async (admin: Person, role = 'MEMBER') => {
  const email = `person${++count}@example.com`,
    p = new Person();
  const { invite } = await admin.ok(`mutation { invite(email: "${email}", role: ${role}) }`);
  await p.ok(`mutation { acceptInvite(token: "${invite}", name: "Person ${count}", password: "${PASSWORD}") }`);
  const { me } = await p.ok('{ me { id } }');
  return Object.assign(p, { email, id: me.id as number });
};
const ME = '{ me { id name email organisation { id name role } organisations { id name } } }';

describe('accounts', () => {
  it('signs up, out and in again', async () => {
    const p = await founder('Maple Clinic');
    expect((await p.ok(ME)).me).toMatchObject({
      name: 'Founder',
      organisation: { name: 'Maple Clinic', role: 'ADMIN' },
    });
    const old = p.cookie;
    await p.ok('mutation { signOut }');
    expect((await p.ok(ME)).me).toBeNull();
    p.cookie = old; // a copied cookie must be dead too
    expect((await p.ok(ME)).me).toBeNull();
    await p.ok(`mutation { signIn(email: " ${p.email.toUpperCase()} ", password: "${PASSWORD}") }`);
    expect((await p.ok(ME)).me.email).toBe(p.email);
  });
  it('says the same thing for a wrong password and an unknown email', async () => {
    const p = await founder(),
      x = new Person();
    const a = await x.fails(`mutation { signIn(email: "${p.email}", password: "wrong password") }`);
    const b = await x.fails('mutation { signIn(email: "nobody@example.com", password: "wrong password") }');
    expect(a).toEqual(b);
  });
  it('pauses sign-in after ten wrong passwords, even for the right one', async () => {
    const p = await founder(),
      x = new Person();
    for (let i = 0; i < 10; i++) await x.fails(`mutation { signIn(email: "${p.email}", password: "wrong ${i}") }`);
    expect((await x.fails(`mutation { signIn(email: "${p.email}", password: "${PASSWORD}") }`)).code).toBe('SLOW_DOWN');
  });
  it('refuses short passwords, bad emails and a second account for one email', async () => {
    const p = await founder(),
      x = new Person();
    const up = (email: string, password: string) =>
      x.fails(`mutation { signUp(name: "X", email: "${email}", password: "${password}", organisation: "O") }`);
    expect((await up('new@example.com', 'short')).message).toMatch(/10 characters/);
    expect((await up('not-an-email', PASSWORD)).message).toMatch(/full email/);
    expect((await up(p.email.toUpperCase(), PASSWORD)).message).toMatch(/already has an account/);
  });
  it('changing the password signs out other devices, and keeps this one', async () => {
    const a = await founder(),
      b = new Person();
    await b.ok(`mutation { signIn(email: "${a.email}", password: "${PASSWORD}") }`);
    await a.fails('mutation { changePassword(current: "not my password", next: "another long one") }');
    await a.ok(`mutation { changePassword(current: "${PASSWORD}", next: "another long one") }`);
    expect((await b.ok(ME)).me).toBeNull();
    expect((await a.ok(ME)).me).not.toBeNull();
  });
  it('keeps the cookie away from scripts and never returns a password', async () => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `mutation { signUp(name: "C", email: "cookie@example.com", password: "${PASSWORD}", organisation: "C") }`,
      }),
    });
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Lax/);
    const { rows } = await db.system((q) =>
      q.query<{ password: string }>(`select password from users where email = 'cookie@example.com'`),
    );
    expect(rows[0].password).not.toContain(PASSWORD);
  });
  it('refuses requests that are not JSON', async () => {
    expect(
      (
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '{"query":"{ me { id } }"}',
        })
      ).status,
    ).toBe(415);
  });
});

describe('invites', () => {
  it('lets a new person join with the role they were given, once', async () => {
    const admin = await founder('Birch Clinic'),
      x = new Person();
    const { invite } = await admin.ok('mutation { invite(email: "New@Example.com", role: EDITOR) }');
    expect(
      (await x.ok(`{ invitePreview(token: "${invite}") { organisation email role hasAccount } }`)).invitePreview,
    ).toEqual({ organisation: 'Birch Clinic', email: 'new@example.com', role: 'EDITOR', hasAccount: false });
    await x.ok(`mutation { acceptInvite(token: "${invite}", name: "New Person", password: "${PASSWORD}") }`);
    expect((await x.ok(ME)).me.organisation).toMatchObject({ name: 'Birch Clinic', role: 'EDITOR' });
    expect(
      (
        await new Person().fails(
          `mutation { acceptInvite(token: "${invite}", name: "Thief", password: "${PASSWORD}") }`,
        )
      ).code,
    ).toBe('NOT_FOUND');
  });
  it('asks someone who has an account for their own password, then adds the second organisation', async () => {
    const a = await founder('First'),
      b = await founder('Second'),
      x = new Person();
    const { invite } = await b.ok(`mutation { invite(email: "${a.email}", role: REVIEWER) }`);
    await x.fails(`mutation { acceptInvite(token: "${invite}", name: "Impostor", password: "made up password") }`);
    await x.ok(`mutation { acceptInvite(token: "${invite}", password: "${PASSWORD}") }`);
    const { me } = await x.ok(ME);
    expect(me.name).toBe('Founder');
    expect(me.organisations.map((o: { name: string }) => o.name)).toEqual(['First', 'Second']);
    await x.ok(`mutation { switchOrganisation(id: ${me.organisations[0].id}) }`);
    expect((await x.ok(ME)).me.organisation).toMatchObject({ name: 'First', role: 'ADMIN' });
  });
  it('stops working when cancelled, replaced or expired', async () => {
    const admin = await founder(),
      send = async () =>
        (await admin.ok('mutation { invite(email: "gone@example.com", role: MEMBER) }')).invite as string;
    const preview = (t: string) => new Person().fails(`{ invitePreview(token: "${t}") { email } }`);
    const first = await send(),
      second = await send();
    expect((await preview(first)).code).toBe('NOT_FOUND');
    const { invites } = await admin.ok('{ invites { id } }');
    expect(invites).toHaveLength(1);
    await admin.ok(`mutation { cancelInvite(id: ${invites[0].id}) }`);
    expect((await preview(second)).code).toBe('NOT_FOUND');
    const third = await send();
    await db.system((q) =>
      q.query(`update invites set expires_at = now() - interval '1 minute' where email = 'gone@example.com'`),
    );
    expect((await preview(third)).code).toBe('NOT_FOUND');
  });
  it('never stores the link itself', async () => {
    const admin = await founder(),
      { invite } = await admin.ok('mutation { invite(email: "secret@example.com", role: MEMBER) }');
    const { rows } = await db.system((q) => q.query('select * from invites'));
    expect(JSON.stringify(rows)).not.toContain(invite);
  });
});

describe('teams', () => {
  it('only lets admins invite, change roles, remove people and read the log', async () => {
    const admin = await founder(),
      editor = await join(admin, 'EDITOR'),
      member = await join(admin);
    for (const q of [
      'mutation { invite(email: "a@example.com", role: ADMIN) }',
      `mutation { setRole(userId: ${editor.id}, role: ADMIN) }`,
      `mutation { removeMember(userId: ${member.id}) }`,
      '{ invites { id } }',
      '{ activity { id } }',
    ])
      expect((await editor.fails(q)).code).toBe('FORBIDDEN');
    expect((await editor.ok('{ members { id } }')).members).toHaveLength(3);
  });
  it('applies a new role at once, without signing in again', async () => {
    const admin = await founder(),
      p = await join(admin);
    await admin.ok(`mutation { setRole(userId: ${p.id}, role: ADMIN) }`);
    expect((await p.ok('{ invites { id } }')).invites).toEqual([]);
    await admin.ok(`mutation { setRole(userId: ${p.id}, role: MEMBER) }`);
    expect((await p.fails('{ invites { id } }')).code).toBe('FORBIDDEN');
  });
  it('shuts a removed person out at once, and lets people leave by themselves', async () => {
    const admin = await founder(),
      a = await join(admin),
      b = await join(admin);
    await admin.ok(`mutation { removeMember(userId: ${a.id}) }`);
    expect((await a.fails('{ members { id } }')).code).toBe('NO_ORG');
    await b.ok(`mutation { removeMember(userId: ${b.id}) }`);
    expect((await admin.ok('{ members { id } }')).members).toHaveLength(1);
  });
  it('always keeps one admin', async () => {
    const admin = await founder(),
      { me } = await admin.ok(ME);
    expect((await admin.fails(`mutation { setRole(userId: ${me.id}, role: MEMBER) }`)).message).toMatch(
      /at least one admin/,
    );
    expect((await admin.fails(`mutation { removeMember(userId: ${me.id}) }`)).message).toMatch(/at least one admin/);
  });
  it('keeps organisations apart', async () => {
    const a = await founder('Left'),
      b = await founder('Right'),
      inB = await join(b);
    await b.ok('mutation { invite(email: "private@example.com", role: MEMBER) }');
    const { invites } = await b.ok('{ invites { id } }'),
      { me } = await b.ok(ME);
    expect(JSON.stringify(await a.ok('{ members { email } invites { email } activity { what } }'))).not.toMatch(
      /private@|person/,
    );
    await a.fails(`mutation { removeMember(userId: ${inB.id}) }`);
    await a.fails(`mutation { setRole(userId: ${inB.id}, role: ADMIN) }`);
    await a.fails(`mutation { cancelInvite(id: ${invites[0].id}) }`);
    expect((await a.fails(`mutation { switchOrganisation(id: ${me.organisation.id}) }`)).code).toBe('FORBIDDEN');
    expect(await b.ok('{ members { id } invites { id } }')).toMatchObject({
      members: { length: 2 },
      invites: { length: 1 },
    });
  });
  it('is walled off by the database itself, even when a query forgets to filter', async () => {
    const a = await founder(),
      b = await founder();
    await b.ok('mutation { invite(email: "wall@example.com", role: MEMBER) }');
    const { me } = await a.ok(ME),
      { me: other } = await b.ok(ME),
      org = me.organisation.id as number;
    await db.org(org, async (q) => {
      const { rows } = await q.query<{ org_id: number }>(
        'select org_id from memberships union all select org_id from invites union all select org_id from activity',
      );
      expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([org]));
    });
    await expect(
      db.org(org, (q) =>
        q.query('insert into activity (org_id, actor, what) values ($1, $2, $3)', [other.organisation.id, 'x', 'x']),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(db.org(org, (q) => q.query('select password from users'))).rejects.toThrow(/permission denied/);
    await expect(db.org(org, (q) => q.query('select * from sessions'))).rejects.toThrow(/permission denied/);
  });
});
