# v2 schema redesign (proposal)

Status: **done.** The baseline below shipped in the merged v2 backend; `0010_teaching.sql` adds teachers and mentors (see the end of this page).

The v1 Supabase database and v2's schema will both be rebuilt from scratch. v2's design is kept: one schema and login role per service, plus outbox, Redis Streams and inbox. This page lists what changes inside it.

## Why redesign v2 at all

The v2 schema grew over 17 migrations while v1 features were being ported. An audit of the live Docker database (8 schemas, 122 tables) found these problems:

| Finding | Where |
|---|---|
| 29 columns bolted on with `ALTER TABLE`, plus 2 check constraints dropped and re-added | consent, guests, hints, report review fields, wallet, subject, dynamic sections |
| 13 foreign keys with no index, so deletes and joins scan the whole table | `exam_items.question_id`, `question_reviews`, `question_media`, `payments.plan_code`, `subscriptions.plan_code`, `support_notes`, `academic_targets.unit_id`, `profiles.college_id`, `exams.blueprint_code`, `exam_incidents`, `exam_schedule_rules`, `challenges.circle_id`, `omr_attempts.pack_id` |
| 1 table with no primary key | `identity.guest_signups` |
| 1 constraint left `NOT VALID` | `billing.payments_manual_wallet` |
| Analytics consent kept in two shapes | `identity.profiles` (a boolean plus a version) and `progress.analytics_consent` |
| Each question stored 5 times, with stem, options and key copied | `content.questions`, `assessment.question_bank`, `assessment.exam_item_projection`, `battle.question_projection`, plus OMR packs |
| Two paper paths in grading | fixed exams read `exam_item_projection`, dynamic exams read `attempt_papers`, so grading and review branch |
| Exam reference data split across services | institutions and units in identity, blueprints in content, joined only by a text `institution_code` |
| Big tables not partitioned | `mistake_vault` (196k rows after the burst test), `xp_ledger`, `inbox`, `learner_events`, outbox and inbox |

## Proposed changes

1. **One clean baseline per service.** Instead of 17 history migrations there is `0001_platform.sql`, then one file per service with every table in its final shape. Later changes are numbered migrations again.
2. **Immutable question versions.** `content.question_versions(question_id, version, stem, options, correct_option, explanation, hints, subject_code, topic_id)` is written once on approval and never updated. Every other service keeps one projection keyed by `(question_id, version)`, so an exam, attempt, OMR pack or battle round always points at the exact text the learner saw. Edits create a new version, and old results stay explainable.
3. **One paper path.** Every attempt, fixed or dynamic, gets an `attempt_papers` row: the list of `(question_id, version)` and the frozen key. A fixed exam simply draws the same list for everyone. Grading, review, export and OMR then share one code path, and the per-exam key cache goes away.
4. **Catalog moves into content.** Institutions, units, programs, admission cycles and blueprints become one reference-data area with real foreign keys between them. Identity keeps only `target_unit_ids` and `college_id`, validated through a `catalog.changed` projection. *Alternative:* leave institutions in identity. That is less work, but blueprints keep their text join.
5. **Consent is a ledger owned by identity.** `identity.consents(user_id, purpose, policy_version, granted, at)` is append-only, so it can show what a learner agreed to and when. That matters because learners are often minors. Progress keeps only the latest state as a projection.
6. **Every foreign key gets an index**, and every table gets a primary key. All checks are written in `CREATE TABLE`, so nothing is left `NOT VALID`. A CI test fails if a foreign key has no index.
7. **Monthly partitions, archived for audits, never thrown away.** `attempts` with `attempt_papers`, `xp_ledger`, `learner_events`, `notifications`, `audit_log`, `webhook_events` and every outbox are split by month. Once a month leaves the hot window, it is copied to the archive (see "Archive for audits" below) and only then removed from the live database. The `inbox` is not a record of anything: every event in it is already in the sender's outbox archive. It stays a plain table keyed on `event_id` and is cleared after 14 days, because a split table can't keep `event_id` unique.
8. **Time-ordered ids.** The app generates UUIDv7, so new rows go to the end of the index instead of random pages. Natural keys stay where they exist (plan codes, slugs, pack codes).
9. **Supabase lockdown built in.** v2 schemas are never exposed through the Supabase data API. `anon` and `authenticated` get `REVOKE ALL`, and a validation test checks this.
10. **Naming and type rules applied everywhere:**
    - `snake_case` names and `timestamptz` times (already true).
    - Money as `bigint` paisa. `admission_cycles.application_fee_bdt` changes to `application_fee_paisa`.
    - Status fields become CHECK lists with the same words across services (`open`, `in_review`, `resolved`, `dismissed`).
    - Staff action fields are named `*_by uuid` plus `*_at timestamptz` everywhere.

## Archive for audits

Payments and logs are kept for future audits, so nothing in them is ever destroyed.

**Money is never deleted or edited.**
- `billing.payments`, `subscriptions`, `sms_inbox` and `webhook_events` are append-only. A trigger rejects `DELETE`, and rejects `UPDATE` on amounts, wallet, transaction ids and timestamps.
- Every status change is a row in a new `billing.payment_events` table (who, when, from, to, why). A refund or correction is a new opposite entry, never an edit.
- Billing tables stay in the live database permanently. They are small, and an auditor can query them directly.

**Logs are archived month by month.**
- This covers `audit_log`, `consents`, `payment_events`, `webhook_events` (with the raw payload), `sms_inbox` (with the raw text), `xp_ledger`, `learner_events`, `notification_events` and every outbox.
- When a month leaves the hot window, a job exports it as compressed files to object storage with write-once retention (S3 Object Lock or an R2 bucket lock), so not even an admin can alter or delete them before the retention date.
- Each export is recorded in `public.archive_manifest`: schema, table, month, row count, SHA-256 of the file, and when it was written. The month is removed from the live database only after the file's checksum is verified.
- A month can be restored into a scratch database for an audit with one command.

**Tampering is detectable.**
- `identity.audit_log` and `billing.payment_events` carry a hash chain: each row stores the hash of the row before it, so an edited or removed row breaks the chain.
- A nightly job checks the chains and the archive checksums.
- The SMS balance chain already works this way.

**Account deletion and audits don't conflict.**
- Names, emails and profile phone numbers live in `identity`, and deleting an account erases them there.
- Payment records are never deleted. Payments, logs and archives are keyed by `user_id` and stay complete for audits.
- A manual bKash/Nagad payment also keeps the payer's wallet number (`billing.payments.payer_phone`) as proof of who paid. It stays on the payment, in `payment_events` and in archives after the account is deleted.
- Raw SMS and webhook payloads can hold a phone number, so they are kept as received for the payment audit and are readable only through the billing role.

**Retention periods are your decision.** Tax and VAT rules set how long financial records must be kept, so confirm the periods with your accountant. Until then, the design defaults to keeping everything: archives never expire unless you set a period.

## As built (differences from the proposal)

The baseline is `db/migrations/0001–0009`. The v1-era migrations were removed from the tree; they are in git history (commit 6c50987) if needed.

**Papers**
- A fixed exam's paper is stored once per exam version in `assessment.exam_items` (key `exam_id, exam_version, position`) and never replaced; attempts point at the version they started on.
- `attempt_papers` holds rows only for dynamic (drawn) papers.
- Learners get papers from the paper cache (`services/assessment/src/papers.ts`), so starting an exam reads no questions from Postgres.

**Partitions:** `xp_ledger`, `notifications`, `webhook_events` and the inbox stay unpartitioned. Their unique keys would have to include the month, which would break deduplication. `notification_events` dedupes in code (advisory lock).

**Archive** (`db/archive.ts`)
- Each month is one NDJSON file per table, gzip-compressed, then encrypted with AES-256-GCM. The key id is recorded, so keys rotate.
- The manifest stores the SHA-256 of the stored file, the compression, the encryption and the key id.
- `detach` mode removes a month from the live database after verifying it: `audit_log`, `attempt_papers`, `notification_events` and the outboxes.
- A month is archived only after a grace period (7 days by default). Detach, export, verify and the manifest run in one transaction: the partition is detached first, so no row can arrive after the export, and the month is refused while it still holds unpublished outbox rows or ungraded attempts. Any failure rolls the detach back. Dropping the detached table is a separate step (`--drop`).
- `copy` mode keeps it live: billing tables, consents and `xp_ledger`.
- `learner_events` is analytics, not an audit record, and is not archived.
- Upload to write-once storage is not built yet.

**Hash chains**
- `public.chain_row()` hashes in UTC and gives each row a `chain_pos` under the chain's lock, so the chain order is commit order. `verify_chain` and the archive walk `chain_pos`. When a table's earlier rows have been archived, it continues from the manifest's `last_hash` and `last_pos`.
- `public.verify_chain()` reports the first broken row.

**Contact details**
- `identity.users` stores email and phone only encrypted (`email_enc`, `phone_enc`), plus keyed lookup hashes (`email_lookup`, unique, and `phone_lookup`) and `phone_last4` for support.
- Deleting an account clears all of them.

**Consent:** `identity.consents` is an append-only, hash-chained ledger: analytics, AI training and marketing.

**Kept simple on purpose:** answers stay `smallint[]` on the attempt, options stay `jsonb` on the question version, and there is no separate passages table.

## Kept as is

- One schema and login role per service, no cross-schema foreign keys, and transactional outbox, Redis Streams and idempotent inbox.
- Projections per service, such as learner names in assessment and community. That copying is deliberate, so a service keeps working when another is down.
- Accept-then-grade, exam-window rules, league weeks, Elo, billing state machine, SMS matching, and the community and mentor safety rules.
- All 104 routes in [V1_PARITY.md](V1_PARITY.md). The catalog routes moved from identity to content behind the same paths, so the app is not affected.

## How it was checked

- `npm test`: 87 tests on PGlite, including the audit-and-archive drill: consent ledger, money guards, chain tampering, account deletion, archive with a wrong or missing key, and key rotation.
- `npm run db:validate` on Postgres with 20,000 users: 52 checks, including foreign-key indexes, primary keys, `anon` reachability, immutable versions, payment guards and paper size per attempt.
- `npm run live` on a fresh Postgres 17 in Docker: 26 checks through the gateway.
- `npm run rush`: 2,000 simultaneous exam starts made 4 reads of the question, paper and exam tables.

## Before the live database is dropped

The v1 Supabase database holds real learners' accounts, attempts and payments. The order is:
1. Take a full backup (`pg_dump`) and confirm it restores.
2. You confirm the drop.
3. Apply the new baseline.

None of these steps runs without your go-ahead.

## Teachers and mentors (`0010_teaching.sql`, community schema)

| Table | What it holds |
|---|---|
| `educators` | One row per user and role (`teacher` or `mentor`): profile, subjects, languages, and the staff decision (`pending` → `approved` / `rejected`; `approved` ↔ `suspended`). Nothing works until approved. |
| `classes` | A teacher's class with an 8-character join code (no 0/O/1/I). Archived, never deleted, while the teacher exists. |
| `class_members` | Students who joined with the code. `agreed_at` records that the student agreed to share this class's results. Status `active`, `left` or `removed`; a removed student can't rejoin. |
| `exam_refs` | Copy of `exam.published` / `exam.cancelled`: the exams a teacher can assign. |
| `assignments` | An exam, or practice on up to 20 topics with a question target, with open and due times. Cancelling the exam cancels the assignment. |
| `assignment_results` | Per student and assignment, filled from `attempt.graded` / `practice.graded` while it is open. The first exam attempt counts; practice adds up to the target. `source_ids` makes a replayed event count once. |

Privacy rules, because students are often minors:
- A teacher sees a student only while the student is an active member, and only that class's assignment results.
- Students join themselves with the code and must agree to share. Guests can't join or apply.
- Leaving or being removed deletes that class's results.
- Deleting an account deletes the student's memberships and results. Deleting a teacher deletes their classes, and the results in them.

Mentor routes now accept mentoring staff or an approved mentor; suspending a mentor removes access at once.

Limits are settings (`teaching.max_students_per_class` 200, `teaching.max_classes_per_teacher` 20, `teaching.max_open_assignments` 30).
