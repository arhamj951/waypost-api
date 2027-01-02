import { createServer, type IncomingMessage } from 'node:http';
import { readSession, SESSION_DAYS } from './accounts';
import { run } from './api';
import type { Db } from './db';
import { work } from './jobs';
import { stream } from './live';

const COOKIE = 'waypost_session',
  MAX_BODY = 1_000_000;
const cookie = (req: IncomingMessage) =>
  req.headers.cookie
    ?.split(/;\s*/)
    .find((c) => c.startsWith(COOKIE + '='))
    ?.slice(COOKIE.length + 1);

async function body(req: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req) {
    size += p.length;
    if (size > MAX_BODY) throw new Error('too big');
    parts.push(p);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as { query?: unknown; variables?: Record<string, unknown> };
}

export const makeServer = (db: Db, { secure = false } = {}) =>
  createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method === 'GET' && req.url?.startsWith('/api/live?'))
        return await stream(db, await readSession(db, cookie(req)), req, res);
      if (req.method !== 'POST' || req.url !== '/api/graphql')
        return send(404, { errors: [{ message: 'Not found', code: 'NOT_FOUND' }] });
      // Browsers can't send JSON to another site without permission, which we never give. With SameSite cookies, that stops forged requests.
      if (!req.headers['content-type']?.startsWith('application/json'))
        return send(415, { errors: [{ message: 'Send JSON', code: 'BAD_REQUEST' }] });
      let input;
      try {
        input = await body(req);
      } catch {
        return send(400, { errors: [{ message: 'That request could not be read', code: 'BAD_REQUEST' }] });
      }
      if (typeof input?.query !== 'string')
        return send(400, { errors: [{ message: 'Send a query', code: 'BAD_REQUEST' }] });
      const me = await readSession(db, cookie(req));
      send(
        200,
        await run(
          {
            db,
            me,
            tab: String(req.headers['x-tab'] ?? '').slice(0, 64),
            wake: () => void work(db),
            setSession: (t) =>
              res.setHeader(
                'set-cookie',
                `${COOKIE}=${t ?? ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${t ? SESSION_DAYS * 86400 : 0}${secure ? '; Secure' : ''}`,
              ),
          },
          input.query,
          input.variables,
        ),
      );
    } catch (e) {
      console.error(e);
      if (!res.headersSent)
        send(500, { errors: [{ message: 'Something went wrong on our side. Try again.', code: 'INTERNAL' }] });
    }
  });
