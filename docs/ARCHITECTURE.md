# Prep404 Core v2 — Architecture

Status: **live on AWS Lightsail (`postgres:18` self-hosted, single-server Compose stack)**; see `docs/SIMULATION_REPORT.md` (`npm run sim`) and `deploy/lightsail/README.md`.

> [!IMPORTANT]
> **Strict Auth vs. Database Boundary:**
> **Supabase is Auth-only** (Google Sign-In, Email/Password signup & verification, JWT/JWKS verification, and `app_metadata.prep404_staff_role`). **Supabase MUST NEVER be used as the PostgreSQL database**, PostgREST query layer, storage, or migration target. All data lives exclusively in Prep404's self-hosted PostgreSQL 18 instance.

## 1. Goals and load targets

| Target | Number | Source |
| --- | --- | --- |
| Concurrent learners at an exam deadline | 10,000 submitting inside ~2 min | spec §12 |
| Submit API | p99 < 800 ms, 0 lost submissions, 0 double-ranked attempts | spec §4.2 |
| Live battles | 2,000 concurrent duels (4,000 sockets), 15 s rounds | spec §2.7 |
| Postgres connections | Self-hosted PostgreSQL 18 (`max_connections=60` on current single-node Lightsail Compose; ≤ 120 budget if scaled) | infra |
| One service down | every other learner flow keeps working | new |

## 2. Service map (bounded contexts)

| Service | Owns (Postgres schema) | Sync API | Emits events | Consumes events |
| --- | --- | --- | --- | --- |
| **gateway** | — | routes `/api/v2/*`, `/ws/v2/battle`, JWT pre-check, rate limit | — | — |
| **identity** | `identity` | profile, onboarding, academic targets, staff, catalog (institutions, units, locations) | `user.registered`, `user.profile_changed`, `user.deleted` | `billing.entitlement_changed` |
| **content** | `content` | question bank, curriculum taxonomy, exam blueprints, schedules, review workflow (staff) | `exam.published`, `exam.cancelled`, `question.retired` | — |
| **assessment** | `assessment` | start attempt, save answers, submit, review, exam leaderboard | `attempt.submitted`, `attempt.graded` | `exam.published`, `exam.cancelled` |
| **battle** | `battle` | matchmaking, rooms, WS duel engine, battle history | `battle.finished` | `question.retired` |
| **progress** | `progress` | streaks, XP, leagues, mastery/FSRS, mistake vault, analytics, notifications inbox | `league.weekly_closed`, `notification.created` | `attempt.graded`, `battle.finished`, `user.registered`, `user.deleted` |
| **billing** | `billing` | plans, checkout, webhooks, entitlements | `billing.entitlement_changed` | `user.deleted` |
| **ai** | `ai` | tutor/mentor chat, fleet routing, usage quotas | — | `billing.entitlement_changed` |

Rules that make these real microservices:

1. **Database-per-service.** One Postgres cluster, one schema per service, one login role per service. A role
   has `USAGE` on its own schema only. No cross-schema joins and no cross-schema foreign keys; foreign IDs are plain `uuid` columns.
2. **Writes cross service boundaries only through events.** Each service writes its state and an `outbox` row in
   the **same transaction**. A relay publishes outbox rows to Redis Streams (`evt:<topic>`). Consumers keep an
   `inbox` table keyed by `event_id`, so a redelivered event is applied once. Delivery is at-least-once; effects are exactly-once.
   The relay marks a row published only after Redis confirms the stream write is on disk (`WAITAOF`, Redis 7.2+), and
   streams are trimmed only past what every consumer group has acknowledged. Events that cross topics can still arrive
   out of order, so projections keep "newest wins" markers: exam and catalog versions, consent and entitlement
   revisions, question withdrawals, cancellations and deletion tombstones. A loss below that line (a failover to a
   replica that was behind) is repaired with `db/replay.ts`, which re-sends a window of a service's outbox.
3. **Reads across boundaries use local projections, not calls.** For example, assessment keeps `exam_projection`
   (from `exam.published`) and battle keeps `question_projection`. The exam hot path never calls content.
4. **Synchronous calls are allowed only for user-facing reads that tolerate failure** (gateway → service). No
   service-to-service sync call sits on the submit path.

## 3. Key flows

### 3.1 Exam submit (the deadline burst) — revised after simulation

The first proposal (one synchronous transaction per submit, 100 answer rows) **failed** the auto-submit burst
in simulation: when half of 10k learners are auto-submitted within ±1.5 s of the deadline, Postgres CPU is the
bottleneck (p99 13 s, 24% first-try failures) and more connections make it worse. The adopted design is
**accept-then-grade with compact storage**:

```
during exam: PUT /api/v2/attempts/:id/answers ─▶ assessment ─▶ Redis HSET attempt:<id>:answers   (no Postgres)
submit:      POST /api/v2/attempts/:id/submit (Idempotency-Key, full answer set)
             assessment: validate owner+window ─▶ Redis SET attempt:<id>:final NX + XADD q:grade ─▶ 202 {status:"grading"}
grader workers (8 per instance, bounded by pool), one short transaction per attempt:
             SELECT attempt FOR UPDATE ─▶ grade in memory (answer key from the paper cache)
             UPDATE attempts SET answers smallint[], answer_ms int[], score, status='graded', is_ranked
             INSERT outbox(attempt.graded) ─▶ COMMIT ─▶ ZADD NX lb:exam:<id>
client:      GET /api/v2/attempts/:id (or WS push) until status = graded
Redis down:  submit runs the same grading transaction synchronously (200 + score)
```

* One row per attempt: `answers smallint[]` (option index, 0 = skipped) aligned with `exam_items.position`, plus `answer_ms int[]`. Per-question statistics are built asynchronously by progress from `attempt.graded`.
* Durability: the final answers and their grading job are written to Redis together (one script), and the 202 waits for `WAITAOF` to confirm both are on disk. A Redis read error while grading is retried, never read as "no submission". The client still keeps its answer set until it sees `graded`; a resubmit with the same Idempotency-Key and the same answers returns the stored result, and different answers under that key get `409 payload_mismatch`.
* An attempt is graded with the exam version it started on (`exam_versions`): a reschedule publishes a new version without breaking attempts already running.
* `UNIQUE (exam_id, user_id) WHERE is_ranked` enforces one ranked attempt; `UNIQUE (user_id, idempotency_key)` makes retries return the stored result.

### 3.1b Exam start (one call, no question reads)

`POST /api/v2/exams/:id/attempts` returns the whole paper. The questions come from the paper cache
(`services/assessment/src/papers.ts`), not from Postgres:

```
exam.published ─▶ assessment builds the paper once per exam version ─▶ memory + Redis copy (paper:<exam>:<version>)
start:  exam settings (memory, 2 s) ─▶ draw in memory if dynamic ─▶ one transaction: attempt guard + attempt (+ drawn rows)
        ─▶ paper from memory ─▶ 201 with every question (no key, no explanation)
cold instance: Redis copy; Redis empty: one Postgres read per key, however many learners arrive together (single-flight)
```

Papers and question versions never change once published, so the cache is never invalidated; cancelling or
rescheduling drops the cached exam settings. Measured on Docker: 2,000 simultaneous starts of a 100-question exam made
3 reads of the question, paper and exam tables; server time per start 65 ms (p50), 341 ms (p99). Each start takes a
per-learner lock and checks for a keyed replay before drawing, so a retried start can never get a second paper.

### 3.2 Battle
Room and round state live in Redis (hash + per-round TTL keys); the WS node holding a room is recorded in
`battle:room:<id>:node`. Rounds are server-timed. Only the finished match is written to Postgres
(`battle.matches` + `battle.match_players` + outbox `battle.finished`): one transaction per duel, not per answer.

### 3.3 Weekly leagues
progress closes leagues on Sunday 00:00 Asia/Dhaka through a single job (advisory lock), writing
`league_results` and emitting `league.weekly_closed`.

## 4. Data model (summary — full DDL in `db/migrations/`)

```
identity:   users, profiles, academic_targets, institutions, admission_units, staff_members, staff_sessions, audit_log, outbox, inbox
content:    subjects, chapters, topics, questions, question_options, question_media, question_sources,
            exam_categories, exams, exam_sections, exam_items, exam_schedule_rules, question_reviews, outbox
assessment: exam_projection, question_versions (copy), exam_items (per exam version), attempts (compact answers),
            attempt_papers (dynamic only), attempt_integrity_signals, question_reports, outbox, inbox
battle:     question_versions (copy), formats, ratings per format, matches, match_rounds, round_answers, match_reports, outbox, inbox
progress:   learner_stats, daily_activity, xp_ledger, leagues, league_memberships, league_results, topic_mastery,
            fsrs_cards, mistake_vault, notifications, device_tokens, notification_events, panda_events, panda_things, panda_looks, outbox, inbox
billing:    plans, subscriptions, payments, webhook_events, entitlements, outbox, inbox
ai:         conversations, messages, usage_daily, fleet_nodes, response_reports, inbox
platform:   (shared tooling only) schema_migrations per schema
```

Design decisions:
* `uuid` v7-style keys generated in the app (time-ordered → index locality on insert-heavy tables).
* `attempts` stores answers as arrays (one row per attempt, ~400 B for 100 MCQ) instead of 100 rows; `attempts` is range-partitioned by month on `started_at`.
* `xp_ledger` is append-only; `learner_stats` is the materialised total, updated in the same transaction.
* Money is `bigint` paisa; webhooks dedupe on `(provider, provider_event_id)`.
* Every table with learner data has `user_id` and is covered by `user.deleted` handling.
* No answer key ever leaves assessment/battle before grading; learner reads go through `publicItem`, which has no key or explanation field.
* The full schema as built is in [SCHEMA_REDESIGN.md](SCHEMA_REDESIGN.md); this section is the original summary.

## 5. Connection budget (validated in simulation)

| Service | Instances | Pool / instance | Total |
| --- | --- | --- | --- |
| assessment | 4 | 8 | 32 |
| progress | 2 | 8 | 16 |
| identity | 2 | 6 | 12 |
| content | 1 | 6 | 6 |
| battle | 2 | 4 | 8 |
| billing | 1 | 4 | 4 |
| ai | 1 | 4 | 4 |
| outbox relays | 1 per service | 1 | 7 |
| **total** | | | **89 ≤ 120** (31 spare for migrations, admin, failover) |

## 6. Failure behaviour

| Fault | Effect | Recovery |
| --- | --- | --- |
| progress down | submits unaffected; streak/XP lag | consumers resume from stream offset; inbox dedupes |
| Redis down | autosave falls back to direct PATCH writes; leaderboard served from Postgres (5 s cached) | ZSET rebuilt from `attempts` |
| Postgres failover (~30 s) | submits still acknowledged (queued in Redis); graders retry | scores land ≈30 s late, no loss (simulated) |
| relay crash | events wait in outbox | relay restarts from `published_at IS NULL` |
| Redis loses confirmed data (replica behind) | consumers miss events | `tsx db/replay.ts --schema <service> --since <time>`; inboxes skip what was applied |
| assessment instance crash mid-transaction | transaction rolls back; client retry succeeds | — |
