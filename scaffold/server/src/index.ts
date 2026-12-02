import { createServer } from 'node:http';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { ensureIndexes } from './models/indexes.js';
import { getRedis } from './redis.js';
import { attachWebSocket } from './services/realtime.service.js';
import { startWorker } from './services/worker.service.js';

process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});

const app = createApp();
const server = createServer(app);

server.listen(config.port, () => {
  console.log(`server on http://localhost:${config.port}`);
});

(async () => {
  const db = await getDb();
  await getRedis().ping();
  await ensureIndexes(db);
  attachWebSocket(server, db);
  startWorker(db);
  app.locals.ready = true;
  console.log('server ready');
})().catch((err) => {
  console.error('startup failed:', err);
});
