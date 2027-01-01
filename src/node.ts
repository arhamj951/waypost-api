import { mkdirSync } from 'node:fs';
import { openLocal, openServer } from './db';
import { makeServer } from './http';

const url = process.env.DATABASE_URL;
if (!url) mkdirSync('data', { recursive: true });
const db = url ? await openServer(url) : await openLocal('data/postgres');
const server = makeServer(db, { secure: process.env.NODE_ENV === 'production' });
server.listen(Number(process.env.PORT ?? 5181), '127.0.0.1', () => console.log('API ready'));
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.on(s, () => {
    server.close();
    void db.close().finally(() => process.exit(0));
  });
