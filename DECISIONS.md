# Decisions

## What I built (in this order)
1. Webhook receiver: raw-body HMAC check, 5-minute timestamp window, idempotent inserts, per-workspace `events` log with `seq`.
2. Reply outbox: saved to Mongo first (202 only after the insert), then sent by a worker with 20 s leases, `Idempotency-Key = client_ref`, a shared Redis token bucket (8 burst, 4/s), capped backoff with jitter, and a workspace cooldown during outages.
3. Status ranking (queued < sent < delivered/failed) and atomic claim/release/close/reopen.
4. OIDC login (PKCE, state, nonce, JWKS verification), tenant isolation on every /api route and on the WebSocket upgrade.
5. WebSocket: Mongo `events` is the only source of frames; Redis is only a wake-up poke, backed by a 2 s timer. Replay (`?after=N`) and live delivery share one code path.
6. React UI with conversation filters, end-to-end encrypted private notes (`PROTOCOL.md`), and a layered backend (routes, controllers, services, models).

## What I cut, and why
- Search (Elasticsearch) and billing (Paybox): optional, and the checker scores failure handling, so I spent the time there.

## Decisions where the brief was silent
- Mongo is the source of truth. Redis holds only rate-limit state, wake-ups, login state and sessions. Reason: Redis is not durable, so acknowledging a webhook before the Mongo write could lose messages.
- No state in server memory, so any copy can serve any request and take over after a crash.
- Webhook answers 2xx only after durable writes. Each step is safe to repeat, so Pigeon's retry repairs a half-finished crash.
- Valid signature but missing `from` or `message_id`: 400.
- Closed conversations keep their assignee (simplest rule).
- Messages are ordered by `occurred_at` with message id as tie-break. `lastActivityAt` uses `$max` so late events cannot move it back.
- Failed sends retry forever (replies during an outage must still go out), but never faster than the backoff.
- The MVC restructure was a move-only refactor.

## Known weaknesses
- `seq` is bumped just before the event insert. A crash can skip a number, and two concurrent writers could briefly show seq 42 before 41. The fix needs Mongo transactions, and the Docker Mongo is a single node.
- Events are never pruned, so replay reads the full log.
- Message history per conversation is capped at 500 and not paginated.
- The React UI has no automated tests.

## What I verified, and what I did not
- On Linux (GitHub Codespaces), commit 52cf3f0 (flat file layout, before the MVC refactor): `npm run check:full` scored 75/75 (level 1 24/24, level 2 14/14, level 3 22/22, level 5 15/15).
- On Windows, levels 2 and 3 cannot run, because the checker's kill step leaves the old node process alive and the restarted instance hits EADDRINUSE.
- After the MVC refactor: `npm run check:full` on Linux (GitHub Codespaces), commit 578aee5 on the refactor branch: 75/75 (level 1 24/24, level 2 14/14, level 3 22/22, level 5 15/15). Encrypted private notes, UI polish, docs and ai-logs were added afterwards.
- Unit tests: 14 passing. The React UI was typechecked, built, and verified in a browser (OIDC login as Asha Rao and saving an E2E encrypted note).
