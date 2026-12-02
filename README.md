# Switchboard

Switchboard is a multi-tenant messaging inbox backed by MongoDB and Redis. It receives signed inbound and status webhooks from Pigeon, delivers outbound replies through a leased rate-limited outbox, authenticates users via OIDC with PKCE, streams live workspace events over WebSocket, and supports client-side end-to-end encrypted private notes ([PROTOCOL.md](PROTOCOL.md)).

## Running from a Clean Clone

1. Start infrastructure and mock services (MongoDB, Redis, Pigeon, Mock IdP, Paybox):
   ```sh
   npm run up
   ```
2. Install server and web dependencies:
   ```sh
   npm run scaffold:install
   ```
3. Start the API server (port `4000`):
   ```sh
   npm run start:server
   ```
   (Use `npm run scaffold:server` for `tsx watch` development mode.)
4. Start the web app and open `http://localhost:5173`:
   ```sh
   npm run scaffold:web
   ```
   The Vite dev server proxies `/api`, `/auth`, `/healthz`, and `/ws` to `http://localhost:4000`.

## Sign in

Login goes through the mock IdP (`GET /auth/login`). There are no passwords: the IdP's `/authorize` page lists the test users and you click one:

| User | `sub` | Workspaces |
| --- | --- | --- |
| Asha Rao, `asha@acme.test` | `u_asha` | `ws_acme` (admin) |
| Ben Ortiz, `ben@acme.test` | `u_ben` | `ws_acme` (agent) |
| Chloe Martin, `chloe@globex.test` | `u_chloe` | `ws_globex` (admin) |
| Dev Patel, `dev@globex.test` | `u_dev` | `ws_globex` (agent) |
| Eli Novak, `eli@contractor.test` | `u_eli` | `ws_acme` (agent), `ws_globex` (agent) |

## How it handles failure

- **Crash recovery:** Outbox claims use 20 s leases (`leaseUntil`), and queued replies stay in MongoDB so they are found again after a restart or lease expiry.
- **Duplicates:** Unique Mongo indexes on `{workspace, pigeonMessageId}`, `{workspace, clientRef}`, and `{workspace, sourceKey}` plus `Idempotency-Key` on Pigeon sends prevent duplicate records and double-sends.
- **Provider outages:** 5xx/network errors trigger exponential backoff with jitter and a per-workspace Redis cooldown (`sb:cd:<ws>`), retrying forever without hammering Pigeon.
- **Several copies:** A shared Redis token bucket (`sb:rl:<ws>`, capacity 8, 4/s) coordinates rate limits across instances, and no session or rate-limit state lives in server memory.
- **Reconnects:** WebSocket clients replay missed events from Mongo `events` in `seq` order using `?after=N`, backed by Redis `sb:ws:*` wake-ups and a 2 s polling timer.

## Tests & Build

- Server unit/integration tests (requires local MongoDB and Redis):
  ```sh
  npm --prefix scaffold/server test
  ```
- Typecheck and web build:
  ```sh
  npm --prefix scaffold/server run typecheck
  npm --prefix scaffold/web run typecheck
  npm --prefix scaffold/web run build
  ```

## Checker & Verification

- Quick check: `npm run check`
- Full check: `npm run check:full`
- On Windows, `sh` must be on `PATH` (for example `C:\Program Files\Git\bin`).
- Full check scored 75/75 on Linux (Codespaces) on commit 52cf3f0. After the MVC refactor, the full check scored 75/75 on Linux (Codespaces) on commit 578aee5.

## Architecture

The backend in `scaffold/server/src` is organized in MVC-style layers (`routes -> controllers -> services -> models`):

```text
scaffold/server/src/
  index.ts        Bootstrap: connect Mongo/Redis, ensure indexes, attach WS, start worker, flip ready
  app.ts          Express app wiring: raw-body webhook route first, then JSON parser, routes, error handler
  config.ts       Environment configuration
  db.ts           MongoDB connection helper
  redis.ts        ioredis connection helper
  routes/         URL and middleware wiring only (webhook, auth, api, grader, health)
  controllers/    HTTP request parsing, validation, service calls, and status/JSON responses
  services/       Business logic, Mongo/Redis access, Pigeon client, outbox worker, notes, and WS drain
  models/         MongoDB collection getters and index definitions
  middleware/     Session, workspace membership, grader token, and JSON error handling
  lib/            Pure helpers (HMAC signature check, cookie parsing, status ranks and backoff)
  tests/          Unit and integration tests
```
