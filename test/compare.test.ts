import { describe, expect, it } from 'vitest';
import { build, choose, compare, suggestNotes, type Picks } from '../src/compare';
import { parseArrow, parseStep, tidy, type Pathway } from '../src/content';
import { arrow, create, draft, founder, join, save, step } from './helpers';

const make = (steps: object[], arrows: object[] = []): Pathway =>
  tidy({ steps: steps.map(parseStep), arrows: arrows.map(parseArrow), look: { background: 'plain', grid: true } });
const titles = (p: Pathway) => p.steps.map((s) => s.title).sort();
/** Arrows as "from > to", by title, so new ids don't matter. */
const links = (p: Pathway) => {
  const t = new Map(p.steps.map((s) => [s.id, s.title]));
  return p.arrows.map((x) => `${t.get(x.from)} > ${t.get(x.to)}`).sort();
};

const A = make([step('ask'), step('old'), step('end')], [arrow('ask', 'old'), arrow('old', 'end')]);
const B = make(
  [step('ask'), step('new'), step('end', { title: 'finish' })],
  [arrow('ask', 'new'), arrow('new', 'end')],
);

describe('compare', () => {
  it('matches steps by tracking number and names what changed', () => {
    const a = make([step('x', { track: 't' })]),
      b = make([step('y', { track: 't', title: 'x', text: 'More', x: 50 })]);
    expect(compare(a, b)).toMatchObject([{ status: 'EDITED', fields: ['text', 'place or size'] }]);
    expect(compare(A, B).map((e) => e.status)).toEqual(['SAME', 'NEW', 'EDITED', 'GONE']);
  });
  it('writes release notes from the real differences', () => {
    expect(suggestNotes(null, B)).toBe('First version.');
    expect(suggestNotes(A, B)).toBe('Added "new".\nRenamed "end" to "finish".\nRemoved "old".');
    expect(suggestNotes(A, make([step('ask', { x: 90 }), step('old'), step('end')]))).toBe('');
  });
});

describe('build', () => {
  it('starts as an exact copy of B, with new ids', () => {
    const { content, counts } = build(A, B, {});
    expect(titles(content)).toEqual(['ask', 'finish', 'new']);
    expect(links(content)).toEqual(['ask > new', 'new > finish']);
    expect(content.steps.some((s) => B.steps.some((b) => b.id === s.id))).toBe(false);
    expect(counts).toEqual({ steps: 3, fromA: 0, fromB: 2, unchanged: 1, leftOut: 1 });
  });
  it('brings a step from A with the arrows it had there', () => {
    const { content } = build(A, B, { old: 'A', new: 'OUT', end: 'A' });
    expect(links(content)).toEqual(['ask > old', 'old > end']);
  });
  it('drops an arrow when either end is left out', () => {
    expect(links(build(A, B, { new: 'OUT' }).content)).toEqual([]);
  });
  it('looks in the version of the first step, then of the second, when they differ', () => {
    // "old" comes from A and "end" from B. Only A has old > end, and only B has new > end.
    expect(links(build(A, B, { old: 'A' }).content)).toEqual([
      'ask > new',
      'ask > old',
      'new > finish',
      'old > finish',
    ]);
    const a = make([step('p', { title: 'p1' }), step('r', { title: 'r1' })]);
    const b = make([step('p', { title: 'p2' }), step('r', { title: 'r2' })], [arrow('p', 'r')]);
    expect(links(build(a, b, { p: 'A' }).content)).toEqual(['p1 > r2']);
    expect(links(build(b, a, { r: 'A' }).content)).toEqual(['p1 > r2']);
  });
  it('leaves out what is inside a group, and keeps the group of a step that is kept', () => {
    const g = make([step('g', { kind: 'group' }), step('in', { parent: 'g' }), step('out')]);
    const left = choose(make([step('out')]), g, {}, 'g', 'OUT');
    expect(left.picks).toEqual({ g: 'OUT', in: 'OUT' });
    expect(left.notes[0]).toMatch('1 step inside');
    const back = choose(make([step('out')]), g, left.picks, 'in', 'B');
    expect(back.picks).toEqual({ g: 'B', in: 'B' });
    const { steps } = build(make([step('out')]), g, back.picks).content;
    expect(steps.find((s) => s.title === 'in')!.parent).toBe(steps.find((s) => s.title === 'g')!.id);
  });
  it("ignores a choice that isn't possible", () => {
    expect(choose(A, B, {} as Picks, 'new', 'A').picks).toEqual({});
  });
});

describe('compare and build, through the API', () => {
  it('puts the older side first and creates a new pathway without touching the original', async () => {
    const p = await founder(),
      i = await create(p),
      gone = await create(p, 'POLICY', 'Gone');
    await save(p, i, 1, { steps: [step('a', { items: [gone, 999999] }), step('b')], arrows: [arrow('a', 'b')] });
    await save(p, i, 2, { steps: [step('a', { title: 'Newer' })] });
    const { saves } = await p.ok(`{ saves(itemId: ${i}) { id revision } }`);
    const old = saves.find((s: any) => s.revision === 2).id;
    const pair = `itemId: ${i}, one: { which: DRAFT }, two: { saveId: ${old} }`;
    const { compare: c } = await p.ok(`{ compare(${pair}) { swapped a { revision } steps } }`);
    expect(c).toMatchObject({ swapped: true, a: { revision: 2 } });
    expect(c.steps[0]).toMatchObject({ status: 'EDITED' });
    const { build: b } = await p.ok(`{ build(${pair}, picks: {}, track: "a", choice: A) { picks counts { fromA } } }`);
    expect(b).toEqual({ picks: { a: 'A' }, counts: { fromA: 1 } });
    const { createFromBuild: id } = await p.ok(
      `mutation { createFromBuild(${pair}, picks: { a: A }, name: "Best of both") }`,
    );
    const made = (await draft(p, id)).content;
    expect(made.steps.map((s: any) => s.title)).toEqual(['a', 'b']);
    expect(made.steps[0].items).toEqual([gone]);
    expect(made.arrows).toHaveLength(1);
    expect((await draft(p, i)).content.steps[0].title).toBe('Newer');
    const other = await join(p, 'MEMBER');
    expect((await other.fails(`{ compare(${pair}) { swapped } }`)).code).toBe('NOT_FOUND');
  });
});
