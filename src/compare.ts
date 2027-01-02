import { randomUUID } from 'node:crypto';
import { same, type Arrow, type Pathway, type Step } from './content';

export type Status = 'NEW' | 'GONE' | 'EDITED' | 'SAME';
export type Pick = 'A' | 'B' | 'OUT';
export type Picks = Record<string, Pick>;
export interface Entry {
  /** The step's tracking number, which is the same in both versions. */
  track: string;
  status: Status;
  title: string;
  /** What changed, such as "text" or "evidence". */
  fields: string[];
  a: Step | null;
  b: Step | null;
}

const FIELDS: [string, (s: Step, parent?: string) => unknown][] = [
  ['title', (s) => s.title],
  ['text', (s) => s.text],
  ['who it covers', (s) => [s.include, s.exclude]],
  ['evidence', (s) => s.evidence.map(({ title, text, refs }) => ({ title, text, refs }))],
  ['checklist', (s) => s.checklist],
  ['links', (s) => s.links],
  ['attached items', (s) => s.items],
  ['shape or colour', (s) => [s.kind, s.colour]],
  ['place or size', (s) => [s.x, s.y, s.w, s.h]],
  ['group', (_, parent) => parent ?? null],
];
const tracks = (p: Pathway) => new Map(p.steps.map((s) => [s.id, s.track]));

/** Match steps by tracking number, so a step that was moved or reworded is one edit. In the order B reads, then what's gone. */
export function compare(a: Pathway, b: Pathway): Entry[] {
  const inA = new Map(a.steps.map((s) => [s.track, s])),
    inB = new Set(b.steps.map((s) => s.track));
  const trackA = tracks(a),
    trackB = tracks(b);
  const kept = b.steps.map((s): Entry => {
    const old = inA.get(s.track);
    if (!old) return { track: s.track, status: 'NEW', title: s.title, fields: [], a: null, b: s };
    const fields = FIELDS.filter(
      ([, of]) => !same(of(old, trackA.get(old.parent ?? '')), of(s, trackB.get(s.parent ?? ''))),
    ).map(([name]) => name);
    return { track: s.track, status: fields.length ? 'EDITED' : 'SAME', title: s.title, fields, a: old, b: s };
  });
  const gone = a.steps
    .filter((s) => !inB.has(s.track))
    .map((s): Entry => ({ track: s.track, status: 'GONE', title: s.title, fields: [], a: s, b: null }));
  return [...kept, ...gone];
}

const name = (title: string) => `"${title || 'Untitled step'}"`;

/** A first draft of release notes, written from the real differences. Moving a step isn't worth a note. */
export function suggestNotes(a: Pathway | null, b: Pathway): string {
  if (!a) return 'First version.';
  const lines = compare(a, b).flatMap((e) => {
    if (e.status === 'NEW') return [`Added ${name(e.title)}.`];
    if (e.status === 'GONE') return [`Removed ${name(e.title)}.`];
    const fields = e.fields.filter((f) => f !== 'place or size' && f !== 'group');
    if (!fields.length) return [];
    if (fields.length === 1 && fields[0] === 'title') return [`Renamed ${name(e.a!.title)} to ${name(e.title)}.`];
    return [`Changed the ${fields.join(', ').replace(/, ([^,]*)$/, ' and $1')} of ${name(e.title)}.`];
  });
  const extra = lines.length - 12;
  return [
    ...lines.slice(0, 12),
    ...(extra > 0 ? [`And ${extra} more ${extra === 1 ? 'change' : 'changes'}.`] : []),
  ].join('\n');
}

/** What a build uses for one step. With nothing chosen, the result is an exact copy of B. */
export const pickOf = (e: Entry, picks: Picks): Pick => picks[e.track] ?? (e.b ? 'B' : 'OUT');

/** Make one choice, and the choices that have to follow from it. */
export function choose(a: Pathway, b: Pathway, picks: Picks, track: string, pick: Pick) {
  const entries = new Map(compare(a, b).map((e) => [e.track, e]));
  const entry = entries.get(track);
  if (!entry || (pick === 'A' && !entry.a) || (pick === 'B' && !entry.b)) return { picks, notes: [] as string[] };
  const next: Picks = { ...picks, [track]: pick },
    notes: string[] = [];
  const trackA = tracks(a),
    trackB = tracks(b);
  if (pick === 'OUT') {
    const inside = [...entries.values()].filter(
      (e) =>
        pickOf(e, next) !== 'OUT' &&
        (trackA.get(e.a?.parent ?? '') === track || trackB.get(e.b?.parent ?? '') === track),
    );
    for (const e of inside) next[e.track] = 'OUT';
    if (inside.length)
      notes.push(
        `${inside.length} ${inside.length === 1 ? 'step' : 'steps'} inside ${name(entry.title)} left out too.`,
      );
  } else {
    const parent = pick === 'A' ? trackA.get(entry.a!.parent ?? '') : trackB.get(entry.b!.parent ?? '');
    const group = parent && entries.get(parent);
    if (group && pickOf(group, next) === 'OUT') {
      next[group.track] = pick;
      notes.push(`The group ${name(group.title)} is kept too, because this step sits in it.`);
    }
  }
  return { picks: next, notes };
}

/** Put the chosen steps together. Steps get new ids and keep their tracking numbers. */
export function build(a: Pathway, b: Pathway, picks: Picks, look: 'A' | 'B' = 'B') {
  const entries = compare(a, b),
    ids = new Map<string, string>(),
    from = new Map<string, Entry>();
  const chosen: { step: Step; side: 'A' | 'B' }[] = [];
  for (const e of entries) {
    const pick = pickOf(e, picks);
    const step = pick === 'A' ? e.a : pick === 'B' ? e.b : null;
    if (!step) continue;
    ids.set(e.track, randomUUID());
    from.set(e.track, e);
    chosen.push({ step, side: pick as 'A' | 'B' });
  }
  const trackOf = { A: tracks(a), B: tracks(b) };
  const steps = chosen.map(({ step, side }): Step => {
    const parent = step.parent && trackOf[side].get(step.parent);
    return { ...step, id: ids.get(step.track)!, parent: (parent && ids.get(parent)) || null };
  });

  // An unchanged step belongs to both versions, so the other end decides which arrows to use.
  const sideOf = (track: string) => {
    const e = from.get(track)!;
    return e.status === 'SAME' ? null : (pickOf(e, picks) as 'A' | 'B');
  };
  const joins = (p: Pathway, t: Map<string, string>) => {
    const out = new Map<string, Arrow[]>();
    for (const x of p.arrows) {
      const key = JSON.stringify([t.get(x.from), t.get(x.to)]);
      out.set(key, [...(out.get(key) ?? []), x]);
    }
    return out;
  };
  const by = { A: joins(a, trackOf.A), B: joins(b, trackOf.B) };
  const arrows = [...new Set([...by.B.keys(), ...by.A.keys()])].flatMap((key) => {
    const [start, end] = JSON.parse(key) as [string, string];
    if (!ids.has(start) || !ids.has(end)) return [];
    const first = sideOf(start),
      last = sideOf(end);
    const order = [...new Set(first || last ? [first, last] : ['B' as const])].filter((s) => s !== null);
    const found = order.map((s) => by[s].get(key)).find(Boolean) ?? [];
    return found.map((x) => ({ ...x, id: randomUUID(), from: ids.get(start)!, to: ids.get(end)! }));
  });
  const content: Pathway = { steps, arrows, look: look === 'A' ? a.look : b.look };
  const changed = entries.filter((e) => e.status !== 'SAME');
  const count = (pick: Pick) => changed.filter((e) => pickOf(e, picks) === pick).length;
  const counts = {
    steps: steps.length,
    fromA: count('A'),
    fromB: count('B'),
    unchanged: entries.filter((e) => e.status === 'SAME' && ids.has(e.track)).length,
    leftOut: entries.length - steps.length,
  };
  return { content, counts };
}
