import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifySignature } from '../lib/signature.js';

const SECRET = 'whsec_test_secret';
const BODY = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'message.inbound' }), 'utf8');

function sign(rawBody: Buffer, tSeconds: number, secret = SECRET): string {
  const mac = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${tSeconds}.`, 'utf8'), rawBody]))
    .digest('hex');
  return `t=${tSeconds},v1=${mac}`;
}

describe('verifySignature', () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  it('accepts a valid signature', () => {
    const header = sign(BODY, nowSec);
    assert.equal(verifySignature(BODY, header, SECRET, nowMs), true);
  });

  it('rejects a wrong secret', () => {
    const header = sign(BODY, nowSec, 'wrong_secret');
    assert.equal(verifySignature(BODY, header, SECRET, nowMs), false);
  });

  it('rejects a tampered body', () => {
    const header = sign(BODY, nowSec);
    const tampered = Buffer.from(JSON.stringify({ id: 'evt_2', type: 'message.inbound' }), 'utf8');
    assert.equal(verifySignature(tampered, header, SECRET, nowMs), false);
  });

  it('rejects a missing header', () => {
    assert.equal(verifySignature(BODY, undefined, SECRET, nowMs), false);
  });

  it('rejects a malformed header', () => {
    assert.equal(verifySignature(BODY, 'not-a-valid-header', SECRET, nowMs), false);
    assert.equal(verifySignature(BODY, `t=${nowSec},v1=shorthex`, SECRET, nowMs), false);
    assert.equal(verifySignature(BODY, `t=abc,v1=${'a'.repeat(64)}`, SECRET, nowMs), false);
  });

  it('rejects a timestamp 6 minutes old', () => {
    const sixMinAgo = nowSec - 6 * 60;
    const header = sign(BODY, sixMinAgo);
    assert.equal(verifySignature(BODY, header, SECRET, nowMs), false);
  });

  it('accepts a timestamp 4 minutes old', () => {
    const fourMinAgo = nowSec - 4 * 60;
    const header = sign(BODY, fourMinAgo);
    assert.equal(verifySignature(BODY, header, SECRET, nowMs), true);
  });
});
