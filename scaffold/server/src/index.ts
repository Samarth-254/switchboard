import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { getRedis } from './redis.js';
import { ensureIndexes } from './indexes.js';
import { startWorker } from './outbox.js';
import { webhookHandler } from './webhook.js';
import { authRouter } from './auth.js';
import { apiRouter } from './api.js';
import { graderRouter } from './grader.js';
import { attachWebSocket } from './ws.js';

process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});

const app = express();
let ready = false;

app.post(
  '/webhooks/pigeon',
  express.raw({ type: '*/*', limit: '100kb' }),
  webhookHandler,
);

app.use(express.json({ limit: '100kb' }));
app.use('/auth', authRouter);
app.use('/api', apiRouter);
app.use('/__grader', graderRouter);

app.get('/healthz', (_req, res) => {
  if (!ready) {
    res.status(503).json({ ok: false });
    return;
  }
  res.json({ ok: true });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('request error:', err);
  res.status(400).json({ error: 'bad_request' });
});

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
  ready = true;
  console.log('server ready');
})().catch((err) => {
  console.error('startup failed:', err);
});
