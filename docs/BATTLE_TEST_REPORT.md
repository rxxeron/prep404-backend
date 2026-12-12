# Battle test on Docker (2026-12-11)

The stack was `docker compose up` here: Postgres 17, Redis 7 with AOF, and the 7 v2 services, one instance each, on Docker Desktop on a laptop. The harness is `test/live/battle.ts`. It drives the services over HTTP and checks Postgres directly.

## Bugs found that the in-process tests missed (all fixed)
1. **Assessment crashed on boot.** `recover()` ran before ioredis connected, and the offline queue is off. It now retries until Redis answers.
2. **No events were delivered across services.** `XGROUP CREATE` ran before Redis connected, the error was swallowed, and every `XREADGROUP` then failed with NOGROUP silently.
   - Groups are now created inside the read loop and recreated after a NOGROUP error.
   - Errors are logged.
   - A failed handler's entry is re-read from the pending list.
   - Entries orphaned by a restarted consumer (new consumer name) are reclaimed with XAUTOCLAIM.
3. **A malformed UUID in the path returned 500.** Postgres `22P02` now maps to 400.

## Smoke test: 15 of 15 pass
Covered:
- events content→assessment, identity→progress and assessment→progress
- idempotent start
- concurrent double submit
- grading once
- XP once
- privacy
- deletion propagation
- role isolation between schemas

## Deadline burst (25 questions, everyone submits at once)
| Learners | Submit ack p50 / p99 | Submits/s | Result p50 / p99 | Lost | Duplicated |
|---|---|---|---|---|---|
| 2,000 | 513 / 759 ms | 711 | 5.3 / 8.1 s | 0 | 0 |
| 5,000 | 533 / 639 ms | 741 | 13.0 / 19.0 s | 0 | 0 |
| 2,000, ack waits for disk (Redis `appendfsync always` + `WAITAOF`) | 334 / 448 ms | 1,117 | 9.7 / 18.0 s | 0 | 0 |

- **An acknowledged submit is on disk.** With `appendfsync everysec`, every `WAITAOF` waited up to a second for the next fsync and the burst fell to 92 submits/s. With `always`, Redis fsyncs once per event-loop batch, and the durable writes share one `WAITAOF` (group commit on their own connection), so it is faster than before.

- **Grading is the limit.** One instance grades about 265 per second, which is about 2.4× slower than the simulation assumed.
  - For the 4.0 s p99 target at 10k learners, the deployment needs about 4–6 assessment instances, not 4.
  - The next optimisation is to grade in batches, many attempts per transaction.
- The ack latency is client queueing: 400 concurrent clients ÷ about 740 per second gives about 540 ms. The server is not slow to accept.
- Postgres connections held by services stayed at 8 (budget 89).

## Fault drills
| Drill | Result |
|---|---|
| A. `docker kill` assessment mid-grading (1,657 queued, 8 in flight) | 3,000/3,000 graded once. The 8 in flight were requeued on boot. |
| B. progress stopped for the whole burst, then started | 2,000/2,000 credited XP exactly once after catching up |
| C. Redis killed during the submit burst | 1,100 graded synchronously (200) and 900 queued (202). 2,000/2,000 graded once, 0 lost. Ack p99 rose to 2.4 s during the outage. |

## Still not covered
- Multiple instances per service.
- A Postgres failover.
- Battle WebSockets under load.
- Real Supabase tokens and real payment webhooks.
- Mobile networks.
- A security review.
