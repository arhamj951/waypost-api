import type { Db, Q } from './db';
import { checkPassword, hashPassword, hashToken, newToken } from './secrets';

export type Role = 'VIEWER' | 'MEMBER' | 'MANAGER' | 'ADMIN';
export interface Session {
  tokenHash: string;
  userId: number;
  name: string;
  email: string;
  orgId: number | null;
  role: Role | null;
  canPublish: boolean;
}
/** A problem the person can fix. Its message is shown to them. Any other error is hidden. */
export class Problem extends Error {
  constructor(
    message: string,
    readonly code = 'BAD_INPUT',
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const DAY = 86_400_000;
export const SESSION_DAYS = 14,
  INVITE_DAYS = 7;
const after = (days: number) => new Date(Date.now() + days * DAY);

const cleanEmail = (v: string) => {
  const e = v.trim().toLowerCase();
  if (e.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    throw new Problem('Enter a full email address, such as sam@example.com.');
  return e;
};
const cleanName = (v: string, what: string) => {
  const n = v.trim().replace(/\s+/g, ' ');
  if (!n || n.length > 80) throw new Problem(`Enter ${what}, up to 80 characters.`);
  return n;
};
const goodPassword = (p: string) => {
  if (p.length < 10) throw new Problem('Use a password with at least 10 characters.');
  if (p.length > 200) throw new Problem('Use a password with at most 200 characters.');
  return p;
};
const taken = (e: unknown) => (e as { code?: string })?.code === '23505';
export const log = (q: Q, orgId: number, actor: string, what: string) =>
  q.query('insert into activity (org_id, actor, what) values ($1, $2, $3)', [orgId, actor, what]);

async function startSession(q: Q, userId: number, orgId: number | null) {
  const token = newToken();
  await q.query('delete from sessions where expires_at < now()');
  await q.query('insert into sessions (token_hash, user_id, org_id, expires_at) values ($1, $2, $3, $4)', [
    hashToken(token),
    userId,
    orgId,
    after(SESSION_DAYS),
  ]);
  return token;
}

export async function readSession(db: Db, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const { rows } = await db.system((q) =>
    q.query<Session>(
      `select s.token_hash as "tokenHash", u.id as "userId", u.name, u.email, m.org_id as "orgId", m.role,
            coalesce(m.role = 'ADMIN' or m.can_publish, false) as "canPublish"
     from sessions s join users u on u.id = s.user_id left join memberships m on m.org_id = s.org_id and m.user_id = u.id
     where s.token_hash = $1 and s.expires_at > now()`,
      [hashToken(token)],
    ),
  );
  return rows[0] ?? null;
}

export async function signUp(db: Db, a: { name: string; email: string; password: string; organisation: string }) {
  const name = cleanName(a.name, 'your name'),
    org = cleanName(a.organisation, "your organisation's name"),
    email = cleanEmail(a.email);
  const password = await hashPassword(goodPassword(a.password));
  try {
    return await db.system(async (q) => {
      const user = (
        await q.query<{ id: number }>('insert into users (name, email, password) values ($1, $2, $3) returning id', [
          name,
          email,
          password,
        ])
      ).rows[0];
      const orgId = await makeOrg(q, org, user.id, name);
      return startSession(q, user.id, orgId);
    });
  } catch (e) {
    if (taken(e)) throw new Problem('That email already has an account. Sign in instead.');
    throw e;
  }
}

async function makeOrg(q: Q, name: string, userId: number, by: string) {
  const { id } = (await q.query<{ id: number }>('insert into orgs (name) values ($1) returning id', [name])).rows[0];
  await q.query(`insert into memberships (org_id, user_id, role) values ($1, $2, 'ADMIN')`, [id, userId]);
  await log(q, id, by, `created ${name}`);
  return id;
}
export const createOrg = (db: Db, me: Session, name: string) =>
  db.system(async (q) => {
    const id = await makeOrg(q, cleanName(name, "the organisation's name"), me.userId, me.name);
    await q.query('update sessions set org_id = $1 where token_hash = $2', [id, me.tokenHash]);
  });

// Ten wrong passwords for one email pauses sign-in for it for 15 minutes.
const misses = new Map<string, { n: number; until: number }>();
const decoy = hashPassword('no account uses this password');
async function verify(db: Db, rawEmail: string, password: string) {
  const email = cleanEmail(rawEmail),
    m = misses.get(email);
  if (m && m.until < Date.now()) misses.delete(email);
  else if (m && m.n >= 10) throw new Problem('Too many wrong passwords. Try again in 15 minutes.', 'SLOW_DOWN');
  const user = (
    await db.system((q) =>
      q.query<{ id: number; name: string; password: string }>('select id, name, password from users where email = $1', [
        email,
      ]),
    )
  ).rows[0];
  // Check a decoy when there's no account, so response time doesn't reveal who has one.
  const ok = await checkPassword(password.slice(0, 200), user?.password ?? (await decoy));
  if (!user || !ok) {
    misses.set(email, { n: (misses.get(email)?.n ?? 0) + 1, until: Date.now() + 15 * 60_000 });
    throw new Problem("That email and password don't match.");
  }
  misses.delete(email);
  return user;
}

export async function signIn(db: Db, email: string, password: string) {
  const user = await verify(db, email, password);
  return db.system(async (q) => {
    const first = (
      await q.query<{ org_id: number }>(
        'select org_id from memberships where user_id = $1 order by joined_at, org_id limit 1',
        [user.id],
      )
    ).rows[0];
    return startSession(q, user.id, first?.org_id ?? null);
  });
}
export const signOut = (db: Db, me: Session) =>
  db.system((q) => q.query('delete from sessions where token_hash = $1', [me.tokenHash]));

export async function changePassword(db: Db, me: Session, current: string, next: string) {
  goodPassword(next);
  await verify(db, me.email, current);
  const hash = await hashPassword(next);
  await db.system(async (q) => {
    await q.query('update users set password = $1 where id = $2', [hash, me.userId]);
    await q.query('delete from sessions where user_id = $1 and token_hash <> $2', [me.userId, me.tokenHash]);
  });
}

export const myOrgs = (db: Db, me: Session) =>
  db.system(
    async (q) =>
      (
        await q.query<{ id: number; name: string; role: Role }>(
          'select o.id, o.name, m.role from memberships m join orgs o on o.id = m.org_id where m.user_id = $1 order by lower(o.name), o.id',
          [me.userId],
        )
      ).rows,
  );
export const switchOrg = (db: Db, me: Session, orgId: number) =>
  db.system(async (q) => {
    const { rows } = await q.query('select 1 from memberships where org_id = $1 and user_id = $2', [orgId, me.userId]);
    if (!rows.length) throw new Problem("You're not a member of that organisation.", 'FORBIDDEN');
    await q.query('update sessions set org_id = $1 where token_hash = $2', [orgId, me.tokenHash]);
  });

// Team. These run inside the organisation's own transaction.
export const members = async (q: Q) =>
  (
    await q.query(
      `select u.id, u.name, u.email, m.role, m.role = 'ADMIN' or m.can_publish as "canPublish", m.joined_at as "joinedAt" from memberships m join users u on u.id = m.user_id order by lower(u.name), u.id`,
    )
  ).rows;
export const invites = async (q: Q) =>
  (
    await q.query(
      `select i.id, i.email, i.role, i.expires_at as "expiresAt", i.expires_at < now() as expired, u.name as "invitedBy" from invites i join users u on u.id = i.invited_by order by i.id desc`,
    )
  ).rows;

export async function invite(q: Q, me: Session, rawEmail: string, role: Role) {
  const email = cleanEmail(rawEmail),
    token = newToken();
  if (
    (await q.query('select 1 from memberships m join users u on u.id = m.user_id where u.email = $1', [email])).rows
      .length
  )
    throw new Problem(`${email} is already on your team.`);
  // Inviting someone again replaces the old link.
  await q.query('delete from invites where email = $1', [email]);
  await q.query(
    'insert into invites (org_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, $6)',
    [me.orgId, email, role, hashToken(token), me.userId, after(INVITE_DAYS)],
  );
  await log(q, me.orgId!, me.name, `invited ${email}`);
  return token;
}
export async function cancelInvite(q: Q, me: Session, id: number) {
  const gone = (await q.query<{ email: string }>('delete from invites where id = $1 returning email', [id])).rows[0];
  if (!gone) throw new Problem('That invite no longer exists.');
  await log(q, me.orgId!, me.name, `cancelled the invite for ${gone.email}`);
}

/** Lock every admin first, so two admins leaving at the same moment can't empty the role. */
async function keepAnAdmin(q: Q, userId: number) {
  const { rows } = await q.query<{ user_id: number }>(
    `select user_id from memberships where role = 'ADMIN' order by user_id for update`,
  );
  if (rows.length === 1 && rows[0].user_id === userId)
    throw new Problem('Your organisation needs at least one admin. Make someone else an admin first.');
}
const person = async (q: Q, id: number) => {
  const p = (
    await q.query<{ name: string; role: Role }>(
      'select u.name, m.role from memberships m join users u on u.id = m.user_id where u.id = $1',
      [id],
    )
  ).rows[0];
  if (!p) throw new Problem("That person isn't on your team.");
  return p;
};
export async function setRole(q: Q, me: Session, userId: number, role: Role) {
  const p = await person(q, userId);
  if (p.role === role) return;
  if (role !== 'ADMIN') await keepAnAdmin(q, userId);
  await q.query('update memberships set role = $1 where user_id = $2', [role, userId]);
  await log(q, me.orgId!, me.name, `changed ${p.name} from ${p.role.toLowerCase()} to ${role.toLowerCase()}`);
}
export async function setCanPublish(q: Q, me: Session, userId: number, on: boolean) {
  const p = await person(q, userId);
  if (p.role === 'ADMIN') throw new Problem('Admins can always publish.');
  if (p.role === 'VIEWER' && on) throw new Problem('A viewer only reads. Change their role first.');
  await q.query('update memberships set can_publish = $1 where user_id = $2', [on, userId]);
  await log(q, me.orgId!, me.name, `${on ? 'let' : 'stopped'} ${p.name} ${on ? 'publish' : 'publishing'}`);
}
export async function removeMember(q: Q, me: Session, userId: number) {
  const p = await person(q, userId);
  await keepAnAdmin(q, userId);
  await q.query('delete from memberships where user_id = $1', [userId]);
  await log(q, me.orgId!, me.name, userId === me.userId ? 'left the organisation' : `removed ${p.name}`);
}

// Accepting an invite happens before someone belongs to the organisation.
interface Found {
  id: number;
  org_id: number;
  org: string;
  email: string;
  role: Role;
  account: number | null;
}
const findInvite = async (q: Q, token: string, lock = '') => {
  const i = (
    await q.query<Found>(
      `select i.id, i.org_id, o.name as org, i.email, i.role, (select id from users u where u.email = i.email) as account
    from invites i join orgs o on o.id = i.org_id where i.token_hash = $1 and i.expires_at > now() ${lock}`,
      [hashToken(token)],
    )
  ).rows[0];
  if (!i) throw new Problem('This invite link has expired or was already used. Ask for a new one.', 'NOT_FOUND');
  return i;
};
export const previewInvite = (db: Db, token: string) =>
  db.system(async (q) => {
    const i = await findInvite(q, token);
    return { organisation: i.org, email: i.email, role: i.role, hasAccount: i.account !== null };
  });
export async function acceptInvite(db: Db, token: string, name: string | null, password: string) {
  const i = await db.system((q) => findInvite(q, token));
  // Someone with an account proves it's theirs. Someone new chooses a name and password.
  const existing = i.account === null ? null : await verify(db, i.email, password);
  const fullName = existing ? existing.name : cleanName(name ?? '', 'your name');
  const hash = existing ? '' : await hashPassword(goodPassword(password));
  return db.system(async (q) => {
    await findInvite(q, token, 'for update of i');
    const userId =
      existing?.id ??
      (
        await q.query<{ id: number }>('insert into users (name, email, password) values ($1, $2, $3) returning id', [
          fullName,
          i.email,
          hash,
        ])
      ).rows[0].id;
    await q.query('insert into memberships (org_id, user_id, role) values ($1, $2, $3) on conflict do nothing', [
      i.org_id,
      userId,
      i.role,
    ]);
    await q.query('delete from invites where id = $1', [i.id]);
    await log(q, i.org_id, fullName, 'joined the team');
    return startSession(q, userId, i.org_id);
  });
}
