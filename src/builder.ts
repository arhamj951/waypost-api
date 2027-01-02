import { log, Problem } from './accounts';
import { build, choose, compare, type Picks } from './compare';
import { isPathway, type Pathway } from './content';
import { inOrg, type Module, type Worker } from './context';
import type { Q } from './db';
import { createItem, open, read } from './library';

interface Side {
  which?: string;
  versionId?: number;
  saveId?: number;
}
/** Load both sides, with the older one first. */
async function sides(q: Q, me: Worker, itemId: number, one: Side, two: Side) {
  const { item } = await open(q, me, itemId, 'canSeeDraft');
  if (item.kind !== 'PATHWAY') throw new Problem('Only pathways can be compared.');
  const [x, y] = [await read(q, me, itemId, one), await read(q, me, itemId, two)];
  const [a, b] = x.revision <= y.revision ? [x, y] : [y, x];
  if (!isPathway(a.content) || !isPathway(b.content)) throw new Problem('Only pathways can be compared.');
  return { item, a, b, swapped: a !== x, old: a.content as Pathway, now: b.content as Pathway };
}
const parsePicks = (raw: unknown): Picks =>
  Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => ['A', 'B', 'OUT'].includes(v as string))) as Picks;

export const builder: Module = {
  types: /* GraphQL */ `
    "One side of a comparison: the draft, the live version, a past version or a single save."
    input Side {
      which: Which
      versionId: Int
      saveId: Int
    }
    enum Choice {
      A
      B
      OUT
    }
    type Comparison {
      "The older side."
      a: Version!
      b: Version!
      "True when the sides were given newest first."
      swapped: Boolean!
      steps: JSON!
    }
    type Counts {
      steps: Int!
      fromA: Int!
      fromB: Int!
      unchanged: Int!
      leftOut: Int!
    }
    type Build {
      picks: JSON!
      "What else changed because of the last choice."
      notes: [String!]!
      counts: Counts!
      content: JSON!
    }
    extend type Query {
      compare(itemId: Int!, one: Side!, two: Side!): Comparison!
      "See what a set of choices makes. Pass track and choice to make one more choice."
      build(itemId: Int!, one: Side!, two: Side!, picks: JSON!, track: String, choice: Choice, look: Choice): Build!
    }
    extend type Mutation {
      "Create a new pathway from the choices. Neither original changes."
      createFromBuild(itemId: Int!, one: Side!, two: Side!, picks: JSON!, look: Choice, name: String!): Int!
    }
  `,
  Query: {
    compare: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const s = await sides(q, me, a.itemId, a.one, a.two);
        return { a: s.a, b: s.b, swapped: s.swapped, steps: compare(s.old, s.now) };
      }),
    build: (a, ctx) =>
      inOrg(ctx, 'ANY', async (q, me) => {
        const s = await sides(q, me, a.itemId, a.one, a.two);
        const picks = parsePicks(a.picks);
        const made = a.track && a.choice ? choose(s.old, s.now, picks, a.track, a.choice) : { picks, notes: [] };
        return { ...made, ...build(s.old, s.now, made.picks, a.look === 'A' ? 'A' : 'B') };
      }),
  },
  Mutation: {
    createFromBuild: (a, ctx) =>
      inOrg(ctx, ['MEMBER', 'MANAGER', 'ADMIN'], async (q, me) => {
        const s = await sides(q, me, a.itemId, a.one, a.two);
        const { content } = build(s.old, s.now, parsePicks(a.picks), a.look === 'A' ? 'A' : 'B');
        if (!content.steps.length) throw new Problem('Keep at least one step.');
        // An old save can point to an item that's gone. Keep the step, without that attachment.
        const ids = content.steps.flatMap((x) => x.items);
        const alive = new Set(
          (await q.query<{ id: number }>('select id from items where id = any ($1::int[])', [ids])).rows.map(
            (r) => r.id,
          ),
        );
        content.steps = content.steps.map((x) => ({ ...x, items: x.items.filter((i) => alive.has(i)) }));
        const id = await createItem(q, me, { type: 'PATHWAY', name: a.name, content });
        await log(q, me.orgId, me.name, `built it from two versions of "${s.item.name}"`);
        return id;
      }),
  },
};
