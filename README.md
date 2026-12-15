# Prep404 Core v2

A clean-slate backend for Prep404 (`https://api.prep404.app`). It has 8 domain services and one Postgres schema per service on Prep404's **self-hosted PostgreSQL 18 cluster (AWS Lightsail)**. Services talk only through events (transactional outbox → Redis Streams → idempotent inbox).

> **Strict Rule (Supabase Auth-Only):** Supabase is used **exclusively for Authentication / JWT / JWKS** (Google Sign-In, Email/Password signup & verification, and `app_metadata` staff roles). **Never** use Supabase for PostgreSQL, PostgREST, storage, or migrations.

- Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Load and failure simulation: [docs/SIMULATION_REPORT.md](docs/SIMULATION_REPORT.md) (`npm run sim`)
- Battle test on Docker (real Postgres + Redis, burst, fault drills): [docs/BATTLE_TEST_REPORT.md](docs/BATTLE_TEST_REPORT.md) (`docker compose up -d --build`, then `npx tsx test/live/battle.ts smoke|burst 2000`)
- Schema validation on real Postgres: [docs/SCHEMA_VALIDATION.md](docs/SCHEMA_VALIDATION.md) (`npm run db:validate`)
- v1 → v2 feature map, route by route: [docs/V1_PARITY.md](docs/V1_PARITY.md). All 104 v1 routes are covered or deliberately dropped.
- Live smoke through the gateway (dynamic papers, OMR packs, community, mentors, catalog): `npm run live` with the Docker stack up
- Exam-day rush (N learners start one exam at once, counts database reads): `RUSH=2000 npm run rush` with the Docker stack up

| Service | Port | Pool | Main | Owns |
|---|---|---|---|---|
| gateway | 4140 | n/a | `deploy/gateway.nginx.conf` | single entry for `/api/v2`, `/ws/v2` and `/webhooks`; v1's gateway on 4040 forwards these paths here |
| identity | 4141 | 6 | `services/identity/src/main.ts` | accounts (email and phone encrypted), profile, targets, guests, consent ledger, staff (role synced to Supabase), audit log, support desk, deletion |
| content | 4142 | 6 | `services/content/src/main.ts` | question bank and versions, review, catalog (institutions, units, programs, admission cycles), blueprints, exam authoring (fixed or dynamic), publish, reschedule, incidents |
| assessment | 4143 | 8 | `services/assessment/src/main.ts` | attempts, paper cache (one-call start), accept-then-grade, dynamic papers, sweeper, leaderboards, practice, OMR packs, question reports |
| battle | 4144 | 4 | `services/battle/src/main.ts` | WS `/ws/v2/battle` (token as subprotocol `prep404.bearer`, never in the URL), rooms, blueprint formats, Elo, history, report moderation |
| progress | 4145 | 8 | `services/progress/src/main.ts` | XP, streaks, leagues, mastery, vault, inbox, analytics consent and events |
| ai | 4146 | 4 | `services/ai/src/main.ts` | tutor/mentor chat, fleet failover, quotas |
| billing | 4147 | 4 | `services/billing/src/main.ts` | plans, checkout, SSLCommerz, bKash/Nagad by SMS match, signed webhooks, subscriptions |
| community | 4148 | 4 | `services/community/src/main.ts` | study circles, weekly boards, 1v1 challenges, human mentors |

## Configuration

Every service:
- Business settings (default daily goal, time estimates, reminder text, coupon limits, checkout timeout) are not in code. Admins change them with `PUT /api/v2/management/app-config/:key` (identity, audited, range-checked against `packages/platform/src/settings.ts`); services get the change as a `config.changed` event. Starting values are seeded once in `db/migrations/0002_identity.sql`.
- Deploying to one server: see [deploy/lightsail/README.md](deploy/lightsail/README.md).
- `DATABASE_URL`: a login for its own `svc_<name>` role. `REDIS_URL`: Redis 7.2 or newer (for `WAITAOF`) with `appendonly yes` and `appendfsync always`. Submits and events are acknowledged only once Redis has them on disk; with `everysec` every acknowledgement waits up to a second.
- `SUPABASE_JWKS_URL` or `SUPABASE_JWT_SECRET`, to check login tokens.
- In production (`NODE_ENV=production`, or `TLS_REQUIRED=true`) a service refuses to start unless Postgres uses `sslmode=verify-full` (or `DATABASE_CA_FILE` pins the CA) and Redis uses `rediss://` (`REDIS_CA_FILE` pins a private CA).

Per service:
| Variable | Service | Purpose |
|---|---|---|
| `PII_KEYS`, `PII_LOOKUP_KEY` | identity | AES-256-GCM keys for email and phone (`id:base64,…`, first one encrypts) and the HMAC key for lookups. Required in production. |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | identity | guest sign-up and staff password reset |
| `SUPABASE_SERVICE_ROLE_KEY` | identity | writes staff roles into Supabase `app_metadata`; without it roles don't reach tokens |
| `BILLING_WEBHOOK_SECRET_<PROVIDER>` | billing | signed webhooks |
| `AI_MODEL` | ai | model name |
| `ARCHIVE_KEYS` | `db/archive.ts` | AES-256-GCM keys for archive files; the archive refuses to run without them |

Keys live in the secret store, never in this repository.

```
npm install
npm test               # 111 tests on PGlite
npm run typecheck
npm run db:validate
npm run sim
npm run live           # needs docker compose up -d --build
npm run rush           # exam-start burst against the Docker stack
```

## Not built yet
- Merchant APIs for bKash and Nagad. Those wallets are paid manually today and matched by the SMS forwarder; SSLCommerz is built.
- Battle state lives in memory, so each live match belongs to one instance. Running more than one instance needs a shared Redis matchmaking queue and sticky routing by match.
- Archive upload to write-once storage (S3 Object Lock or R2 bucket lock). `db/archive.ts` writes encrypted files locally; copying them is left to the storage tooling.
- A removed staff role leaves already-issued tokens valid until they expire (Supabase default 1 hour).
