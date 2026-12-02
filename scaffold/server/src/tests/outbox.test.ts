import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, type Db } from 'mongodb';
import { config } from '../config.js';
import { backoffMs, RANK } from '../lib/ranks.js';
import { ensureIndexes } from '../models/indexes.js';
import { getRedis } from '../redis.js';
import { claimConversation } from '../services/conversations.service.js';
import { applyStatus, enqueueReply } from '../services/outbox.service.js';

let client: MongoClient;
let db: Db;

before(async () => {
  client = new MongoClient(config.mongoUrl);
  await client.connect();
  db = client.db('switchboard_test');
  await db.dropDatabase();
  await ensureIndexes(db);
});

after(async () => {
  if (db) {
    await db.dropDatabase();
  }
  if (client) {
    await client.close();
  }
  await getRedis().quit();
});

describe('outbox & conversations', () => {
  it('(a) backoffMs grows and never exceeds 4250', () => {
    const a0 = backoffMs(0);
    const a1 = backoffMs(1);
    const a2 = backoffMs(2);
    const a3 = backoffMs(3);
    const a10 = backoffMs(10);

    assert.ok(a0 >= 500 && a0 <= 750);
    assert.ok(a1 >= 1000 && a1 <= 1250);
    assert.ok(a2 >= 2000 && a2 <= 2250);
    assert.ok(a3 >= 4000 && a3 <= 4250);
    assert.ok(a10 >= 4000 && a10 <= 4250);
  });

  it('(b) RANK ordering', () => {
    assert.equal(RANK.queued, 0);
    assert.equal(RANK.sent, 1);
    assert.equal(RANK.delivered, 2);
    assert.equal(RANK.failed, 2);
    assert.ok(RANK.queued < RANK.sent);
    assert.ok(RANK.sent < RANK.delivered);
    assert.ok(RANK.sent < RANK.failed);
  });

  it('(c) enqueueReply twice concurrently creates 1 outbound message and 1 out: event', async () => {
    const params = {
      workspace: 'ws_acme',
      contact: '+14155550199',
      text: 'hello parallel',
      clientRef: 'cref_parallel_1',
    };

    await Promise.all([enqueueReply(db, params), enqueueReply(db, params)]);

    const msgs = await db
      .collection('messages')
      .find({ workspace: 'ws_acme', clientRef: 'cref_parallel_1' })
      .toArray();
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].status, 'queued');

    const evts = await db
      .collection('events')
      .find({ workspace: 'ws_acme', sourceKey: 'out:cref_parallel_1' })
      .toArray();
    assert.equal(evts.length, 1);
  });

  it('(d) applyStatus delivered then sent leaves delivered and creates 1 status event', async () => {
    await enqueueReply(db, {
      workspace: 'ws_acme',
      contact: '+14155550198',
      text: 'order test',
      clientRef: 'cref_status_order',
    });

    await applyStatus(db, 'ws_acme', {
      client_ref: 'cref_status_order',
      status: 'delivered',
      message_id: 'pmsg_order_1',
    });

    await applyStatus(db, 'ws_acme', {
      client_ref: 'cref_status_order',
      status: 'sent',
      message_id: 'pmsg_order_1',
    });

    const msg = await db
      .collection('messages')
      .findOne({ workspace: 'ws_acme', clientRef: 'cref_status_order' });
    assert.ok(msg);
    assert.equal(msg.status, 'delivered');
    assert.equal(msg.rank, RANK.delivered);

    const statusEvents = await db
      .collection('events')
      .find({
        workspace: 'ws_acme',
        sourceKey: { $regex: /^st:cref_status_order:/ },
      })
      .toArray();
    assert.equal(statusEvents.length, 1);
    assert.equal(statusEvents[0].frame.status, 'delivered');
  });

  it('(e) claimConversation: 6 parallel claims give 1 true and 5 false, holder re-claim is ok', async () => {
    const agents = ['agent_1', 'agent_2', 'agent_3', 'agent_4', 'agent_5', 'agent_6'];
    const results = await Promise.all(
      agents.map((agent) => claimConversation(db, 'ws_acme', '+14155550177', agent)),
    );

    const winners = results
      .map((r, i) => ({ ok: r.ok, agent: agents[i] }))
      .filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);

    assert.equal(winners.length, 1);
    assert.equal(losers.length, 5);

    const holder = winners[0].agent;
    const eventsBefore = await db
      .collection('events')
      .countDocuments({ workspace: 'ws_acme', 'frame.contact': '+14155550177' });

    const reclaim = await claimConversation(db, 'ws_acme', '+14155550177', holder);
    assert.equal(reclaim.ok, true);

    const eventsAfter = await db
      .collection('events')
      .countDocuments({ workspace: 'ws_acme', 'frame.contact': '+14155550177' });
    assert.equal(eventsAfter, eventsBefore);
  });
});
