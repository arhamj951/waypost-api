import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Session } from './accounts';
import type { Worker } from './context';
import type { Db } from './db';
import { open } from './library';

export interface Change {
  itemId: number;
  /** The name of the mutation, or "published". */
  what: string;
  by: string;
  /** The tab that made the change, which can ignore its own news. */
  tab: string;
}
const bus = new EventEmitter().setMaxListeners(0);
export const announce = (c: Change) => bus.emit(String(c.itemId), c);

/** Server-sent events for one item. They say that something changed, never what it says now: the tab asks for that itself. */
export async function stream(db: Db, me: Session | null, req: IncomingMessage, res: ServerResponse) {
  const itemId = Number(new URL(req.url!, 'http://localhost').searchParams.get('item'));
  const allowed = async () =>
    !!me?.orgId &&
    db
      .org(me.orgId, (q) => open(q, { ...me, tab: '' } as Worker, itemId, 'canSeeDraft'))
      .then(
        () => true,
        () => false,
      );
  if (!Number.isInteger(itemId) || !(await allowed())) return void res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.write(': open\n\n');
  const send = (c: Change) => res.write(`data: ${JSON.stringify(c)}\n\n`);
  const beat = setInterval(() => res.write(': still here\n\n'), 25_000);
  bus.on(String(itemId), send);
  req.on('close', () => {
    clearInterval(beat);
    bus.off(String(itemId), send);
  });
}
