import type { Db } from 'mongodb';
import { config } from '../config.js';
import { claimDue, processOne } from './outbox.service.js';
import { cooldownLeftMs } from './rateLimit.service.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function startWorker(db: Db): () => void {
  let stopped = false;
  const workspaces = Object.keys(config.pigeon.apiKeys);

  const loop = async () => {
    while (!stopped) {
      try {
        let didWork = false;
        for (const ws of workspaces) {
          if (stopped) break;
          if ((await cooldownLeftMs(ws)) > 0) continue;
          const msg = await claimDue(db, ws);
          if (msg) {
            didWork = true;
            await processOne(db, ws, msg);
          }
        }
        if (!didWork && !stopped) {
          await sleep(200);
        }
      } catch (err) {
        console.error('outbox worker error:', err);
        if (!stopped) {
          await sleep(500);
        }
      }
    }
  };

  for (let i = 0; i < 4; i++) {
    void loop();
  }

  return () => {
    stopped = true;
  };
}
