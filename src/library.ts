import { log, Problem } from './accounts';
import {
  blank,
  copyContent,
  parseArrow,
  parseDocument,
  parseLook,
  parseStep,
  same,
  tidy,
  type Content,
  type Pathway,
} from './content';
import { done, inOrg, iso, type Module, type Worker } from './context';
import type { Q } from './db';
import { checkLock } from './locks';

export type ItemRole = 'OWNER' | 'EDITOR' | 'COMMENTER' | 'VIEWER';
export interface Item {
  id: number;
  kind: 'PATHWAY' | 'DOCUMENT';
  type: string;
  name: string;
  status: 'UNPUBLISHED' | 'PUBLISHED';
  archived: boolean;
}
export interface Access {
  role: ItemRole | null;
  canSeeDraft: boolean;
  canComment: boolean;
  canEdit: boolean;
  canPublish: boolean;
  canManage: boolean;
}
export interface Version {
  id: number;
  state: 'DRAFT' | 'LIVE' | 'PAST';
  number: string | null;
  content: Content;
  revision: number;
}

/** What this person may do with one item. Admins and managers can edit everything. */
export function accessOf(me: Worker, role: ItemRole | null): Access {
  const runs = me.role === 'ADMIN' || me.role === 'MANAGER';
  const canEdit = runs || role === 'OWNER' || role === 'EDITOR';
  return {
    role,
    canEdit,
    canComment: canEdit || role === 'COMMENTER',
    canSeeDraft: canEdit || role !== null,
    canPublish: canEdit && me.canPublish,
    canManage: runs || role === 'OWNER',
  };
}

/** Load an item and what this person may do with it. An item they can't see looks like one that doesn't exist. */
export async function open(q: Q, me: Worker, id: number, need?: keyof Omit<Access, 'role'>) {
  const row = (
    await q.query<Item & { role: ItemRole | null }>(
      `select i.id, i.kind, i.type, i.name, i.status, i.archived, p.role from items i
       left join item_people p on p.item_id = i.id and p.user_id = $2 where i.id = $1`,
      [id, me.userId],
    )
  ).rows[0];
  const access = row && accessOf(me, row.role);
  if (!row || (!access.canSeeDraft && row.status !== 'PUBLISHED'))
    throw new Problem("This isn't published, or you don't have access to it.", 'NOT_FOUND');
  if (need && !access[need]) throw new Problem("You don't have permission to do that here.", 'FORBIDDEN');
  const { role: _, ...item } = row;
  return { item, access };
}

const VERSION = 'id, state, number, content, revision';
export async function draftOf(q: Q, itemId: number, lock = false): Promise<Version> {
  const sql = `select ${VERSION} from versions where item_id = $1 and state = 'DRAFT'${lock ? ' for update' : ''}`;
  return (await q.query<Version>(sql, [itemId])).rows[0];
}

/** Keep the new draft, and a copy of it in the history. Does nothing if nothing changed. */
export async function keep(q: Q, me: Worker, itemId: number, draft: Version, content: Content, why = '') {
  if (same(draft.content, content)) return draft.revision;
  const revision = draft.revision + 1;
  await q.query('update versions set content = $1, revision = $2 where id = $3', [
    JSON.stringify(content),
    revision,
    draft.id,
  ]);
  await q.query('update items set updated_at = now(), requested = false where id = $1', [itemId]);
  await addSave(q, me, itemId, draft.id, revision, content, why);
  return revision;
}
export const addSave = (
  q: Q,
  me: Worker,
  itemId: number,
  versionId: number,
  revision: number,
  content: Content,
  why = '',
) =>
  q.query(
    'insert into saves (org_id, item_id, version_id, revision, content, user_id, why) values ($1, $2, $3, $4, $5, $6, $7)',
    [me.orgId, itemId, versionId, revision, JSON.stringify(content), me.userId, why],
  );

/** The draft as it was when this tab last loaded or saved it. */
async function baseOf(q: Q, itemId: number, draft: Version, revision: number): Promise<Content> {
  if (revision === draft.revision) return draft.content;
  const { rows } = await q.query<{ content: Content }>(
    'select content from saves where item_id = $1 and revision = $2',
    [itemId, revision],
  );
  if (!rows[0]) throw new Problem('This tab is out of date. Reload the page to carry on.', 'RELOAD');
  return rows[0].content;
}

export interface PathwayChanges {
  steps?: unknown[];
  arrows?: unknown[];
  removedSteps?: string[];
  removedArrows?: string[];
  look?: unknown;
}

/**
 * Apply one tab's changes to the stored pathway, step by step. Edits to different steps both survive.
 * If someone else changed the same step since this tab last saw it, nothing is saved and the tab is told which.
 */
export async function savePathway(q: Q, me: Worker, itemId: number, base: number, c: PathwayChanges, force = false) {
  const draft = await draftOf(q, itemId, true);
  const now = draft.content as Pathway;
  const before = (await baseOf(q, itemId, draft, base)) as Pathway;
  const steps = (c.steps ?? []).map(parseStep),
    arrows = (c.arrows ?? []).map(parseArrow);
  const removed = new Set(c.removedSteps),
    removedArrows = new Set(c.removedArrows);

  if (!force && base !== draft.revision) {
    const was = new Map(before.steps.map((s) => [s.id, s])),
      is = new Map(now.steps.map((s) => [s.id, s]));
    const mine = new Map(steps.map((s) => [s.id, s]));
    const clash = [...mine.keys(), ...removed].filter((id) => {
      const theirs = is.get(id);
      return !same(was.get(id), theirs) && !same(theirs, mine.get(id));
    });
    if (clash.length)
      throw new Problem('Someone else changed the same step. Choose which version to keep.', 'CONFLICT', {
        steps: clash,
        revision: draft.revision,
      });
  }
  const put = <T extends { id: string }>(old: T[], next: T[], gone: Set<string>) => {
    const by = new Map(next.map((n) => [n.id, n]));
    const known = new Set(old.map((o) => o.id));
    return [...old.map((o) => by.get(o.id) ?? o), ...next.filter((n) => !known.has(n.id))].filter(
      (n) => !gone.has(n.id),
    );
  };
  const content = tidy({
    steps: put(now.steps, steps, removed),
    arrows: put(now.arrows, arrows, removedArrows),
    look: c.look ? parseLook(c.look) : now.look,
  });
  const revision = await keep(q, me, itemId, draft, content);
  return { revision, content: base === draft.revision ? null : content };
}

/** A document is one flowing text, so a save from an old copy is refused whole. */
export async function saveDocument(q: Q, me: Worker, itemId: number, base: number, raw: unknown, force = false) {
  const draft = await draftOf(q, itemId, true);
  const content = parseDocument(raw);
  if (!force && base !== draft.revision && !same(content, draft.content))
    throw new Problem('Someone else changed this document. Choose which version to keep.', 'CONFLICT', {
      steps: [],
      revision: draft.revision,
    });
  return { revision: await keep(q, me, itemId, draft, content), content: null };
}

export async function createItem(q: Q, me: Worker, a: { type: string; name: string; content?: Content }) {
  const kind = a.type === 'PATHWAY' ? 'PATHWAY' : 'DOCUMENT';
  const { id } = (
    await q.query<{ id: number }>(
      'insert into items (org_id, kind, type, name, created_by) values ($1, $2, $3, $4, $5) returning id',
      [me.orgId, kind, a.type, itemName(a.name), me.userId],
    )
  ).rows[0];
  const content = a.content ?? blank(kind);
  const version = (
    await q.query<{ id: number }>(
      `insert into versions (org_id, item_id, state, content, revision) values ($1, $2, 'DRAFT', $3, 1) returning id`,
      [me.orgId, id, JSON.stringify(content)],
    )
  ).rows[0];
  await addSave(q, me, id, version.id, 1, content, 'Created');
  await q.query(`insert into item_people (org_id, item_id, user_id, role) values ($1, $2, $3, 'OWNER')`, [
    me.orgId,
    id,
    me.userId,
  ]);
  await log(q, me.orgId, me.name, `created "${itemName(a.name)}"`);
  return id;
}
const itemName = (v: string) => {
  const n = v.trim().replace(/\s+/g, ' ');
  if (!n || n.length > 140) throw new Problem('Enter a name, up to 140 characters.');
  return n;
};
export const words = (v: string[], what: string) => {
  const out = [
    ...new Map(
      v
        .map((w) => w.trim())
        .filter(Boolean)
        .map((w) => [w.toLowerCase(), w]),
    ).values(),
  ];
  if (out.length > 30 || out.some((w) => w.length > 60))
    throw new Problem(`Use at most 30 ${what}, each up to 60 characters.`);
  return out;
};

async function updateItem(q: Q, me: Worker, a: any) {
  const { item } = await open(q, me, a.id, 'canEdit');
  if (a.type && (a.type === 'PATHWAY') !== (item.kind === 'PATHWAY'))
    throw new Problem("A pathway can't become a document.");
  if (a.summary && a.summary.length > 1000) throw new Problem('A summary can be at most 1000 characters.');
  await q.query(
    `update items set name = coalesce($2, name), type = coalesce($3, type), labels = coalesce($4, labels),
     other_names = coalesce($5, other_names), summary = coalesce($6, summary), updated_at = now() where id = $1`,
    [
      a.id,
      a.name == null ? null : itemName(a.name),
      a.type,
      a.labels && words(a.labels, 'labels'),
      a.otherNames && words(a.otherNames, 'other names'),
      a.summary,
    ],
  );
}

async function setPerson(q: Q, me: Worker, itemId: number, userId: number, role: ItemRole | null) {
  const { item } = await open(q, me, itemId, 'canManage');
  const person = (
    await q.query<{ name: string }>(
      'select u.name from memberships m join users u on u.id = m.user_id where u.id = $1',
      [userId],
    )
  ).rows[0];
  if (!person) throw new Problem("That person isn't in your organisation.");
  const owners = await q.query<{ user_id: number }>(
    `select user_id from item_people where item_id = $1 and role = 'OWNER' order by user_id for update`,
    [itemId],
  );
  if (role !== 'OWNER' && owners.rows.length === 1 && owners.rows[0].user_id === userId)
    throw new Problem('An item needs at least one owner. Make someone else an owner first.');
  if (role)
    await q.query(
      `insert into item_people (org_id, item_id, user_id, role) values ($1, $2, $3, $4)
       on conflict (item_id, user_id) do update set role = excluded.role`,
      [me.orgId, itemId, userId, role],
    );
  else await q.query('delete from item_people where item_id = $1 and user_id = $2', [itemId, userId]);
  await log(
    q,
    me.orgId,
    me.name,
    role ? `made ${person.name} ${role.toLowerCase()} of "${item.name}"` : `removed ${person.name} from "${item.name}"`,
  );
}

const ITEM = `i.id, i.kind, i.type, i.name, i.other_names as "otherNames", i.labels, i.summary, i.status, i.archived, i.requested,
  i.review_on::text as "reviewOn", i.updated_at as "updatedAt", p.role as "myRole",
  exists (select from stars s where s.item_id = i.id and s.user_id = $1) as starred,
  (select number from versions v where v.item_id = i.id and v.state = 'LIVE') as "liveVersion"`;
const FROM = 'from items i left join item_people p on p.item_id = i.id and p.user_id = $1';
const shape = (me: Worker, row: any) => ({ ...iso(row), access: accessOf(me, row.myRole) });

async function search(q: Q, me: Worker, a: any) {
  const runs = me.role === 'ADMIN' || me.role === 'MANAGER';
  const { rows } = await q.query(
    `select ${ITEM} ${FROM}
     where i.archived = $2 and ($3 or p.role is not null or i.status = 'PUBLISHED')
       and ($4::text is null or i.name ilike $4 or i.summary ilike $4 or exists (select from unnest(i.other_names || i.labels) w where w ilike $4))
       and ($5::text is null or i.type = $5) and ($6::text is null or i.status = $6) and ($7::text is null or $7 = any (i.labels))
       and (not $8 or exists (select from stars s where s.item_id = i.id and s.user_id = $1))
     order by ${a.sort === 'NAME' ? 'lower(i.name), i.id' : 'i.updated_at desc, i.id desc'} limit 200`,
    [
      me.userId,
      !!a.archived,
      runs,
      a.search?.trim() ? `%${a.search.trim().replace(/[\\%_]/g, '\\$&')}%` : null,
      a.type,
      a.status,
      a.label,
      !!a.starred,
    ],
  );
  return rows.map((r) => shape(me, r));
}

/** Read one version: the draft, the live one, a past one, or a single save from the history. */
export async function read(
  q: Q,
  me: Worker,
  itemId: number,
  a: { which?: string; versionId?: number | null; saveId?: number | null },
) {
  const { access } = await open(q, me, itemId);
  const wantsDraft = a.saveId != null || (a.versionId == null && a.which === 'DRAFT');
  if (wantsDraft && !access.canSeeDraft)
    throw new Problem("This isn't published, or you don't have access to it.", 'NOT_FOUND');
  const row = a.saveId
    ? (
        await q.query<any>(
          `select v.id as "versionId", 'SAVE' as state, v.number, s.content, s.revision, s.at, u.name as by, '' as notes, v.authors
           from saves s join versions v on v.id = s.version_id join users u on u.id = s.user_id where s.id = $1 and s.item_id = $2`,
          [a.saveId, itemId],
        )
      ).rows[0]
    : (
        await q.query<any>(
          `select v.id as "versionId", v.state, v.number, v.content, v.revision, v.published_at as at, u.name as by, v.notes, v.authors
           from versions v left join users u on u.id = v.published_by
           where v.item_id = $1 and case when $2::int is null then v.state = $3 else v.id = $2 end`,
          [itemId, a.versionId, a.which ?? 'LIVE'],
        )
      ).rows[0];
  if (!row || (row.state === 'DRAFT' && !access.canSeeDraft))
    throw new Problem("This isn't published, or you don't have access to it.", 'NOT_FOUND');
  return iso(row);
}

export const library: Module = {
  types: /* GraphQL */ `
    scalar JSON
    enum ItemType {
      PATHWAY
      DOCUMENT
      PROTOCOL
      POLICY
      PROCEDURE
      GUIDELINE
    }
    enum Kind {
      PATHWAY
      DOCUMENT
    }
    enum Status {
      UNPUBLISHED
      PUBLISHED
    }
    enum ItemRole {
      OWNER
      EDITOR
      COMMENTER
      VIEWER
    }
    enum Which {
      DRAFT
      LIVE
    }
    enum Sort {
      UPDATED
      NAME
    }
    type Access {
      role: ItemRole
      canSeeDraft: Boolean!
      canComment: Boolean!
      canEdit: Boolean!
      canPublish: Boolean!
      canManage: Boolean!
    }
    "A pathway or a document. Its content lives in versions."
    type Item {
      id: Int!
      kind: Kind!
      type: ItemType!
      name: String!
      otherNames: [String!]!
      labels: [String!]!
      summary: String!
      status: Status!
      archived: Boolean!
      requested: Boolean!
      liveVersion: String
      reviewOn: String
      updatedAt: String!
      starred: Boolean!
      access: Access!
    }
    type Version {
      versionId: Int!
      state: String!
      number: String
      content: JSON!
      revision: Int!
      notes: String!
      authors: JSON!
      by: String
      at: String
    }
    type ItemPerson {
      id: Int!
      name: String!
      role: ItemRole!
    }
    type Saved {
      revision: Int!
      "The merged pathway, when a colleague had also changed it."
      content: JSON
    }
    extend type Query {
      items(
        search: String
        type: ItemType
        status: Status
        label: String
        starred: Boolean
        archived: Boolean
        sort: Sort
      ): [Item!]!
      item(id: Int!): Item!
      labels: [String!]!
      version(itemId: Int!, which: Which, versionId: Int, saveId: Int): Version!
      itemPeople(itemId: Int!): [ItemPerson!]!
    }
    extend type Mutation {
      createItem(type: ItemType!, name: String!): Int!
      duplicateItem(id: Int!, name: String!): Int!
      updateItem(
        id: Int!
        name: String
        type: ItemType
        labels: [String!]
        otherNames: [String!]
        summary: String
      ): Boolean!
      archiveItem(id: Int!, on: Boolean!): Boolean!
      star(id: Int!, on: Boolean!): Boolean!
      "Leave role out to remove the person."
      setItemPerson(itemId: Int!, userId: Int!, role: ItemRole): Boolean!
      "Send only what changed. base is the revision this tab last saw."
      savePathway(itemId: Int!, base: Int!, changes: JSON!, force: Boolean): Saved!
      saveDocument(itemId: Int!, base: Int!, content: JSON!, force: Boolean): Saved!
    }
  `,
  Query: {
    items: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => search(q, me, a)),
    item: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.id);
        return shape(me, (await q.query(`select ${ITEM} ${FROM} where i.id = $2`, [me.userId, a.id])).rows[0]);
      }),
    labels: (_, ctx) =>
      inOrg(ctx, 'ANY', async (q) =>
        (
          await q.query<{ l: string }>(
            'select distinct l from items, unnest(labels) l where not archived order by l limit 200',
          )
        ).rows.map((r) => r.l),
      ),
    version: (a, ctx) => inOrg(ctx, 'ANY', (q, me) => read(q, me, a.itemId, a)),
    itemPeople: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await open(q, me, a.itemId, 'canSeeDraft');
        return (
          await q.query(
            'select u.id, u.name, p.role from item_people p join users u on u.id = p.user_id where p.item_id = $1 order by lower(u.name)',
            [a.itemId],
          )
        ).rows;
      }),
  },
  Mutation: {
    createItem: (a, ctx) => inOrg(ctx, ['MEMBER', 'MANAGER', 'ADMIN'], (q, me) => createItem(q, me, a)),
    duplicateItem: (a, ctx) =>
      inOrg(ctx, ['MEMBER', 'MANAGER', 'ADMIN'], async (q, me) => {
        const { item, access } = await open(q, me, a.id);
        const from = (await read(q, me, a.id, { which: access.canSeeDraft ? 'DRAFT' : 'LIVE' })) as Version;
        return createItem(q, me, { type: item.type, name: a.name, content: copyContent(from.content) });
      }),
    updateItem: (a, ctx) => done(inOrg(ctx, 'ANY', (q, me) => updateItem(q, me, a))),
    archiveItem: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          const { item } = await open(q, me, a.id, 'canManage');
          if (a.on && item.status === 'PUBLISHED') throw new Problem('Unpublish this before you archive it.');
          await q.query('update items set archived = $2 where id = $1', [a.id, a.on]);
          await log(q, me.orgId, me.name, `${a.on ? 'archived' : 'brought back'} "${item.name}"`);
        }),
      ),
    star: (a, ctx) =>
      done(
        inOrg(ctx, 'ANY', async (q, me) => {
          await open(q, me, a.id);
          await (a.on
            ? q.query('insert into stars (org_id, item_id, user_id) values ($1, $2, $3) on conflict do nothing', [
                me.orgId,
                a.id,
                me.userId,
              ])
            : q.query('delete from stars where item_id = $1 and user_id = $2', [a.id, me.userId]));
        }),
      ),
    setItemPerson: (a, ctx) => done(inOrg(ctx, 'ANY', (q, me) => setPerson(q, me, a.itemId, a.userId, a.role ?? null))),
    savePathway: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await writable(q, me, a.itemId, 'PATHWAY');
        return savePathway(q, me, a.itemId, a.base, a.changes ?? {}, a.force);
      }),
    saveDocument: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        await writable(q, me, a.itemId, 'DOCUMENT');
        return saveDocument(q, me, a.itemId, a.base, a.content, a.force);
      }),
  },
};

/** Every change to a draft passes through here. */
export async function writable(q: Q, me: Worker, itemId: number, kind?: Item['kind']) {
  const { item } = await open(q, me, itemId, 'canEdit');
  if (kind && item.kind !== kind) throw new Problem(`This isn't a ${kind.toLowerCase()}.`);
  if (item.archived) throw new Problem('Bring this back from the archive before you edit it.');
  await checkLock(q, me, itemId);
  return item;
}
