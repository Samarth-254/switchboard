import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCookies } from '../lib/cookies.js';
import { pkceChallenge } from '../services/auth.service.js';

describe('auth helpers', () => {
  it('pkceChallenge matches RFC 7636 example', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    assert.equal(pkceChallenge(verifier), expected);
  });

  it('parseCookies handles several cookies and missing header', () => {
    assert.deepEqual(parseCookies(undefined), {});
    assert.deepEqual(parseCookies(''), {});
    assert.deepEqual(parseCookies('foo=bar; sb_session=abc123; theme=dark%20mode'), {
      foo: 'bar',
      sb_session: 'abc123',
      theme: 'dark mode',
    });
  });
});
