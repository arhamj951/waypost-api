import { randomUUID } from 'node:crypto';
import { Problem } from './accounts';

export const STEP_KINDS = ['step', 'question', 'criteria', 'end', 'note', 'title', 'group'] as const;
export const COLOURS = ['plain', 'green', 'yellow', 'red', 'blue', 'grey'] as const;
export const SIDES = ['top', 'right', 'bottom', 'left'] as const;
export type Side = (typeof SIDES)[number];

export interface Evidence {
  id: string;
  title: string;
  text: string;
  refs: string[];
}
export interface Step {
  id: string;
  /** Stays the same when a step is copied into a new version. Comparison depends on it. */
  track: string;
  kind: (typeof STEP_KINDS)[number];
  title: string;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  colour: (typeof COLOURS)[number];
  /** The group this step sits in. */
  parent: string | null;
  /** For "who it's for" steps. */
  include: string[];
  exclude: string[];
  evidence: Evidence[];
  checklist: string[];
  links: { label: string; url: string }[];
  /** Other library items attached to this step. */
  items: number[];
}
export interface Arrow {
  id: string;
  from: string;
  to: string;
  fromSide: Side;
  toSide: Side;
  label: string;
  dashed: boolean;
}
export interface Pathway {
  steps: Step[];
  arrows: Arrow[];
  look: { background: (typeof COLOURS)[number]; grid: boolean };
}
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: DocNode[];
}
export interface Document {
  body: DocNode;
  page: { size: 'A4' | 'Letter'; landscape: boolean };
}
export type Content = Pathway | Document;

const bad = (message: string): never => {
  throw new Problem(message);
};
const text = (v: unknown, max: number, what: string) => {
  const s = v ?? '';
  if (typeof s !== 'string') return bad(`${what} must be text.`);
  return s.length > max ? bad(`${what} can be at most ${max} characters.`) : s;
};
const list = (v: unknown, max: number, what: string): any[] => {
  if (v == null) return [];
  return !Array.isArray(v) || v.length > max ? bad(`${what} can have at most ${max} entries.`) : v;
};
const oneOf = <T extends string>(v: unknown, all: readonly T[], otherwise: T) =>
  all.includes(v as T) ? (v as T) : otherwise;
const id = (v: unknown) =>
  typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? v : bad('Every step and arrow needs its own id.');
const size = (v: unknown, min: number, max: number) =>
  Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v as number))) : bad('A step needs a place and a size.');
export const webLink = (v: unknown, also: string[] = []) => {
  const url = text(v, 2000, 'A link').trim();
  const ok = URL.canParse(url) && ['http:', 'https:', ...also].includes(new URL(url).protocol);
  return ok ? url : bad('A link must start with https:// or http://.');
};

/** Rebuild a step from untrusted input, so only known fields in the right shape are ever stored. */
export function parseStep(s: any): Step {
  return {
    id: id(s?.id),
    track: id(s.track ?? s.id),
    kind: oneOf(s.kind, STEP_KINDS, 'step'),
    title: text(s.title, 200, 'A step title'),
    text: text(s.text, 4000, 'The text of a step'),
    x: size(s.x, -100_000, 100_000),
    y: size(s.y, -100_000, 100_000),
    w: size(s.w, 60, 4000),
    h: size(s.h, 30, 4000),
    colour: oneOf(s.colour, COLOURS, 'plain'),
    parent: s.parent ? id(s.parent) : null,
    include: list(s.include, 40, 'Who it covers').map((t) => text(t, 300, 'A criterion')),
    exclude: list(s.exclude, 40, "Who it doesn't cover").map((t) => text(t, 300, 'A criterion')),
    evidence: list(s.evidence, 20, 'Evidence').map((e) => ({
      id: id(e?.id),
      title: text(e.title, 200, 'An evidence title'),
      text: text(e.text, 4000, 'Evidence'),
      refs: list(e.refs, 30, 'References').map((r) => text(r, 600, 'A reference')),
    })),
    checklist: list(s.checklist, 40, 'A checklist').map((t) => text(t, 300, 'A checklist entry')),
    links: list(s.links, 20, 'Links').map((l) => ({ label: text(l?.label, 200, 'A link name'), url: webLink(l?.url) })),
    items: list(s.items, 20, 'Attached items').map((n) =>
      Number.isInteger(n) ? n : bad("That item can't be attached."),
    ),
  };
}
export const parseArrow = (a: any): Arrow => ({
  id: id(a?.id),
  from: id(a.from),
  to: id(a.to),
  fromSide: oneOf(a.fromSide, SIDES, 'bottom'),
  toSide: oneOf(a.toSide, SIDES, 'top'),
  label: text(a.label, 120, 'An arrow label'),
  dashed: a.dashed === true,
});
export const parseLook = (l: any): Pathway['look'] => ({
  background: oneOf(l?.background, COLOURS, 'plain'),
  grid: l?.grid !== false,
});

/** Drop arrows that lost a step and parents that no longer exist, then check the whole. */
export function tidy(p: Pathway): Pathway {
  if (p.steps.length > 400) bad('A pathway can have at most 400 steps.');
  if (p.arrows.length > 800) bad('A pathway can have at most 800 arrows.');
  const groups = new Set(p.steps.filter((s) => s.kind === 'group').map((s) => s.id));
  const ids = new Set(p.steps.map((s) => s.id));
  if (ids.size < p.steps.length) bad('Every step and arrow needs its own id.');
  // Two steps can't share a tracking number. The one that came first keeps it.
  const seen = new Set<string>();
  const unique = p.steps.map((s) => {
    const track = seen.has(s.track) ? s.id : s.track;
    seen.add(track);
    return track === s.track ? s : { ...s, track };
  });
  return {
    ...p,
    steps: unique.map((s) => (s.parent && (!groups.has(s.parent) || s.kind === 'group') ? { ...s, parent: null } : s)),
    arrows: p.arrows.filter((a) => ids.has(a.from) && ids.has(a.to)),
  };
}

const NODES: Record<string, string[]> = {
  doc: [],
  paragraph: [],
  text: [],
  heading: ['level'],
  bulletList: [],
  orderedList: ['start'],
  listItem: [],
  taskList: [],
  taskItem: ['checked'],
  blockquote: [],
  codeBlock: [],
  horizontalRule: [],
  hardBreak: [],
  table: [],
  tableRow: [],
  tableHeader: ['colspan', 'rowspan'],
  tableCell: ['colspan', 'rowspan'],
};
const MARKS = ['bold', 'italic', 'underline', 'strike', 'code', 'link'];

function parseNode(n: any, depth: number): DocNode {
  if (depth > 40) bad('That document is nested too deeply.');
  const allowed = NODES[n?.type];
  if (!allowed) return bad("The document holds something this app can't store.");
  const out: DocNode = { type: n.type };
  const attrs = allowed.filter((k) => ['number', 'boolean'].includes(typeof n.attrs?.[k])).map((k) => [k, n.attrs[k]]);
  if (attrs.length) out.attrs = Object.fromEntries(attrs);
  if (n.type === 'text') out.text = text(n.text, 100_000, 'Text');
  if (Array.isArray(n.marks) && n.marks.length)
    out.marks = n.marks.map((m: any) => {
      if (!MARKS.includes(m?.type)) bad("The document holds something this app can't store.");
      return m.type === 'link'
        ? { type: 'link', attrs: { href: webLink(m.attrs?.href, ['mailto:']) } }
        : { type: m.type };
    });
  if (Array.isArray(n.content)) out.content = n.content.map((c: any) => parseNode(c, depth + 1));
  return out;
}
export function parseDocument(c: any): Document {
  const body = parseNode(c?.body, 0);
  if (body.type !== 'doc') bad('That document could not be read.');
  return { body, page: { size: c.page?.size === 'Letter' ? 'Letter' : 'A4', landscape: c.page?.landscape === true } };
}

export const isPathway = (c: Content): c is Pathway => 'steps' in c;
export const blank = (kind: 'PATHWAY' | 'DOCUMENT'): Content =>
  kind === 'PATHWAY'
    ? { steps: [], arrows: [], look: { background: 'plain', grid: true } }
    : { body: { type: 'doc', content: [{ type: 'paragraph' }] }, page: { size: 'A4', landscape: false } };

/** Copy a pathway for a new item. Ids change and tracking numbers don't, so the two can still be compared. */
export function copyContent(c: Content): Content {
  if (!isPathway(c)) return c;
  const ids = new Map(c.steps.map((s) => [s.id, randomUUID()]));
  return {
    ...c,
    steps: c.steps.map((s) => ({ ...s, id: ids.get(s.id)!, parent: s.parent && ids.get(s.parent)! })),
    arrows: c.arrows.map((a) => ({ ...a, id: randomUUID(), from: ids.get(a.from)!, to: ids.get(a.to)! })),
  };
}

/** Compare by value. PostgreSQL may hand keys back in a different order. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = Object.keys(a),
    y = Object.keys(b);
  return x.length === y.length && x.every((k) => k in b && same((a as any)[k], (b as any)[k]));
}
/** The library items a pathway points to. */
export const attachedItems = (c: Content) => (isPathway(c) ? [...new Set(c.steps.flatMap((s) => s.items))] : []);
