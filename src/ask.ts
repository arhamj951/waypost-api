import { log, Problem } from './accounts';
import { isPathway, type Content, type DocNode } from './content';
import { done, inOrg, iso, type Ctx, type Module } from './context';
import type { Db, Q } from './db';
import { followUps, onUnpublish } from './publishing';

const ended = (t = '') => (/[.?!]$/.test(t) ? t : `${t}.`);

export interface Found {
  n: number;
  itemId: number;
  item: string;
  version: string;
  track: string | null;
  title: string;
  text: string;
}
/** The AI half of Ask. Tests use a pretend one, and the app works without any. */
export interface Writer {
  searchWords(question: string): Promise<unknown>;
  answer(question: string, passages: Found[]): Promise<unknown>;
}
let writer: Writer | null = null;
export const useWriter = (w: Writer | null) => void (writer = w);

const TOP = 12,
  KEEP_DAYS = 90,
  PER_MINUTE = 10;
interface Passage {
  track: string | null;
  title: string;
  text: string;
}

/** Cut content into short passages that make sense by themselves. */
export function passagesOf(c: Content): Passage[] {
  if (isPathway(c)) {
    const title = new Map(c.steps.map((s) => [s.id, s.title]));
    return c.steps
      .filter((s) => s.kind !== 'group' && s.kind !== 'title')
      .map((s) => {
        const next = c.arrows
          .filter((a) => a.from === s.id && title.get(a.to))
          .map((a) => (a.label ? `If "${a.label}": ${ended(title.get(a.to))}` : `Next: ${ended(title.get(a.to))}`));
        const lines = [
          s.title,
          s.text,
          s.include.length ? `Covers: ${s.include.join('; ')}.` : '',
          s.exclude.length ? `Does not cover: ${s.exclude.join('; ')}.` : '',
          ...s.checklist,
          ...s.evidence.map((e) => `${e.title}. ${e.text}`),
          ...next,
        ];
        return { track: s.track, title: s.title, text: lines.filter((l) => l.trim()).join('\n') };
      })
      .filter((p) => p.text);
  }
  const out: Passage[] = [];
  let heading = '',
    lines: string[] = [];
  const flush = () => {
    if (lines.length) out.push({ track: null, title: heading, text: [heading, ...lines].filter(Boolean).join('\n') });
    lines = [];
  };
  for (const block of c.body.content ?? []) {
    const text = plain(block);
    if (block.type === 'heading') {
      flush();
      heading = text;
    } else if (text) {
      if (lines.join('\n').length + text.length > 1200) flush();
      lines.push(text);
    }
  }
  flush();
  return out;
}
const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'taskItem', 'tableRow', 'codeBlock']);
export function plain(n: DocNode): string {
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  const join = n.type === 'tableRow' ? ' | ' : '';
  const inner = (n.content ?? []).map((c) => plain(c) + (!join && BLOCKS.has(c.type) ? '\n' : '')).join(join);
  return inner.replace(/\n+/g, '\n').trim();
}

/** Replace an item's passages with those of its live version. */
async function index(q: Q, itemId: number) {
  await forget(q, itemId);
  const v = (
    await q.query<{ id: number; org_id: number; content: Content; name: string; names: string[] }>(
      `select v.id, v.org_id, v.content, i.name, i.other_names || i.labels as names from versions v join items i on i.id = v.item_id
       join orgs o on o.id = v.org_id where v.item_id = $1 and v.state = 'LIVE' and o.ask_on`,
      [itemId],
    )
  ).rows[0];
  if (!v) return;
  for (const p of passagesOf(v.content))
    await q.query(
      `insert into passages (org_id, item_id, version_id, track, title, text, search) values ($1, $2, $3, $4, $5, $6,
       setweight(to_tsvector('english', $7), 'A') || to_tsvector('english', $6))`,
      [v.org_id, itemId, v.id, p.track, p.title, p.text, [v.name, ...v.names, p.title].join(' ')],
    );
}
const forget = (q: Q, itemId: number) => q.query('delete from passages where item_id = $1', [itemId]);
followUps.INDEX = async (q, run) => {
  for (const id of [run.item_id, ...(run.result.attached ?? [])]) await index(q, id);
};
onUnpublish.push(forget);

/** Passages that share words with the question. Without AI, most of the question's words have to match. */
async function find(q: Q, words: string, strict: boolean): Promise<Found[]> {
  const clean = words.replace(/n[’']t\b/gi, ' ').replace(/[’']s\b/gi, ' ');
  const { rows } = await q.query<Found>(
    `with asked as (select unnest(tsvector_to_array(to_tsvector('english', $1))) as word),
     hits as (select p.id, count(*) as n from passages p join asked on p.search @@ (quote_literal(word))::tsquery group by p.id)
     select (row_number() over (order by h.n desc, ts_rank(p.search, (select string_agg(quote_literal(word), ' | ')::tsquery from asked)) desc, p.id))::int as n,
     p.item_id as "itemId", i.name as item, v.number as version, p.track, p.title, p.text
     from hits h join passages p on p.id = h.id join items i on i.id = p.item_id join versions v on v.id = p.version_id and v.state = 'LIVE'
     where not $2 or h.n * 2 > (select count(*) from asked) order by 1 limit ${TOP}`,
    [clean, strict],
  );
  return rows;
}

interface Reply {
  found: boolean;
  answer: string;
  why: string;
  sources: Found[];
  byAi: boolean;
}
const NOTHING: Reply = { found: false, answer: '', why: '', sources: [], byAi: false };

/** Trust a written answer only if it names passages it was really given. */
export function check(raw: any, given: Found[]): Reply {
  if (typeof raw?.found !== 'boolean' || typeof raw.answer !== 'string' || !Array.isArray(raw.sources))
    throw new Error('The answer has the wrong shape.');
  const sources = given.filter((p) => raw.sources.includes(p.n));
  if (!raw.found || !raw.answer.trim() || !sources.length) return NOTHING;
  return { found: true, answer: raw.answer.trim(), why: String(raw.why ?? '').trim(), sources, byAi: true };
}

async function ask(ctx: Ctx, raw: string) {
  const question = raw.trim().replace(/\s+/g, ' ');
  if (!question || question.length > 500) throw new Problem('Write a question of up to 500 characters.');
  await inOrg(ctx, 'ANY', async (q, me) => {
    if (!(await isOn(q))) throw new Problem("Ask isn't switched on for your organisation.", 'OFF');
    const { rows } = await q.query<{ n: number }>(
      `select count(*)::int as n from asks where user_id = $1 and at > now() - interval '1 minute'`,
      [me.userId],
    );
    if (rows[0].n >= PER_MINUTE) throw new Problem("That's a lot of questions. Try again in a minute.", 'SLOW_DOWN');
  });
  const search = (words: string, strict: boolean) => inOrg(ctx, 'ANY', (q) => find(q, words, strict));
  const plainly = async (): Promise<Reply> => {
    const sources = (await search(question, true)).slice(0, 3);
    return sources.length ? { ...NOTHING, found: true, sources } : NOTHING;
  };
  let out: Reply;
  // No database connection is held while waiting for the AI.
  if (!writer) out = await plainly();
  else
    try {
      const words = await writer.searchWords(question);
      const given = await search(
        [question, ...(Array.isArray(words) ? words.map(String).slice(0, 12) : [])].join(' '),
        false,
      );
      out = given.length ? check(await writer.answer(question, given), given) : NOTHING;
    } catch (e) {
      console.error('The AI could not answer, so Ask is showing matching passages', e);
      out = await plainly();
    }
  await inOrg(ctx, 'ANY', (q, me) =>
    q.query('insert into asks (org_id, user_id, question, found, answer, sources) values ($1, $2, $3, $4, $5, $6)', [
      me.orgId,
      me.userId,
      question,
      out.found,
      out.answer,
      JSON.stringify(out.sources.map((s) => s.itemId)),
    ]),
  );
  return out;
}
const isOn = async (q: Q) => (await q.query<{ on: boolean }>('select ask_on as on from orgs')).rows[0].on;

/** Questions are only kept for a while. */
export const forgetOldQuestions = (db: Db) =>
  db.system((q) => q.query(`delete from asks where at < now() - interval '${KEEP_DAYS} days'`));

export const asking: Module = {
  types: /* GraphQL */ `
    "A passage from a published version."
    type Source {
      itemId: Int!
      item: String!
      version: String!
      "The step it comes from, if it's a pathway."
      track: String
      title: String!
      text: String!
    }
    type Answer {
      "False when the library doesn't cover the question."
      found: Boolean!
      "Written by AI from the sources. Empty when AI isn't set up, and then the sources are the answer."
      answer: String!
      why: String!
      sources: [Source!]!
      byAi: Boolean!
    }
    type AskSettings {
      on: Boolean!
      ai: Boolean!
    }
    type Gap {
      question: String!
      times: Int!
      last: String!
    }
    extend type Query {
      askSettings: AskSettings!
      "Questions from the last 90 days that the library couldn't answer."
      gaps: [Gap!]!
    }
    extend type Mutation {
      "A mutation because every question is recorded."
      ask(question: String!): Answer!
      setAsk(on: Boolean!): Boolean!
    }
  `,
  Query: {
    askSettings: (_, ctx) => inOrg(ctx, 'ANY', async (q) => ({ on: await isOn(q), ai: !!writer })),
    gaps: (_, ctx) =>
      inOrg(ctx, ['ADMIN', 'MANAGER'], async (q) =>
        (
          await q.query(
            `select min(question) as question, count(*)::int as times, max(at) as last from asks where not found
             group by lower(question) order by times desc, last desc limit 100`,
          )
        ).rows.map(iso),
      ),
  },
  Mutation: {
    ask: (a, ctx) => ask(ctx, a.question),
    setAsk: (a, ctx) =>
      done(
        inOrg(ctx, ['ADMIN'], async (q, me) => {
          await q.query('update orgs set ask_on = $1', [a.on]);
          const { rows } = await q.query<{ id: number }>(`select id from items where status = 'PUBLISHED'`);
          for (const { id } of rows) await index(q, id);
          if (!a.on) await q.query('delete from passages');
          await log(q, me.orgId, me.name, `switched Ask ${a.on ? 'on' : 'off'}`);
        }),
      ),
  },
};
