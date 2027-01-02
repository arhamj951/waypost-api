import { mkdirSync } from 'node:fs';
import { useWriter } from './ask';
import { claudeWriter } from './claude';
import { openLocal, openServer } from './db';
import { makeServer } from './http';
import { work } from './jobs';

// Without AI, Ask shows the matching passages themselves.
if (process.env.ANTHROPIC_API_KEY || process.env.WAYPOST_AI === 'on') useWriter(claudeWriter());
const url = process.env.DATABASE_URL;
if (!url) mkdirSync('data', { recursive: true });
const db = url ? await openServer(url) : await openLocal('data/postgres');
const server = makeServer(db, { secure: process.env.NODE_ENV === 'production' });
server.listen(Number(process.env.PORT ?? 5181), '127.0.0.1', () => console.log('API ready'));
// Scheduled releases and review reminders are checked every minute.
void work(db);
setInterval(() => void work(db), 60_000).unref();
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.on(s, () => {
    server.close();
    void db.close().finally(() => process.exit(0));
  });
