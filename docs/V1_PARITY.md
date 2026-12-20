# v1 → v2 feature map

Every route that v1's 8 services register, with its v2 equivalent or "to build". The lists come from the route registrations in both codebases (2026-12-12): v1 has 115 routes, excluding `/health`, plus the battle WebSocket; v2 has 39 HTTP routes plus `/webhooks/:provider` and the battle WebSocket.

**Status key**
- ✅ **covered:** v2 does the same job. The path may differ.
- 🟡 **partial:** v2 has the core, but part of v1's behaviour is missing.
- ❌ **to build:** nothing in v2 yet.
- ➖ **not needed:** v2's design removes the need.

**Priority key**
- **P0:** learners use it daily. v2 can't serve the app without it.
- **P1:** needed before v1 is switched off.
- **P2:** can follow later.

## Summary
| Area | v1 routes | ✅ | 🟡 | ❌ | ➖ |
|---|---|---|---|---|---|
| auth | 10 | 7 | 0 | 0 | 3 |
| exam | 24 | 22 | 0 | 0 | 2 |
| battle (HTTP + WS) | 9 | 8 | 0 | 0 | 1 |
| ai | 9 | 9 | 0 | 0 | 0 |
| analytics-notify | 8 | 8 | 0 | 0 | 0 |
| cms (admin) | 31 | 31 | 0 | 0 | 0 |
| billing | 8 | 8 | 0 | 0 | 0 |
| community | 5 | 5 | 0 | 0 | 0 |
| **Total** | **104** | **98** | **0** | **0** | **6** |

v2 covers 98 routes fully and 0 partly. Of the 0 routes that are partial or to build, 0 are P0 (needed before the app can use v2) and 0 are P1 (needed before v1 is switched off).

The 100 rows are the distinct v1 routes in this map. The registration count of 115 includes routes that two services register (such as `mentor/requests`) and a few aliases.

## Auth → identity
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| GET `/api/v1/app/bootstrap` | GET `/api/v2/app/bootstrap` | ✅ | | Public config, server time and, when signed in, onboarding state. Config lives in `identity.app_config`. |
| POST `/api/v1/auth/guest` | POST `/api/v2/auth/guest` | ✅ | P0 | A Supabase anonymous user, created server-side so it can be limited per network (default 5 an hour; only a hash of the IP is kept). Guests are never ranked and can't buy a plan. Linking an email keeps the same id, and the next profile save clears the guest flag. |
| GET `/api/v1/private-uni/catalog` | GET `/api/v2/catalog/institutions`, PUT `/api/v2/management/catalog/institutions/:code/programs/:slug`, PUT `…/:code/cycles` | ✅ | P1 | Institutions now include website, admission page, units with their exam format, active programs and admission cycles. Each cycle needs an official .edu or .ac.bd source, and every staff change is audited. v1's admission patterns are the units' `exam_format` and the blueprints. |
| POST `/api/v1/staff/auth/login` | Supabase Auth | ➖ | | Staff sign in through Supabase in the admin app, like learners. The role comes from `app_metadata.prep404_staff_role`, set by identity's staff route. No v2 server route is needed. |
| POST `/api/v1/staff/auth/google` | Supabase Auth (Google provider) | ➖ | | Same. |
| POST `/api/v1/staff/auth/logout` | Supabase `signOut` | ➖ | | Same. Removing a role bumps `token_version` and clears the claim. |
| GET `/api/v1/support/requests` | GET/POST `/api/v2/support/requests`, POST `…/:id/reply` | ✅ | P1 | Idempotent create, at most 5 open per learner. Staff notes are shown to the learner, and a learner reply reopens a resolved case. |
| DELETE `/api/v1/user/account` | DELETE `/api/v2/me` | ✅ | | Propagates by event (`user.deleted`). Tested live. |
| POST `/api/v1/user/onboarding` | PUT `/api/v2/me/profile` + PUT `/api/v2/me/targets` | ✅ | | |
| GET `/api/v1/user/profile` | GET `/api/v2/me` | ✅ | | |

## Exam → content + assessment + progress
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| GET `/api/v1/curriculum/subjects` | GET `/api/v2/curriculum/subjects` | ✅ | | Public, cached for 5 minutes. |
| GET `/api/v1/curriculum/subjects/:id/chapters` | GET `/api/v2/curriculum/subjects/:id/chapters` | ✅ | | Chapters with topics and the approved-question count per topic. |
| GET `/api/v1/daily-test/today` | GET `/api/v2/exams/feed?view=today` | ✅ | | Exams opening on today's Dhaka calendar day, plus anything live. |
| GET `/api/v1/daily-test/past` | GET `/api/v2/exams/feed?view=past` | ✅ | | Closed exams from the last `days` days (default 14), with the learner's own result when signed in. |
| GET `/api/v1/exams/daily/latest` | GET `/api/v2/exams/feed?view=today` | ✅ | | |
| GET `/api/v1/exam/:id/dynamic-session` | POST `/api/v2/exams/:id/attempts` (exam with `blueprintCode`) | ✅ | P0 | Each learner gets a paper drawn from the approved bank per blueprint section. It is frozen at start (`attempt_papers`), resumes identically and is graded against its own key. It never uses a live fixed exam's questions. Publishing checks that every section has enough approved questions. |
| POST `/api/v1/exam/:id/submit` | POST `/api/v2/attempts/:id/submit` | ✅ | | Accept-then-grade. Burst and fault drills pass. |
| POST `/api/v1/exam/:id/submit-session` | POST `/api/v2/attempts/:id/submit` | ✅ | | |
| GET `/api/v1/exam/submission/:id/review` | GET `/api/v2/attempts/:id` | ✅ | | Answer keys are revealed only after `closes_at`. |
| GET `/api/v1/practice-map/nodes` | GET `/api/v2/me/practice-map` | ✅ | | Mastery, level and open mistakes per topic. The app joins topic names from `/api/v2/curriculum`. |
| POST `/api/v1/practice/attempts` | POST `/api/v2/practice/sessions` + `/:id/submit` | ✅ | | Topic, mixed or vault sessions, graded at once with keys and explanations. Questions in an open exam are withheld. Earns 2 XP per correct answer, up to 20. |
| GET `/api/v1/user/vault/summary` | GET `/api/v2/me/vault/summary` | ✅ | | Open (wrong or skipped) and resolved counts per topic. |
| POST `/api/v1/user/vault/mistakes` | automatic on grading | ➖ | | Not porting. v1 needed manual adds because the phone graded. v2 grades on the server and fills the vault from `attempt.graded` and `practice.graded`, so a client-written vault would only let wrong data in. |
| GET `/api/v1/user/vault/topic-practice/:topicId` | GET `/api/v2/me/vault?topicId=` → POST `/api/v2/practice/sessions` (mode `vault`) | ✅ | | Answering a vault question right resolves it. |
| GET `/api/v1/questions` | GET `/api/v2/questions` | ✅ | P1 | Filter by topic, difficulty and text, with cursor paging. No key, and nothing from an exam that hasn't closed. |
| GET `/api/v1/public/exam/:slug` | GET `/api/v2/public/exams/:slug` | ✅ | P1 | Landing data only (no paper). Staff set `isPublic` on the exam. |
| POST `/api/v1/public/exam/:slug/start` | POST `/api/v2/exams/:id/attempts` with a guest token | ✅ | P1 | No separate anonymous path. The guest attempt uses the same grading, deadline and integrity rules, unranked. |
| POST `/api/v1/public/exam/:slug/submit` | POST `/api/v2/attempts/:id/submit` | ✅ | P1 | Same. |
| GET `/m/:slug` | landing site | ➖ | P2 | An HTML page. It belongs to the landing site, which reads `/api/v2/public/exams/:slug`. |
| GET `/api/v1/user/question-reports` | GET `/api/v2/me/question-reports` | ✅ | P2 | |
| GET `/api/v1/omr-packs/:code` | GET `/api/v2/omr-packs/:code` | ✅ | P2 | Owner only; another learner's code returns 404. Accepts the QR payload or a URL. Returns the printable questions without the key. |
| POST `/api/v1/omr-packs/:code/attempts` | POST `/api/v2/omr-packs/:code/attempts` | ✅ | P2 | Graded on the server; v1 sent the answer key to the phone. Returns score, accuracy and a per-question review. |
| POST `/api/v1/omr-packs/generate` | POST `/api/v2/omr-packs/generate` | ✅ | P2 | Only fixed exams whose window has closed, so a pack can't leak a live paper. Options can be shuffled per pack, and each learner can print 20 a day. |
| GET `/api/v1/omr-packs/my-history` | GET `/api/v2/omr-packs/my-history` | ✅ | P2 | With each pack's latest score. |

## Battle
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| WS (ranked queue, rooms) | WS `/ws/v2/battle` | ✅ | P0 | `QUEUE` and `CREATE_ROOM` take an optional `format` (a blueprint code such as `du-ka`), and players are only matched within one format. Rounds follow the blueprint's subject mix. Questions now come from the approved bank, never from an exam that hasn't closed. v1 and earlier v2 both revealed live exam keys in battle. |
| GET `/api/v1/battle/history` | GET `/api/v2/battle/history` | ✅ | | |
| POST `/api/v1/battle/reports` | POST `/api/v2/battle/reports` | ✅ | | |
| GET `/api/v1/battle/university-programs` | GET `/api/v2/battle/formats` | ✅ | P0 | Formats grouped by institution, edited by staff as blueprints in content (`PUT /api/v2/management/blueprints/:code`). |
| GET `/api/v1/exam/:id/leaderboard` | GET `/api/v2/exams/:id/leaderboard` | ✅ | | Served from Redis, falling back to the DB. |
| GET `/api/v1/leaderboard/overall` | GET `/api/v2/leaderboard/overall` | ✅ | P1 | Same v1 "prep rating" formula over ranked exams. Recomputed at most once a minute. Exam boards now show names too; a deleted learner shows as "Deleted learner". |
| GET `/api/v1/management/battle-reports` | GET `/api/v2/management/battle-reports` | ✅ | P1 | Filter by status, with a count of reports against each player. |
| POST `/api/v1/management/battle-reports/:id/review` | POST `/api/v2/management/battle-reports/:id/review` | ✅ | P1 | Same rules as v1: the note is required and can't contain phone numbers or emails. Closed reports can't be reopened. |
| POST `/internal/v1/leaderboard/exam/:id/refresh` | not needed | ➖ | | v2 updates the leaderboard as each attempt is graded. |

## AI
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| POST `/api/v1/ai/doubt-solver` | POST `/api/v2/questions/:id/hint` | ✅ | | v1's "doubt solver" streams hints written by staff, not AI output. v2 serves up to 5 levels, one at a time, never for a question in an open exam (v1 did, which helped cheating). It returns JSON; the app animates the text itself. |
| GET `/api/v1/ai/chat/sessions` | GET `/api/v2/ai/conversations` | ✅ | | Newest activity first, with a last-message preview and paging. Also wakes the sleeping model server (at most once a minute). |
| GET `/api/v1/ai/chat/sessions/:id/messages` | GET `/api/v2/ai/conversations/:id` | ✅ | | |
| DELETE `/api/v1/ai/chat/sessions/:id` | DELETE `/api/v2/ai/conversations/:id` | ✅ | | Soft delete: hidden from the learner, but reported replies are kept for moderation. |
| POST `/api/v1/ai/chat/messages/:id/feedback` | POST `/api/v2/ai/messages/:id/feedback` | ✅ | | Thumbs up or down; `null` clears it. Reporting someone else's reply now returns 404 (it used to return a silent success). |
| POST `/api/v1/ai/response-reports` | POST `/api/v2/ai/messages/:id/report` | ✅ | | |
| GET `/api/v1/ai/fleet/status` | GET `/api/v2/ai/fleet/status` | ✅ | | |
| POST `/api/v1/mentor/requests` | POST/GET `/api/v2/mentor/requests[/:id]`, `…/:id/messages`, `…/:id/rate` | ✅ | P2 | Owned by community. Contact details are refused in learner text and redacted from mentor text. At most 3 open per learner. Rating is allowed only after a mentor reply. |
| GET `/api/v1/management/mentor/requests` | GET `/api/v2/management/mentor/requests`, `…/:id/messages`, `…/:id/claim`, `…/:id/reply`, `…/:id/close` | ✅ | P2 | A claimed request belongs to its mentor. Mentors never see the learner id, and learners see "mentor", not a name. |

## Analytics & notifications → progress
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| POST `/api/v1/user/device-token` | POST `/api/v2/me/device-tokens` | ✅ | | |
| GET `/api/v1/user/notifications` | GET `/api/v2/me/notifications` | ✅ | | |
| PATCH `/api/v1/user/notifications/:id/read` | POST `/api/v2/me/notifications/:id/read` | ✅ | | |
| GET `/api/v1/user/analytics-consent` | GET/PUT `/api/v2/me/analytics-consent` | ✅ | P1 | Opt-in (v1 defaulted to on) with a versioned policy, plus `needsReconsent` when the policy changes. Withdrawing deletes stored events. Also fixed: a profile save used to reset consent to off. |
| POST `/api/v1/user/analytics-events/app-open` | POST `/api/v2/me/events/app-open` | ✅ | P1 | Kept only with consent, at most 30 a minute. |
| GET `/api/v1/user/analytics-submissions` | GET `/api/v2/me/analytics/submissions` | ✅ | P1 | Rank among ranked candidates, percent, percentile, totals, and a last-5 vs previous-5 trend. |
| POST `/api/v1/telemetry/logs` | POST `/api/v2/telemetry/logs` | ✅ | P1 | Goes to the service log (the log sink), never to Postgres. JWTs, emails and phone numbers are scrubbed. At most 50 entries per call and 200 a minute per address. Signed-out crashes are accepted. |
| POST `/api/v1/telemetry/notifications/event` | POST `/api/v2/me/notifications/:id/events` | ✅ | P2 | Own notifications only, one row per event. Opening marks it read. |

## CMS (admin) → content + identity + others
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| POST `/api/v1/management/exams/drafts` | POST `/api/v2/management/exams` | ✅ | | |
| POST `/api/v1/management/exams/:slug/publish` | POST `/api/v2/management/exams/:id/publish` | ✅ | | v2 addresses exams by id, not slug. |
| POST `/api/v1/management/exams/:slug/cancel` | POST `/api/v2/management/exams/:id/cancel` | ✅ | | |
| POST `/api/v1/management/questions/:id/review` | POST `/api/v2/management/questions/:id/review` | ✅ | | |
| POST `/api/v1/management/exams/:slug/reschedule` | POST `/api/v2/management/exams/:id/reschedule` | ✅ | P1 | Republishes as a new version, so assessment moves the window. Once open, only the close time can change. Kept in history and audited. |
| GET `/api/v1/management/exams/:slug/export.csv` | GET `/api/v2/management/exams/:id/export.csv` | ✅ | P1 | Ranked rows first, with names and integrity-signal counts. Cells that start with `=` and similar are neutralised so Excel won't run them. Audited. |
| POST `/api/v1/management/exams/:slug/incidents` | POST `/api/v2/management/exams/:id/incidents` | ✅ | P1 | Now a real table (v1 kept incidents inside the audit log). |
| GET `/api/v1/management/exam-incidents` | GET `/api/v2/management/exam-incidents` | ✅ | P1 | |
| POST `/api/v1/management/exam-incidents/:id/status` | POST `/api/v2/management/exam-incidents/:id/status` | ✅ | P1 | open → acknowledged → resolved. Notes can't contain contact details. |
| GET `/api/v1/management/questions/review-queue` | GET `/api/v2/management/questions/review-queue` | ✅ | | Oldest first, cursor pagination, filter by status and topic. Shows the key to staff only. |
| PUT `/api/v1/management/questions/:id` | PUT `/api/v2/management/questions/:id` | ✅ | | Saves the old version, bumps the version and sends the question back to review. Locked while it's in a scheduled or live exam. |
| GET `/api/v1/management/questions/:id/history` | GET `/api/v2/management/questions/:id` | ✅ | | Detail includes revisions and the last 20 reviews. |
| GET `/api/v1/management/question-reports` | GET `/api/v2/management/question-reports` | ✅ | P1 | Grouped per question and ordered by how many learners flagged it. |
| POST `/api/v1/management/question-reports/:id/resolve` | POST `/api/v2/management/question-reports/:questionId/resolve` | ✅ | P1 | Resolves every open report on the question at once. Learners see the outcome in `/me/question-reports`. |
| GET `/api/v1/management/question-targets` | GET `/api/v2/catalog/institutions` | ✅ | P2 | In v1 it was only the university list for the editor's dropdown. |
| GET `/api/v1/management/blueprints` | GET/PUT `/api/v2/management/blueprints[/:code]` | ✅ | P1 | Shows the approved-question count for each section's subject. |
| GET `/api/v1/management/coverage` | GET `/api/v2/management/coverage` | ✅ | P2 | Approved questions per topic and difficulty, empty topics, and how many full papers each blueprint can make. |
| GET `/api/v1/management/analytics/learning` | GET `/api/v2/management/analytics/learning` | ✅ | P2 | Aggregates only. It also lists "suspect keys": questions where a wrong option beats the key, with at least 20 answers. |
| GET `/api/v1/management/app-config` | GET `/api/v2/management/app-config` | ✅ | | Admin only. Includes private keys. |
| PUT `/api/v1/management/app-config/:key` | PUT `/api/v2/management/app-config/:key` | ✅ | | Admin only. Every change is written to `identity.audit_log`. |
| GET `/api/v1/management/audit-log` | GET `/api/v2/management/audit-log` | ✅ | P1 | One log for every service. Each service emits `staff.audited` in the same transaction as the change, and identity stores it. |
| GET `/api/v1/management/staff` | GET `/api/v2/management/staff` | ✅ | P1 | |
| POST `/api/v1/management/staff/:id/update` | PUT `/api/v2/management/staff/:userId` | ✅ | | Sets the staff role and writes to the audit log. |
| POST `/api/v1/management/staff/:id/reset-password` | POST `/api/v2/management/staff/:userId/reset-password` | ✅ | P1 | Supabase sends the reset email; v2 never sets or sees a password. Super admin only, and audited. |
| GET `/api/v1/management/health` | GET `/api/v2/management/health` | ✅ | P2 | Checks every service's `/ready` in parallel with a 2 s timeout (`HEALTH_TARGETS`). |
| GET `/api/v1/management/support/cases` | GET `/api/v2/management/support/cases[/:id]` | ✅ | P1 | |
| POST `/api/v1/management/support/cases/:id/status` | POST `/api/v2/management/support/cases/:id/status` | ✅ | P1 | A note is required and has no contact details. Closed cases stay closed. |
| POST `/api/v1/management/support/requests/:id/status` | same as above | ✅ | P1 | v1 had separate "cases" and "requests"; in v2 the request is the case. |
| GET `/api/v1/management/support/learners/lookup` | GET `/api/v2/management/support/learners/lookup` | ✅ | P1 | By id or phone only, never by name. Shows only the last 4 phone digits. Every lookup is audited, including misses. |
| GET `/api/v1/management/ai-response-reports` | GET `/api/v2/management/ai-response-reports` | ✅ | P1 | Shows the prompt and the reply, not the reporter. |
| POST `/api/v1/management/ai-response-reports/:id/review` | POST `/api/v2/management/ai-response-reports/:id/review` | ✅ | P1 | |


## Billing
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| GET `/api/v1/billing/plans` | GET `/api/v2/billing/plans` | ✅ | | |
| GET `/api/v1/billing/my-subscription` | GET `/api/v2/billing/me` | ✅ | | |
| POST `/api/v1/billing/gateway/ipn` | POST `/api/v2/billing/gateway/sslcommerz/ipn` | ✅ | P0 | Ported from v1. Success is only granted after SSLCommerz's validation API confirms the status, `tran_id`, BDT and the exact amount. An IPN without `val_id` changes nothing; v1 marked the payment failed, which let anyone cancel someone else's checkout. Risk-flagged payments go to finance. |
| POST `/api/v1/billing/gateway/init` | POST `/api/v2/billing/checkout` `{provider:"sslcommerz"}` | ✅ | P0 | Returns `gatewayUrl`. Hosted checkouts left pending for 30 minutes are closed. This row was missing from the first map. |
| POST `/api/v1/billing/gateway/return/:outcome` | POST `/api/v2/billing/gateway/sslcommerz/return/:outcome` | ✅ | P0 | Verifies again (the IPN can be late), then sends a 303 redirect to `PAY_RESULT_URL`. |
| POST `/api/v1/billing/sms/ingest` | POST `/api/v2/billing/sms/ingest` | ✅ | P0 | bKash and Nagad send-money matched automatically to the learner's TrxID, whether the SMS arrives before or after it's submitted. Uses a per-device token stored hashed. Each manual checkout asks for its own amount (the price minus 1 to `billing.manual_amount_offset_max_taka` taka, different from other open checkouts on that wallet) and expires after `billing.manual_checkout_expiry_min` (default 30). It settles on its own only when the SMS shows that exact amount, the payer's number and a time inside the window. A broken balance chain, any other amount, another sender or an SMS outside the window goes to finance, where approve, reject and link-SMS each take two different finance people. A reused TrxID is refused at submission (409 `txn_already_used`). A learner's unpaid manual checkout that ran out is closed when they start a new one. Missing from the first map. |
| GET/POST `/api/v1/management/billing/sms-devices` | GET/POST `/api/v2/management/billing/sms-devices`, `…/:id/disable`, GET `…/sms-inbox` | ✅ | P1 | The token is shown once. The finance review queue shows the matching SMS next to each payment. |
| POST `/api/v1/billing/cancel` | POST `/api/v2/billing/cancel` | ✅ | P1 | Same as v1: paid access ends now, with no refund, and the learner goes back to free. It now needs `{confirm:true}`, and the entitlement change is published so AI and the app update. |

## Community
| v1 route | v2 | Status | Pri | Notes |
|---|---|---|---|---|
| GET `/api/v1/community/circles` | GET `/api/v2/community/circles[/:id]`, POST `…/:id/join`, `…/:id/leave` | ✅ | P2 | New `community` service (port 4148, own schema and role). At most 3 circles. The members-only weekly board starts Saturday 00:00 Dhaka. Peers are within ±150 rating and active in the last 14 days. Names are shown as "Nusrat J." with no raw rating. |
| POST `/api/v1/community/challenges` | POST/GET `/api/v2/community/challenges`, POST `…/:id/respond` | ✅ | P2 | The app opens a private battle room (WS `CREATE_ROOM`) and sends its PIN. The invitee only sees the PIN while the 85 s window is open. One pending challenge per pair, 20 an hour. |
| GET `/api/v1/management/community/circles` | GET/POST `/api/v2/management/community/circles` | ✅ | P2 | Upsert by slug, audited. |
| POST `/api/v1/mentor/requests` | POST/GET `/api/v2/mentor/requests[/:id]`, `…/:id/messages`, `…/:id/rate` | ✅ | P2 | Owned by community. Contact details are refused in learner text and redacted from mentor text. At most 3 open per learner. Rating is allowed only after a mentor reply. |
| GET `/api/v1/management/mentor/requests` | GET `/api/v2/management/mentor/requests`, `…/:id/messages`, `…/:id/claim`, `…/:id/reply`, `…/:id/close` | ✅ | P2 | A claimed request belongs to its mentor. Mentors never see the learner id, and learners see "mentor", not a name. |

## Port order
Each step ends with v2 serving that slice behind the gateway while the rest stays on v1.

1. ✅ **Done 2026-12-12. Wiring first:** add gateway routes `/api/v2/*` and `/ws/v2/*`, and decide on staff login through Supabase. Without these, nothing ships.
2. ✅ **Done 2026-12-12 (except dynamic papers and staff login). Exam day, the first slice to move:**
   - curriculum read
   - today and past feeds
   - question review queue and edit
   - app bootstrap and app config
   
   This covers the daily live exam end to end, and it's the part v2 already wins on.
3. ✅ **Done 2026-12-12. Practice:**
   - practice attempts
   - practice map
   - vault summary and topic practice
4. ✅ **Done 2026-12-12. AI:**
   - doubt solver
   - conversation list and delete
   - feedback
5. ✅ **Done 2026-12-12. Battle parity:**
   - university and program queues
   - subject-tagged questions
   - programs list
   - overall leaderboard
   - moderation
6. ✅ **Done 2026-12-12. Guest and public:**
   - guest sign-in, then upgrade to a full account
   - public exams and share links
7. ✅ **Done 2026-12-12. Billing:**
   - bKash, Nagad and SSLCommerz adapters
   - cancel
8. ✅ **Done 2026-12-12. Admin and ops:**
   - incidents, reschedule and CSV export
   - reports triage
   - support desk
   - audit log viewer
   - staff list
   - analytics consent and telemetry
9. **Later:**
   - community service
   - OMR packs
   - coverage and learning analytics
   - health dashboard
10. **Data migration:** copy v1 users, questions, exams and history from Supabase into the v2 schemas. Then do a shadow run that compares v1 and v2 scores on the same submissions, and switch off v1.

## Not in either list but needed
- v1's base schema exists only in the live Supabase database, so its schema must be dumped before migration. The pooler URL in the service `.env` files currently returns "tenant not found".
- Rate limiting: v1 allows 600 requests a minute per IP. v2 has none yet, and it should limit per user, not per IP, because of carrier NAT.
