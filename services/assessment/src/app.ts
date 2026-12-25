// assessment service: exam runtime. Accept-then-grade submit path validated in sim/ (design C-v2.1).
import { z } from 'zod';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import type { KV } from '../../../packages/platform/src/kv.ts';
import { emit, audit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, requirePermission, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { ExamPublished, ExamCancelled, AttemptGraded, UserRegistered, ProfileChanged, UserDeleted, QuestionsShown, MistakesGrouped, MistakesWritten, Topics } from '../../../packages/platform/src/contracts.ts';
import { publicName } from '../../../packages/platform/src/names.ts';
import { examHandedIn, examStarted } from '../../../packages/platform/src/exam-running.ts';
import { grade, type PaperKey } from './grading.ts';
import { omr } from './omr.ts';
import { practice, upsertVersion } from './practice.ts';
import { paperCache, publicItem, type Ref } from './papers.ts';
import { startTest } from './start-test.ts';
import { questionPools } from './pools.ts';
import { markFresh } from './seen.ts';
import { milestoneChecks } from './checks.ts';
import { mocks } from './mocks.ts';
import { passageTexts } from './passages.ts';
import { settingsStore, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';

export const GRADE_QUEUE = 'q:grade';
const GRACE_MS = 30_000;                       // network grace after the deadline
const AnswerSet = z.object({
  answers: z.array(z.number().int().min(0).max(6)).max(300),
  answerMs: z.array(z.number().int().min(0).max(18_000_000)).max(300),
}).refine((a) => a.answers.length === a.answerMs.length, 'answers and answerMs must align');

export function createAssessment(deps: { db: Db; kv: KV; bus: Bus; verify: Verifier; now?: () => Date }) {
  const { db, kv, bus } = deps; const now = deps.now ?? (() => new Date());
  const papers = paperCache({ db, kv, now });
  const app = buildApp('assessment', deps.verify);
  const keyCache = new Map<string, PaperKey>();
  /** Leaderboard sort key: score in hundredths, then earlier finish first. Both parts are exact in a double. */
  const lbScore = (score: number, gradedAt: Date | string) => Math.round(score * 100) * 1e10 + (1e10 - Math.floor(new Date(gradedAt).getTime() / 1000));
  const lbDecode = (s: number) => Math.floor(s / 1e10) / 100;
  async function refillBoard(examId: string) {
    const { rows } = await db.query<any>(`SELECT user_id, score, graded_at FROM attempts WHERE exam_id = $1 AND is_ranked AND status = 'graded'`, [examId]);
    for (const r of rows) await kv.zaddNxRank(`lb:exam:${examId}`, lbScore(Number(r.score), r.graded_at), r.user_id);
  }
  const texts = passageTexts(db);
  const practiceMod = practice(app, { db, now, draw: drawPaper, texts });
  const cfg = settingsStore(db);
  const start = startTest(app, { db, now, cfg });
  const bank = questionPools(app, { db, cfg });
  const checks = milestoneChecks(app, { db, now, cfg });
  const mock = mocks(app, { db, now, texts });
  omr(app, { db, now });          // examId@version → answer key

  /** The attempt's frozen paper with keys: attempt_papers rows → exact question versions. Fixed papers are shared, so
   *  they are cached per exam version; drawn papers are read per attempt. */
  async function paperKey(q: Queryable, examId: string, version: number, attemptId: string): Promise<PaperKey> {
    // the settings of the version the attempt started on: a reschedule publishes a newer one, and both stay gradable
    const { rows: [ex] } = await q.query<any>(`SELECT marks_per_correct, negative_mark, dynamic FROM exam_versions WHERE exam_id = $1 AND version = $2`, [examId, version]);
    if (!ex) throw new AppError(409, 'exam_version_missing', 'the exam version this attempt started on is unknown');
    const k = `${examId}@${version}`; const hit = !ex.dynamic && keyCache.get(k); if (hit) return hit;
    const vs = await paperVersions(q, attemptId, examId, version, !!ex.dynamic);
    if (!vs.length) throw new AppError(409, 'paper_missing', 'no paper was frozen for this attempt');
    const key = { examId, version, marksPerCorrect: Number(ex.marks_per_correct), negativeMark: Number(ex.negative_mark),
      items: vs.map((v) => ({ questionId: v.questionId, version: v.version, topicId: v.topicId, correctOption: v.correctOption })) };
    if (!ex.dynamic) keyCache.set(k, key);
    return key;
  }

  /** Full versions of an attempt's paper, in order, from the cache: a fixed exam's shared paper, or the attempt's own
   *  drawn rows (a few small rows) resolved against cached versions. */
  async function paperVersions(q: Queryable, attemptId: string, examId: string, version: number, dynamic: boolean) {
    // reads go through `q`: a grader inside a transaction must not wait for a second pool connection
    if (!dynamic) return (await papers.fixed(examId, version, q)).versions;
    const { rows } = await q.query<any>(`SELECT question_id, version FROM attempt_papers WHERE attempt_id = $1 ORDER BY position`, [attemptId]);
    return papers.versionsOf(rows.map((r) => ({ questionId: r.question_id, version: r.version })), q);
  }
  const learnerItems = (vs: ReturnType<typeof publicItem>[]) =>
    texts.attach(vs.map((i) => ({
      position: i.position,
      questionId: i.questionId,
      id: i.questionId,
      stem: i.stem,
      text: i.stem,
      question_text: i.stem,
      passageId: i.passageId,
      options: (i.options ?? []).map((o) => ({
        id: String(o.pos),
        pos: o.pos,
        position: o.pos,
        body: o.body,
        text: o.body,
      })),
    })));

  /** An attempt's paper: its own drawn rows (dynamic), or the fixed exam's items for the version it started on. */
  const PAPER_OF = `SELECT position, question_id, version FROM attempt_papers WHERE attempt_id = $1
      UNION ALL
      SELECT ei.position, ei.question_id, ei.version FROM attempts a JOIN exam_items ei ON ei.exam_id = a.exam_id AND ei.exam_version = a.exam_version
      WHERE a.id = $1 AND NOT EXISTS (SELECT 1 FROM attempt_papers WHERE attempt_id = $1)`;

  // ---------- event consumers ----------
  async function onEvent(e: EventEnvelope) {
    // caches are dropped only after the transaction commits, so a refill can never read the state from before it
    const after: (() => void | Promise<void>)[] = [];
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === Topics.mistakesGrouped) {
        // the AI service has no questions of its own; one that belongs to a text can't be understood without it
        const p = MistakesGrouped.parse(env.payload);
        const { rows } = await q.query<any>(`SELECT v.question_id, v.version, v.stem, v.options, v.correct_option, v.subject_code, x.chosen FROM unnest($1::uuid[], $2::int[], $3::int[]) WITH ORDINALITY x(id, version, chosen, n)
          JOIN question_versions v ON v.question_id = x.id AND v.version = x.version WHERE v.passage_id IS NULL AND x.chosen <> v.correct_option ORDER BY x.n`, [p.items.map((i) => i.questionId), p.items.map((i) => i.version), p.items.map((i) => i.chosen)]);
        if (!rows.length) return;
        const optionsOf = (o: any) => [...(typeof o === 'string' ? JSON.parse(o) : o)].sort((a, b) => a.pos - b.pos).map((x) => x.body);
        return emit(q, Topics.mistakesWritten, p.userId, MistakesWritten.parse({ userId: p.userId, topicId: p.topicId, subjectCode: rows[0].subject_code, at: p.at,
          items: rows.map((r) => ({ questionId: r.question_id, version: r.version, stem: r.stem, options: optionsOf(r.options), correct: r.correct_option, chosen: r.chosen })) }));
      }
      if (env.topic === Topics.examPublished) {
        const p = ExamPublished.parse(env.payload);
        const { rows: [cancelled] } = await q.query(`SELECT 1 FROM exam_cancellations WHERE exam_id = $1 AND version >= $2`, [p.examId, p.version]);
        if (cancelled) return;                                             // a late publication never revives a cancelled exam
        const itemCount = p.dynamic ? p.dynamic.sections.reduce((n, s) => n + s.count, 0) : p.items.length;
        await q.query(`INSERT INTO exam_versions VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [p.examId, p.version, p.marksPerCorrect, p.negativeMark, itemCount, !!p.dynamic]);
        const { rows: [cur] } = await q.query<any>(`SELECT version FROM exam_projection WHERE exam_id = $1 FOR UPDATE`, [p.examId]);
        if (cur && cur.version >= p.version) return;                       // stale or replayed
        const live = now() >= new Date(p.opensAt) ? 'live' : 'scheduled';
        await q.query(
          `INSERT INTO exam_projection (exam_id, version, slug, title, category_slug, institution_code, is_ranked, max_attempts, status,
             opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options, is_public, dynamic_sections, blueprint_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version, slug = EXCLUDED.slug, title = EXCLUDED.title, blueprint_code = EXCLUDED.blueprint_code,
             category_slug = EXCLUDED.category_slug, institution_code = EXCLUDED.institution_code, is_ranked = EXCLUDED.is_ranked,
             max_attempts = EXCLUDED.max_attempts, status = EXCLUDED.status, opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at,
             duration_sec = EXCLUDED.duration_sec, marks_per_correct = EXCLUDED.marks_per_correct, negative_mark = EXCLUDED.negative_mark,
             item_count = EXCLUDED.item_count, shuffle_options = EXCLUDED.shuffle_options, is_public = EXCLUDED.is_public,
             dynamic_sections = EXCLUDED.dynamic_sections`,
          [p.examId, p.version, p.slug, p.title, p.categorySlug, p.institutionCode, p.isRanked, p.maxAttempts, live,
           p.opensAt, p.closesAt, p.durationSec, p.marksPerCorrect, p.negativeMark,
           itemCount, p.shuffleOptions, p.isPublic, p.dynamic ? JSON.stringify(p.dynamic.sections) : null, p.dynamic?.blueprintCode ?? null]);
        // the event carries every item's full version, so the paper never waits on question.approved; earlier
        // exam versions' papers stay, because attempts that started on them still point at them
        for (const i of p.items) {
          await upsertVersion(q, i);
          await q.query(`INSERT INTO exam_items VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [p.examId, p.version, i.position, i.questionId, i.version]);
        }
        // warm the paper before anyone can start: versions never change, so this copy never goes stale
        if (!p.dynamic && p.items.length) after.push(() => papers.fixed(p.examId, p.version).then(() => {}));
        after.push(() => { papers.forgetExam(p.examId); papers.forgetPools(); });   // its questions are now reserved
        // a university's paper shows which topics its exam asks
        if (p.institutionCode && !p.dynamic) after.push(async () => { start.forgetPools(); await start.sendMaps({ institution: p.institutionCode }); });
      } else if (env.topic === Topics.blueprintPublished) {
        await start.onBlueprint(q, env.payload); after.push(async () => { start.forgetPools(); await start.sendMaps({ code: (env.payload as any).code }); });
      } else if (env.topic === Topics.examRuleSaved) {
        await mock.onRule(q, env.payload);
      } else if (env.topic === Topics.questionsShown) {
        const p = QuestionsShown.parse(env.payload);
        await q.query(`INSERT INTO shown_elsewhere (user_id, question_id, place, at) SELECT u, x, $3, $4 FROM unnest($1::uuid[]) u CROSS JOIN unnest($2::uuid[]) x
          ON CONFLICT DO NOTHING`, [p.userIds, p.questionIds, p.place, p.at]);
      } else if (env.topic === Topics.passageSaved) {
        await texts.onSaved(q, env.payload);
      } else if (env.topic === Topics.milestoneMapApproved) {
        await checks.onMap(q, env.payload);
      } else if (env.topic === Topics.milestoneState) {
        await checks.onState(q, env.payload);
      } else if (env.topic === CONFIG_TOPIC) {
        await cfg.apply(q, env.payload);
      } else if (env.topic === Topics.userRegistered || env.topic === Topics.profileChanged) {
        const p = (env.topic === Topics.userRegistered ? UserRegistered : ProfileChanged).parse(env.payload);
        await q.query(`INSERT INTO learner_names (user_id, display_name, is_guest) VALUES ($1, $2, $3)
          ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, is_guest = EXCLUDED.is_guest, updated_at = now()`, [p.userId, p.displayName, p.isGuest]);
      } else if (env.topic === Topics.userDeleted) {
        // exam results stay (removing them would shift everyone else's rank); the name goes, so boards show "Deleted learner".
        // What only this learner ever saw goes too: practice, hints they opened and their printed sheets.
        const { userId } = UserDeleted.parse(env.payload);
        for (const t of ['learner_names', 'practice_sessions', 'hint_reveals', 'omr_attempts', 'omr_packs', 'shown_elsewhere']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]);
        await start.forget(q, userId);
        await checks.forget(q, userId);                                    // mocks go with their practice sessions
      } else if (env.topic === Topics.questionApproved || env.topic === Topics.questionWithdrawn) {
        await practiceMod.onBankEvent(q, env); after.push(() => papers.forgetPools());
      } else if (env.topic === Topics.examCancelled) {
        const p = ExamCancelled.parse(env.payload);
        await q.query(`INSERT INTO exam_cancellations (exam_id, version) VALUES ($1, $2)
          ON CONFLICT (exam_id) DO UPDATE SET version = greatest(exam_cancellations.version, EXCLUDED.version)`, [p.examId, p.version]);
        // the projection row lock orders this against attempt starts, which check the status under the same lock
        await q.query(`UPDATE exam_projection SET status = 'cancelled' WHERE exam_id = $1`, [p.examId]);
        await q.query(`UPDATE attempts SET status = 'voided' WHERE exam_id = $1 AND status IN ('in_progress', 'submitted')`, [p.examId]);
        after.push(() => { papers.forgetExam(p.examId); papers.forgetPools(); });
      }
    });
    for (const f of after) await f();
  }
  bus.subscribe('assessment', [Topics.examPublished, Topics.examCancelled, Topics.questionApproved, Topics.questionWithdrawn,
    Topics.userRegistered, Topics.profileChanged, Topics.userDeleted, Topics.blueprintPublished, Topics.examRuleSaved, Topics.questionsShown, Topics.passageSaved, Topics.milestoneMapApproved, Topics.milestoneState, Topics.mistakesGrouped, CONFIG_TOPIC], onEvent);

  // ---------- grading (worker + sync fallback share this) ----------
  async function gradeAttempt(attemptId: string, fallback?: { answers: number[]; answerMs: number[]; idem?: string; hash?: Buffer }) {
    const result = await db.tx(async (q) => {
      const { rows: [a] } = await q.query<any>(
        `SELECT id, exam_id, exam_version, user_id, status, is_ranked, started_at, answers, answer_ms, autosaved_at FROM attempts WHERE id = $1 FOR UPDATE`, [attemptId]);
      if (!a) throw notFound('attempt');
      if (a.status === 'voided') return null;
      // an attempt whose start raced a cancellation is voided here, never graded
      const { rows: [pj] } = await q.query<any>(`SELECT status FROM exam_projection WHERE exam_id = $1`, [a.exam_id]);
      if (pj?.status === 'cancelled') { await q.query(`UPDATE attempts SET status = 'voided' WHERE id = $1 AND started_at = $2`, [attemptId, a.started_at]); return null; }
      if (a.status === 'graded') {                                                         // idempotent; repair the board entry
        if (a.is_ranked) { const { rows: [g] } = await q.query<any>(`SELECT score, graded_at FROM attempts WHERE id = $1`, [attemptId]);
          await kv.zaddNxRank(`lb:exam:${a.exam_id}`, lbScore(Number(g.score), g.graded_at), a.user_id).catch(() => {}); }
        return null;
      }
      let set = fallback;
      // a Redis error here is thrown, not read as "no final": the job stays unacknowledged and is retried, so an
      // accepted submission is never graded from an older autosave
      if (!set) { const raw = await kv.get(`attempt:${attemptId}:final`);
        if (raw) { const f = JSON.parse(raw); set = { ...f, hash: f.hash ? Buffer.from(f.hash, 'base64') : undefined }; }
        else set = await lastAutosave(attemptId, a); }
      const key = await paperKey(q, a.exam_id, a.exam_version, a.id);
      const pad = (xs: number[] | null | undefined) => Array.from({ length: key.items.length }, (_, i) => xs?.[i] ?? 0);
      const answers = pad(set!.answers), answerMs = pad(set!.answerMs);
      const g = grade(key, answers, answerMs); const gradedAt = now();
      await q.query(
        `UPDATE attempts SET status = 'graded', answers = $2, answer_ms = $3, correct_count = $4, wrong_count = $5, skipped_count = $6,
           score = $7, submitted_at = coalesce(submitted_at, $8), graded_at = $8, idempotency_key = coalesce($9, idempotency_key),
           request_hash = coalesce($10, request_hash)
         WHERE id = $1 AND started_at = $11`,
        [attemptId, answers, answerMs, g.correct, g.wrong, g.skipped, g.score, gradedAt, set!.idem ?? null, set!.hash ?? null, a.started_at]);
      const evt = AttemptGraded.parse({ attemptId, examId: a.exam_id, userId: a.user_id, isRanked: a.is_ranked, score: g.score,
        correct: g.correct, wrong: g.wrong, skipped: g.skipped, gradedAt: gradedAt.toISOString(),
        durationMs: gradedAt.getTime() - new Date(a.started_at).getTime(), items: await markFresh(q, a.user_id, attemptId, g.items) });
      await emit(q, Topics.attemptGraded, attemptId, evt);
      return { ...evt, items: undefined };
    });
    if (result?.isRanked) await kv.zaddNxRank(`lb:exam:${result.examId}`, lbScore(result.score, result.gradedAt), result.userId).catch(() => {});
    await kv.del(`attempt:${attemptId}:answers`).catch(() => {});
    return result;
  }

  /** The newest autosave: Redis and the Postgres fallback each carry the time they were written. A Redis error is thrown. */
  async function lastAutosave(attemptId: string, row: any) {
    const h = await kv.hgetall(`attempt:${attemptId}:answers`);
    const db_ = { answers: row.answers ?? [], answerMs: row.answer_ms ?? [], at: row.autosaved_at ? new Date(row.autosaved_at).getTime() : -1 };
    if (h.answers && Number(h.at ?? 0) >= db_.at) return { answers: JSON.parse(h.answers), answerMs: JSON.parse(h.answerMs) };
    return db_;
  }

  /** Grade one queued attempt. Returns false when the queue is empty. */
  async function workOnce(): Promise<boolean> {
    const id = await kv.claim(GRADE_QUEUE); if (!id) return false;
    await gradeAttempt(id); await kv.ack(GRADE_QUEUE, id); return true;
  }
  const sweepBackoff = new Map<string, number>();
  /** Auto-submit attempts whose deadline passed without a submit (client closed, offline, crashed). */
  async function sweepOnce(limit = 500): Promise<number> {
    // one bad attempt never stops the others: it is logged and skipped for a while, so it can't fill every batch
    const t = Date.now(); for (const [id, until] of sweepBackoff) if (until <= t) sweepBackoff.delete(id);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM attempts WHERE status IN ('in_progress', 'submitted') AND deadline_at < $1 AND NOT (id = ANY($3::uuid[]))
       ORDER BY deadline_at LIMIT $2`, [new Date(now().getTime() - GRACE_MS), limit, [...sweepBackoff.keys()]]);
    let graded = 0;
    for (const r of rows) {
      try { await gradeAttempt(r.id); graded++; }
      catch (err) { sweepBackoff.set(r.id, t + 60_000); app.log.warn({ err, attemptId: r.id }, 'deadline grade failed; retrying later'); }
    }
    return graded;
  }

  // ---------- learner API ----------
  /** view=current: live + upcoming (default). view=today: everything opening on today's Dhaka calendar day, plus anything live.
   *  view=past: closed exams; daily ones from the last `days` days, papers and model tests for good, because they can still be
   *  practised. A signed-in learner also gets their own result per exam. */
  const handleExamFeed = async (req: any) => {
    const f = z.object({ view: z.enum(['current', 'today', 'past']).default('current'),
      institution: z.string().optional(), institutionCode: z.string().optional(), universityCode: z.string().optional(),
      category: z.string().optional(), examType: z.string().optional(),
      upcomingHours: z.coerce.number().int().min(1).max(720).default(168), days: z.coerce.number().int().min(1).max(90).default(30) }).parse(req.query);
    const rawInst = (f.institution ?? f.institutionCode ?? f.universityCode)?.trim().toUpperCase();
    const inst = rawInst && rawInst !== 'ALL' ? rawInst : null;
    const rawCat = (f.category ?? f.examType)?.trim();
    const cat = rawCat && rawCat !== 'all' ? rawCat : null;
    const t = now(); const DAY = 86_400_000, DHAKA = 6 * 3_600_000;
    const dayStart = new Date(Math.floor((t.getTime() + DHAKA) / DAY) * DAY - DHAKA);
    const cols = `p.exam_id id, p.slug, p.title, p.category_slug, p.institution_code, p.opens_at, p.closes_at, p.duration_sec, p.marks_per_correct, p.negative_mark, p.item_count, p.is_ranked`;
    const mapExam = (e: any) => ({
      ...e,
      marks_per_correct: Number(e.marks_per_correct ?? 1),
      negative_mark: Number(e.negative_mark ?? 0),
      durationMinutes: Math.max(1, Math.round(Number(e.duration_sec ?? 0) / 60)),
      totalMarks: Number(e.item_count ?? 0) * Number(e.marks_per_correct ?? 1),
      negativeMark: Number(e.negative_mark ?? 0),
      questionCount: Number(e.item_count ?? 0),
      institutionCode: e.institution_code,
      categorySlug: e.category_slug,
    });
    if (f.view === 'past') {
      const me = req.principal?.userId ?? null;
      // sections: as printed on a past paper, with how many questions were printed and how many we have; empty for other exams
      // subjects: what of the paper can be practised now, so one subject of it can be picked
      const { rows } = await db.query(`SELECT ${cols}, 'closed' state, mine.id my_attempt_id, mine.status my_status, mine.score my_score, sub.subjects, p.paper->>'note' note, sec.sections
        FROM exam_projection p
        LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('subjectCode', x.subject_code, 'count', x.n) ORDER BY x.first) subjects FROM (
            SELECT v.subject_code, count(*)::int n, min(i.position) first FROM exam_items i JOIN question_versions v ON v.question_id = i.question_id AND v.is_current
            WHERE i.exam_id = p.exam_id AND i.exam_version = p.version GROUP BY v.subject_code) x) sub ON p.category_slug <> 'daily_live'
        LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('section', s.i, 'title', s.v->>'title', 'printed', (s.v->>'printed')::int, 'count', (
              SELECT count(*)::int FROM exam_items i JOIN question_versions v ON v.question_id = i.question_id AND v.is_current
              WHERE i.exam_id = p.exam_id AND i.exam_version = p.version AND i.position BETWEEN (s.v->>'from')::int AND (s.v->>'to')::int)) ORDER BY s.i) sections
            FROM jsonb_array_elements(p.paper->'sections') WITH ORDINALITY s(v, i)) sec ON p.paper IS NOT NULL
        LEFT JOIN LATERAL (SELECT a.id, a.status, a.score FROM attempts a WHERE $4::uuid IS NOT NULL AND a.user_id = $4 AND a.exam_id = p.exam_id
                           ORDER BY a.is_ranked DESC, a.started_at DESC LIMIT 1) mine ON true
        WHERE p.status <> 'cancelled' AND p.closes_at <= $1 AND (p.closes_at > $2 OR p.category_slug <> 'daily_live')
          AND ($3::text IS NULL OR p.institution_code = $3)
          AND ($5::text IS NULL OR p.category_slug = $5)
        ORDER BY p.closes_at DESC LIMIT 200`, [t, new Date(t.getTime() - f.days * DAY), inst, me, cat]);
      return { success: true, view: f.view, exams: rows.map(({ my_attempt_id, my_status, my_score, subjects, sections, note, ...e }: any) =>
        ({ ...mapExam(e), note: note ?? null, sections: typeof sections === 'string' ? JSON.parse(sections) : sections ?? [], subjects: typeof subjects === 'string' ? JSON.parse(subjects) : subjects ?? [], mine: my_attempt_id ? { attemptId: my_attempt_id, status: my_status, score: my_score === null ? null : Number(my_score) } : null })) };
    }
    const [from, to] = f.view === 'today' ? [dayStart, new Date(dayStart.getTime() + DAY)] : [t, new Date(t.getTime() + f.upcomingHours * 3_600_000)];
    const { rows } = await db.query(`SELECT ${cols}, CASE WHEN p.opens_at <= $1 THEN 'live' ELSE 'upcoming' END state
       FROM exam_projection p WHERE p.status IN ('scheduled', 'live') AND p.closes_at > $1
         AND (p.opens_at < $3 AND ($2::timestamptz = $1 OR p.opens_at >= $2 OR p.opens_at <= $1))
         AND ($4::text IS NULL OR p.institution_code = $4)
         AND ($5::text IS NULL OR p.category_slug = $5)
       ORDER BY p.closes_at LIMIT 100`, [t, from, to, inst, cat]);
    return { success: true, view: f.view, exams: rows.map(mapExam) };
  };
  app.get('/api/v2/exams/feed', handleExamFeed);
  app.get('/api/v2/exams', handleExamFeed);

  app.post('/api/v2/exams/:examId/attempts', async (req, reply) => {
    const me = user(req); const { examId } = req.params as { examId: string };
    const idem = z.string().min(8).max(128).optional().parse(req.headers['idempotency-key']);
    const t = now();
    const replayOf = async (q: Queryable) => idem
      ? (await q.query<any>(`SELECT attempt_id FROM attempt_guards WHERE user_id = $1 AND idempotency_key = $2`, [me.userId, idem])).rows[0]?.attempt_id as string | undefined
      : undefined;
    // a keyed retry gets its attempt back before anything is drawn: the bank may have shrunk since
    const earlier = await replayOf(db);
    if (earlier) return reply.status(200).send(await loadPaper(earlier, me.userId));
    // exam settings and the paper come from memory: the database sees only the attempt's own small writes
    const ex = await papers.exam(examId);
    if (!ex || ex.status === 'cancelled') throw notFound('exam');
    const resolvedExamId = ex.exam_id as string;
    const sections = ex.dynamic_sections ? (typeof ex.dynamic_sections === 'string' ? JSON.parse(ex.dynamic_sections) : ex.dynamic_sections) as { subjectCode: string; count: number }[] : null;
    // a drawn paper costs reads, so whoever will not get a new one is answered first; the transaction checks again under its lock
    if (sections) {
      const { running } = await startState(db, ex, me.userId, t);
      if (running) return reply.status(200).send(await loadPaper(running, me.userId));
    }
    const drawn = sections ? await drawPaper(sections) : null;
    // the paper is resolved before the attempt commits, so a failed load never uses up an attempt
    const items = drawn ? (await papers.versionsOf(drawn)).map((v, i) => publicItem(v, i + 1)) : (await papers.fixed(resolvedExamId, ex.version)).items;
    let out: { attemptId: string; replay: boolean; deadline?: Date; ranked?: boolean };
    try { out = await db.tx(async (q) => {
      const again = await replayOf(q); if (again) return { attemptId: again, replay: true };
      // one start at a time per learner and exam, so the attempt count can't be passed by two parallel starts
      await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`attempt:${me.userId}:${resolvedExamId}`]);
      const { running, prior } = await startState(q, ex, me.userId, t);
      if (running) return { attemptId: running, replay: true };
      // guests take every exam, but unranked: no leaderboard entry until they make an account
      const ranked = ex.is_ranked && !me.isGuest && !prior.some((p) => p.is_ranked);
      const id = randomUUID();
      // deadline: the smaller of duration and the exam window
      const deadline = new Date(Math.min(t.getTime() + ex.duration_sec * 1000, new Date(ex.closes_at).getTime()));
      await q.query(`INSERT INTO attempt_guards VALUES ($1, $2, $3, $4, $5, $6)`, [id, resolvedExamId, me.userId, t, ranked, idem ?? null]);
      await q.query(`INSERT INTO attempts (id, exam_id, exam_version, user_id, is_ranked, started_at, deadline_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, resolvedExamId, ex.version, me.userId, ranked, t, deadline]);
      if (drawn) await q.query(`INSERT INTO attempt_papers SELECT $1, $2, p, qid, v FROM unnest($3::int[], $4::uuid[], $5::int[]) AS x(p, qid, v)`,
        [id, t, drawn.map((_, i) => i + 1), drawn.map((r) => r.questionId), drawn.map((r) => r.version)]);
      // No per-start read of the exam row: thousands of starts share it. A cancellation drops the cached settings, so
      // later starts see it; a start that raced it is voided at grading (see gradeAttempt), never scored.
      return { attemptId: id, replay: false, deadline, ranked };
    }); } catch (err: any) {
      // the same key raced us and won: hand back its attempt. Other conflicts are real.
      if (idem && err?.code === '23505' && /attempt_guards_idem/.test(String(err.constraint ?? err.message))) {
        const winner = await replayOf(db); if (winner) return reply.status(200).send(await loadPaper(winner, me.userId));
      }
      throw err;
    }
    if (out.replay) return reply.status(200).send(await loadPaper(out.attemptId, me.userId));
    // Redis being down must not stop an exam: then the tutor simply stays available
    if (out.ranked) await examStarted(kv, me.userId, out.attemptId, out.deadline!).catch(() => {});
    return reply.status(201).send({ attemptId: out.attemptId, examId: resolvedExamId, status: 'in_progress', isRanked: out.ranked, deadlineAt: out.deadline,
      items: await learnerItems(items), saved: null });
  });

  /** What a learner already has for an exam: the running attempt, or a refusal when it is closed or used up. */
  async function startState(q: Queryable, ex: any, userId: string, t: Date) {
    if (t < new Date(ex.opens_at) || t >= new Date(ex.closes_at)) throw new AppError(409, 'exam_not_open', 'exam is not open');
    const { rows: prior } = await q.query<any>(`SELECT g.is_ranked, g.attempt_id, a.status, a.deadline_at FROM attempt_guards g
      LEFT JOIN attempts a ON a.id = g.attempt_id AND a.started_at = g.started_at WHERE g.user_id = $1 AND g.exam_id = $2`, [userId, ex.exam_id]);
    // left the exam and came back: hand the running attempt back with its own deadline, never a second one
    const running = prior.find((p) => p.status === 'in_progress' && new Date(p.deadline_at) > t)?.attempt_id as string | undefined;
    if (!running && prior.length >= ex.max_attempts) throw conflict('attempt_limit', 'no attempts left for this exam');
    return { running, prior };
  }

  /** Draw one learner's paper in memory: per section, random current questions of that subject that no open fixed
   *  exam reserves (the pool is a short-lived cached list). Frozen for the attempt by the start transaction. */
  async function drawPaper(sections: { subjectCode: string; count: number }[]): Promise<Ref[]> {
    const picked: Ref[] = []; const used = new Set<string>();
    for (const sec of sections) {
      const pool = (await papers.pool(sec.subjectCode, sec.count)).filter((r) => !used.has(r.questionId));
      if (pool.length < sec.count) throw new AppError(503, 'not_enough_questions', `the question bank is short of ${sec.subjectCode} questions; try again later`);
      const a = [...pool];
      for (let k = 0; k < sec.count; k++) { const r = randomInt(k, a.length); [a[k], a[r]] = [a[r], a[k]]; }
      for (const r of a.slice(0, sec.count)) { picked.push(r); used.add(r.questionId); }
    }
    return picked;
  }
  /** An attempt's paper in order, from its frozen rows. Keys only when asked (after the window closes). */
  async function paperItems(attemptId: string, withKey: boolean) {
    const { rows } = await db.query<any>(`SELECT ap.position, v.question_id, v.version, v.stem, v.options, v.passage_id${withKey ? ', v.correct_option, v.explanation' : ''}
      FROM (${PAPER_OF}) ap JOIN question_versions v ON v.question_id = ap.question_id AND v.version = ap.version
      ORDER BY ap.position`, [attemptId]);
    return rows;
  }

  async function loadPaper(attemptId: string, userId: string) {
    const { rows: [a] } = await db.query<any>(`SELECT a.id, a.exam_id, a.exam_version, a.user_id, a.status, a.is_ranked, a.deadline_at, a.answers, a.answer_ms,
        EXISTS (SELECT 1 FROM attempt_papers WHERE attempt_id = a.id) dynamic FROM attempts a WHERE a.id = $1`, [attemptId]);
    if (!a || a.user_id !== userId) throw notFound('attempt');
    // from the cache; publicItem never carries the key or the explanation
    const items = (await paperVersions(db, attemptId, a.exam_id, a.exam_version, a.dynamic)).map((v, i) => publicItem(v, i + 1));
    const saved = await kv.hgetall(`attempt:${attemptId}:answers`).catch(() => ({} as Record<string, string>));
    return { attemptId: a.id, examId: a.exam_id, status: a.status, isRanked: a.is_ranked, deadlineAt: a.deadline_at,
      items: await learnerItems(items),
      saved: saved.answers ? { answers: JSON.parse(saved.answers), answerMs: JSON.parse(saved.answerMs) } : a.answers ? { answers: a.answers, answerMs: a.answer_ms } : null };
  }

  async function ownedOpenAttempt(attemptId: string, userId: string) {
    // the length of the attempt's own paper (its pinned version), not of whatever version is current now
    const { rows: [a] } = await db.query<any>(`SELECT a.id, a.user_id, a.status, a.deadline_at, a.started_at, v.item_count
      FROM attempts a JOIN exam_versions v ON v.exam_id = a.exam_id AND v.version = a.exam_version WHERE a.id = $1`, [attemptId]);
    if (!a || a.user_id !== userId) throw notFound('attempt');
    return a;
  }

  app.put('/api/v2/attempts/:id/answers', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params); const body = AnswerSet.parse(req.body);
    const a = await ownedOpenAttempt(id, me.userId);
    if (a.status !== 'in_progress') throw conflict('attempt_closed', 'attempt is no longer open');
    if (now().getTime() > new Date(a.deadline_at).getTime() + GRACE_MS) throw conflict('deadline_passed', 'deadline has passed');
    if (body.answers.length !== a.item_count) throw new AppError(400, 'length_mismatch', `expected ${a.item_count} answers`);
    // kept until well past the deadline (grace + a day for grading recovery); each copy carries its write time, so
    // grading reads whichever of Redis and the Postgres fallback is newer
    const at = Date.now();
    const ttl = Math.max(60, Math.ceil((new Date(a.deadline_at).getTime() + GRACE_MS - at) / 1000) + 86_400);
    try { await kv.hset(`attempt:${id}:answers`, { answers: JSON.stringify(body.answers), answerMs: JSON.stringify(body.answerMs), at: String(at) }, ttl); }
    catch {  // Redis unavailable: persist the autosave in Postgres instead (simulated cost: ~2 ms/req)
      await db.query(`UPDATE attempts SET answers = $2, answer_ms = $3, autosaved_at = $5 WHERE id = $1 AND started_at = $4 AND status = 'in_progress'`,
        [id, body.answers, body.answerMs, a.started_at, new Date(at)]);
    }
    return reply.status(204).send();
  });

  const RawSubmitBody = z.union([
    AnswerSet,
    z.object({
      answers: z.record(z.union([z.number().int().min(0).max(6), z.string().regex(/^[0-6]$/), z.null()])),
      answerMs: z.union([
        z.array(z.number().int().min(0).max(18_000_000)).max(300),
        z.record(z.number().int().min(0).max(18_000_000)),
      ]).optional(),
    }),
  ]);

  app.post('/api/v2/attempts/:id/submit', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const idem = z.string().min(8).max(128).parse(req.headers['idempotency-key']);
    const rawBody = RawSubmitBody.parse(req.body);
    const a = await ownedOpenAttempt(id, me.userId);
    let body: z.infer<typeof AnswerSet>;
    if (Array.isArray(rawBody.answers)) {
      body = rawBody as z.infer<typeof AnswerSet>;
    } else {
      const { rows: paperRows } = await db.query<{ position: number; question_id: string }>(
        `SELECT position, question_id FROM (${PAPER_OF}) p ORDER BY position`, [id]);
      const ansMap = rawBody.answers;
      const msRaw = rawBody.answerMs;
      const answers = paperRows.map((row, idx) => {
        const val = ansMap[row.question_id] ?? ansMap[String(row.position)] ?? ansMap[String(idx)];
        if (val === undefined || val === null) return 0;
        return typeof val === 'number' ? val : Number(val);
      });
      const answerMs = paperRows.map((row, idx) => {
        if (Array.isArray(msRaw)) return msRaw[idx] ?? 0;
        if (msRaw && typeof msRaw === 'object') return msRaw[row.question_id] ?? msRaw[String(row.position)] ?? 0;
        return 0;
      });
      body = AnswerSet.parse({ answers, answerMs });
    }
    const hash = createHash('sha256').update(JSON.stringify(body)).digest();
    if (a.status === 'graded') {
      const { rows: [g] } = await db.query<any>(`SELECT request_hash, idempotency_key FROM attempts WHERE id = $1`, [id]);
      if (g.idempotency_key && g.idempotency_key !== idem) throw conflict('already_submitted', 'attempt was already submitted');
      if (g.request_hash && !Buffer.from(g.request_hash).equals(hash)) throw conflict('payload_mismatch', 'this key was used with different answers');
      return reply.status(200).send(await result(id, me.userId));
    }
    if (a.status === 'voided') throw conflict('attempt_voided', 'exam was cancelled');
    if (now().getTime() > new Date(a.deadline_at).getTime() + GRACE_MS) throw conflict('deadline_passed', 'deadline has passed; the last autosave will be graded');
    if (body.answers.length !== a.item_count) throw new AppError(400, 'length_mismatch', `expected ${a.item_count} answers`);
    const final = JSON.stringify({ ...body, idem, hash: hash.toString('base64') });
    try {
      // accept-then-grade: the final and its grading job are written together (one script), and the reply waits until
      // Redis has them on disk (AOF), so an acknowledged submission is never lost
      if (!(await kv.acceptFinal(`attempt:${id}:final`, final, 7 * 86_400, GRADE_QUEUE, id))) {
        const prev = JSON.parse((await kv.get(`attempt:${id}:final`)) ?? '{}');
        if (prev.idem !== idem) throw conflict('already_submitted', 'attempt was already submitted');
        if (prev.hash !== hash.toString('base64')) throw conflict('payload_mismatch', 'this key was used with different answers');
      }
      await kv.durable();
      await examHandedIn(kv, me.userId, id).catch(() => {});
      return reply.status(202).send({ attemptId: id, status: 'grading' });
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Redis unavailable → grade synchronously (validated fallback path)
      await gradeAttempt(id, { ...body, idem, hash });
      return reply.status(200).send(await result(id, me.userId));
    }
  });

  async function result(attemptId: string, userId: string) {
    const { rows: [a] } = await db.query<any>(
      `SELECT a.*, p.closes_at, p.title FROM attempts a JOIN exam_projection p ON p.exam_id = a.exam_id WHERE a.id = $1`, [attemptId]);
    if (!a || a.user_id !== userId) throw notFound('attempt');
    const base = { attemptId, examId: a.exam_id, title: a.title, status: a.status, isRanked: a.is_ranked };
    if (a.status !== 'graded') return base;
    const rank = a.is_ranked ? await kv.zrevrank(`lb:exam:${a.exam_id}`, userId).catch(() => null) : null;
    const out: any = { ...base, score: Number(a.score), correct: a.correct_count, wrong: a.wrong_count, skipped: a.skipped_count,
      rank: rank === null ? null : rank + 1, gradedAt: a.graded_at };
    // keys and explanations are revealed only after the exam window closes (protects the live exam)
    if (now() >= new Date(a.closes_at)) {
      const rows = await paperItems(attemptId, true);
      out.review = await texts.attach(rows.map((r: any, i: number) => ({ position: r.position, questionId: r.question_id, version: r.version, passageId: r.passage_id as string | null, stem: r.stem, options: typeof r.options === 'string' ? JSON.parse(r.options) : r.options,
        chosen: a.answers[i], correctOption: r.correct_option, explanation: r.explanation })));
    } else out.reviewAvailableAt = a.closes_at;
    return out;
  }
  app.get('/api/v2/attempts/:id', async (req) => result(z.object({ id: z.string().uuid() }).parse(req.params).id, user(req).userId));

  const names = async (ids: string[]) => {
    if (!ids.length) return new Map<string, string>();
    const { rows } = await db.query<any>(`SELECT user_id, display_name FROM learner_names WHERE user_id = ANY($1::uuid[])`, [ids]);
    return new Map(rows.map((r) => [r.user_id, r.display_name as string]));
  };
  /** Names for a board: full ones for staff, "Nusrat J." for other learners. */
  const named = async <T extends { userId: string }>(entries: T[], show: (full: string) => string = (full) => full) => {
    const n = await names(entries.map((e) => e.userId));
    return entries.map((e) => ({ ...e, name: n.has(e.userId) ? show(n.get(e.userId)!) : 'Deleted learner' }));
  };

  app.get('/api/v2/exams/:examId/leaderboard', async (req, reply) => {
    user(req);
    const { examId } = z.object({ examId: z.string().uuid() }).parse(req.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    reply.header('cache-control', 'private, max-age=5, stale-while-revalidate=15');
    try {
      // the cache is used only when it holds every ranked result; a missed write sends readers to Postgres, which
      // also refills the cache
      const top = await kv.zrevrange(`lb:exam:${examId}`, limit);
      const { rows: [n] } = await db.query<any>(`SELECT count(*)::int n FROM attempts WHERE exam_id = $1 AND is_ranked AND status = 'graded'`, [examId]);
      const size = top.length < limit ? top.length : await kv.zcard(`lb:exam:${examId}`);
      if (top.length && size === n.n) return { source: 'cache', entries: await named(top.map((t, i) => ({ rank: i + 1, userId: t.member, score: lbDecode(t.score) })), publicName) };
      if (size !== n.n) void refillBoard(examId).catch(() => {});
    } catch { /* fall through to Postgres */ }
    const { rows } = await db.query<any>(`SELECT user_id, score FROM attempts WHERE exam_id = $1 AND is_ranked AND status = 'graded'
      ORDER BY score DESC, graded_at LIMIT $2`, [examId, limit]);
    return { source: 'db', entries: await named(rows.map((r, i) => ({ rank: i + 1, userId: r.user_id, score: Number(r.score) })), publicName) };
  });

  /** Share-link landing data for a public exam. No sign-in; starting it needs a (guest) token and the normal attempt route. */
  app.get('/api/v2/public/exams/:slug', async (req, reply) => {
    const { slug } = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,80}$/) }).parse(req.params);
    const { rows: [e] } = await db.query<any>(`SELECT exam_id, slug, title, category_slug, institution_code, status, opens_at, closes_at, duration_sec,
        item_count, marks_per_correct, negative_mark, is_ranked,
        (SELECT count(*)::int FROM attempts a WHERE a.exam_id = p.exam_id AND a.status = 'graded') taken
      FROM exam_projection p WHERE slug = $1 AND is_public AND status <> 'cancelled'`, [slug]);
    if (!e) throw notFound('exam');
    reply.header('cache-control', 'public, max-age=30, stale-while-revalidate=120');
    const t = now();
    return { ...e, open: t >= new Date(e.opens_at) && t < new Date(e.closes_at), startPath: `/api/v2/exams/${e.exam_id}/attempts` };
  });

  /** v1 overall board: ranked exams only, prepRating = total*1.5 + average*5 + exams*20. Recomputed at most once a minute. */
  let overall: { at: number; limit: number; body: unknown } | null = null;
  app.get('/api/v2/leaderboard/overall', async (req, reply) => {
    user(req);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }).parse(req.query);
    reply.header('cache-control', 'private, max-age=15, stale-while-revalidate=45');
    if (overall && overall.limit >= limit && Date.now() - overall.at < 60_000) return { ...(overall.body as any), entries: (overall.body as any).entries.slice(0, limit) };
    let { rows } = await db.query<any>(`SELECT user_id, count(DISTINCT exam_id)::int exams, round(avg(score), 1) avg_score, round(sum(score), 1) total_score,
        round(coalesce(sum(correct_count) * 100.0 / nullif(sum(correct_count + wrong_count), 0), 0), 1) accuracy,
        round(sum(score) * 1.5 + avg(score) * 5 + count(DISTINCT exam_id) * 20)::int prep_rating
      FROM attempts WHERE is_ranked AND status = 'graded' GROUP BY user_id
      ORDER BY total_score DESC, accuracy DESC, prep_rating DESC LIMIT $1`, [Math.max(limit, 25)]);
    if (!rows.length) {
      ({ rows } = await db.query<any>(`SELECT user_id, count(*)::int exams, round(avg(correct_count), 1) avg_score, round(sum(correct_count), 1) total_score,
          round(coalesce(sum(correct_count) * 100.0 / nullif(sum(correct_count + wrong_count), 0), 0), 1) accuracy,
          round(sum(correct_count) * 1.5 + avg(correct_count) * 5 + count(*) * 10)::int prep_rating
        FROM practice_sessions WHERE status = 'graded' GROUP BY user_id
        ORDER BY prep_rating DESC, avg_score DESC, total_score DESC LIMIT $1`, [Math.max(limit, 25)]));
    }
    const entries = await named(rows.map((r, i) => ({ rank: i + 1, userId: r.user_id, exams: r.exams, avgScore: Number(r.avg_score),
      totalScore: Number(r.total_score), score: Number(r.total_score), accuracyPct: Number(r.accuracy), prepRating: r.prep_rating, prep_rating: r.prep_rating })), publicName);
    const body = { generatedAt: new Date().toISOString(), entries, rankings: entries };
    overall = { at: Date.now(), limit: Math.max(limit, 25), body };
    return { ...body, entries: entries.slice(0, limit), rankings: entries.slice(0, limit) };
  });

  app.post('/api/v2/question-reports', async (req, reply) => {
    const me = user(req); const b = z.object({ questionId: z.string().uuid(), version: z.number().int().min(1).optional(), examId: z.string().uuid().optional(),
      reason: z.enum(['wrong_key', 'typo', 'unclear', 'out_of_syllabus', 'duplicate', 'other']), note: z.string().max(1000).optional() }).parse(req.body);
    // the report is about the exact version the learner saw: given, or the current one
    const { rows: [v] } = await db.query<any>(`SELECT version FROM question_versions WHERE question_id = $1 AND ($2::int IS NULL OR version = $2)
      ORDER BY is_current DESC, version DESC LIMIT 1`, [b.questionId, b.version ?? null]);
    if (!v) throw notFound('question');
    const { rows } = await db.query(`INSERT INTO question_reports (user_id, question_id, version, exam_id, reason, note) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id, question_id, version) DO NOTHING RETURNING id`, [me.userId, b.questionId, v.version, b.examId ?? null, b.reason, b.note ?? null]);
    return reply.status(rows.length ? 201 : 200).send({ reported: true });
  });

  /** v1 analytics-submissions: my graded exams with rank among ranked candidates, plus totals and a trend. */
  app.get('/api/v2/me/analytics/submissions', async (req) => {
    const me = user(req);
    const { rows } = await db.query<any>(`WITH mine AS (
        SELECT a.id, a.exam_id, a.is_ranked, a.score, a.correct_count, a.wrong_count, a.skipped_count, a.started_at, a.submitted_at, a.graded_at
        FROM attempts a WHERE a.user_id = $1 AND a.status = 'graded' ORDER BY a.graded_at DESC LIMIT 100),
      ranks AS (
        SELECT r.id, rank() OVER (PARTITION BY r.exam_id ORDER BY r.score DESC)::int rnk, count(*) OVER (PARTITION BY r.exam_id)::int candidates
        FROM attempts r WHERE r.is_ranked AND r.status = 'graded' AND r.exam_id IN (SELECT exam_id FROM mine))
      SELECT m.*, p.title, p.slug, p.category_slug, p.institution_code, p.item_count, p.marks_per_correct, p.negative_mark,
        CASE WHEN m.is_ranked THEN k.rnk END rank, CASE WHEN m.is_ranked THEN k.candidates END candidates
      FROM mine m JOIN exam_projection p ON p.exam_id = m.exam_id LEFT JOIN ranks k ON k.id = m.id ORDER BY m.graded_at DESC`, [me.userId]);
    const items = rows.map((r) => {
      const max = Number(r.item_count) * Number(r.marks_per_correct);
      return { attemptId: r.id, examId: r.exam_id, title: r.title, slug: r.slug, category: r.category_slug, institutionCode: r.institution_code,
        ranked: r.is_ranked, score: Number(r.score), maxScore: max, percent: max ? Math.round((Number(r.score) / max) * 1000) / 10 : null,
        correct: r.correct_count, wrong: r.wrong_count, skipped: r.skipped_count, rank: r.rank ?? null, candidates: r.candidates ?? null,
        percentile: r.rank && r.candidates > 1 ? Math.round((1 - (r.rank - 1) / (r.candidates - 1)) * 1000) / 10 : null,
        timeTakenSec: r.submitted_at ? Math.round((new Date(r.submitted_at).getTime() - new Date(r.started_at).getTime()) / 1000) : null,
        gradedAt: r.graded_at };
    });
    const pct = items.map((i) => i.percent).filter((x): x is number => x != null);
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
    const sum = (k: 'correct' | 'wrong' | 'skipped') => items.reduce((a, i) => a + (i[k] ?? 0), 0);
    return { items, totals: { exams: items.length, correct: sum('correct'), wrong: sum('wrong'), skipped: sum('skipped'),
      averagePercent: avg(pct), bestPercent: pct.length ? Math.max(...pct) : null },
      trend: { last5: avg(pct.slice(0, 5)), previous5: avg(pct.slice(5, 10)) } };
  });

  // ---------- staff: learner question reports ----------
  app.get('/api/v2/management/question-reports', async (req) => {
    requirePermission(req, ['questions', 'support'], 'content_lead', 'reviewer', 'admin');
    const f = z.object({ status: z.enum(['open', 'accepted', 'rejected', 'all']).default('open'), reason: z.string().max(40).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    // grouped per question: ten learners flagging one wrong key is one job, ordered by how many flagged it
    const { rows } = await db.query(`SELECT r.question_id, b.stem, array_agg(DISTINCT r.version) versions, count(*)::int reports, array_agg(DISTINCT r.reason) reasons,
        min(r.created_at) first_at, max(r.created_at) last_at,
        json_agg(json_build_object('id', r.id, 'reason', r.reason, 'note', r.note, 'examId', r.exam_id, 'status', r.status, 'at', r.created_at)
          ORDER BY r.created_at DESC) items
      FROM question_reports r LEFT JOIN question_versions b ON b.question_id = r.question_id AND b.version = (SELECT max(version) FROM question_reports x WHERE x.question_id = r.question_id)
      WHERE ($1 = 'all' OR r.status = $1) AND ($2::text IS NULL OR r.reason = $2)
      GROUP BY r.question_id, b.stem ORDER BY count(*) DESC, max(r.created_at) DESC LIMIT $3`, [f.status, f.reason ?? null, f.limit]);
    return { items: rows };
  });

  /** Resolve every open report on a question at once (accepted = the learners were right). */
  app.post('/api/v2/management/question-reports/:questionId/resolve', async (req) => {
    const me = requirePermission(req, ['questions', 'support'], 'content_lead', 'reviewer', 'admin');
    const { questionId } = z.object({ questionId: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['accepted', 'rejected']), resolution: z.string().trim().min(3).max(1000) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows } = await q.query(`UPDATE question_reports SET status = $2, resolution = $3, resolved_by = $4, resolved_at = $5
        WHERE question_id = $1 AND status = 'open' RETURNING id`, [questionId, b.status, b.resolution, me.userId, now()]);
      if (!rows.length) throw notFound('open reports for this question');
      await audit(q, 'assessment', me.userId, 'question_report.resolve', 'question', questionId, { after: { status: b.status, resolution: b.resolution, reports: rows.length } });
      return { questionId, status: b.status, resolved: rows.length };
    });
  });

  /** Results export. Names come from the learner_names projection; guests and practice runs are excluded from ranks. */
  /** Live numbers for one exam: how many started, are still writing, submitted and graded, and the score spread. */
  /** Attempt counts for the admin home. */
  app.get('/api/v2/management/assessment-stats', async (req) => {
    requirePermission(req, 'stats', 'content_lead', 'admin', 'support', 'analyst');
    const { rows: [s] } = await db.query<any>(`SELECT count(*) FILTER (WHERE status IN ('submitted', 'graded'))::int submissions,
        count(*) FILTER (WHERE status IN ('submitted', 'graded') AND submitted_at > $1::timestamptz - interval '7 days')::int submissions_7d,
        count(*) FILTER (WHERE status = 'in_progress' AND deadline_at > $1)::int writing_now,
        count(DISTINCT user_id) FILTER (WHERE started_at > $1::timestamptz - interval '7 days')::int learners_7d FROM attempts`, [new Date()]);
    return s;
  });

  app.get('/api/v2/management/exams/:examId/telemetry', async (req) => {
    requirePermission(req, ['exams', 'stats'], 'content_lead', 'admin', 'analyst', 'support');
    const { examId } = z.object({ examId: z.string().uuid() }).parse(req.params);
    const { rows: [ex] } = await db.query<any>(`SELECT exam_id, version, title, status, opens_at, closes_at, is_ranked FROM exam_projection WHERE exam_id = $1`, [examId]);
    if (!ex) throw notFound('exam');
    const { rows: [t] } = await db.query<any>(`SELECT count(*)::int started,
        count(*) FILTER (WHERE status = 'in_progress' AND deadline_at > $2)::int writing,
        count(*) FILTER (WHERE status IN ('submitted', 'graded'))::int submitted, count(*) FILTER (WHERE status = 'graded')::int graded,
        count(DISTINCT user_id)::int learners, round(avg(score) FILTER (WHERE status = 'graded'), 2) avg_score,
        max(score) FILTER (WHERE status = 'graded') top_score, min(score) FILTER (WHERE status = 'graded') low_score,
        (SELECT count(*)::int FROM attempt_integrity_signals s JOIN attempts a2 ON a2.id = s.attempt_id WHERE a2.exam_id = $1) integrity_signals
      FROM attempts WHERE exam_id = $1`, [examId, now()]);
    // best graded attempt per learner, fastest first on a tie; the spread in ten bands of the top score
    const { rows: best } = await db.query<any>(`SELECT DISTINCT ON (user_id) user_id, score, extract(epoch FROM submitted_at - started_at)::int secs
      FROM attempts WHERE exam_id = $1 AND status = 'graded' ORDER BY user_id, score DESC, submitted_at - started_at`, [examId]);
    best.sort((a, b) => Number(b.score) - Number(a.score) || a.secs - b.secs);
    const leaderboard = await named(best.slice(0, 50).map((r, i) => ({ rank: i + 1, userId: r.user_id as string, score: Number(r.score), timeTakenSec: r.secs as number })));
    const scores = best.map((r) => Number(r.score)).sort((a, b) => a - b);
    const median = scores.length ? (scores.length % 2 ? scores[(scores.length - 1) / 2]! : (scores[scores.length / 2 - 1]! + scores[scores.length / 2]!) / 2) : null;
    const low = scores.length ? Math.min(0, ...scores) : 0;
    const top = scores.length ? Math.max(...scores, low + 1) : 0; const band = (top - low) / 10;
    const distribution = scores.length ? Array.from({ length: 10 }, (_, i) => {
      const lo = low + i * band, hi = low + (i + 1) * band;
      return { label: `${Math.round(lo)}–${Math.round(hi)}`,
        count: scores.filter((x) => (i === 9 ? x >= lo : x >= lo && x < hi)).length };
    }) : [];
    const avgSecs = best.length ? Math.round(best.reduce((n, r) => n + r.secs, 0) / best.length) : null;
    return { exam: ex, telemetry: { ...t, median_score: median, avg_time_sec: avgSecs }, leaderboard, distribution, generatedAt: now().toISOString() };
  });

  /** A learner's exam attempts for support (newest first). Audited, like every look at one learner. */
  app.get('/api/v2/management/learners/:userId/attempts', async (req) => {
    const me = requirePermission(req, 'learners', 'support', 'admin');
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const { rows } = await db.query(`SELECT a.id, a.exam_id, e.title exam_title, a.status, a.is_ranked, a.score, a.correct_count, a.wrong_count, a.skipped_count,
        a.started_at, a.submitted_at, a.graded_at FROM attempts a LEFT JOIN exam_projection e ON e.exam_id = a.exam_id
      WHERE a.user_id = $1 ORDER BY a.started_at DESC LIMIT 100`, [userId]);
    await db.tx((q) => audit(q, 'assessment', me.userId, 'learner.attempts_view', 'user', userId, { after: { rows: rows.length } }));
    return { attempts: rows };
  });

  app.get('/api/v2/management/exams/:examId/export.csv', async (req, reply) => {
    const me = requirePermission(req, ['exams', 'stats'], 'content_lead', 'admin', 'analyst');
    const { examId } = z.object({ examId: z.string().uuid() }).parse(req.params);
    const { rows: [ex] } = await db.query<any>(`SELECT slug FROM exam_projection WHERE exam_id = $1`, [examId]);
    if (!ex) throw notFound('exam');
    const { rows } = await db.query<any>(`SELECT a.user_id, n.display_name, a.is_ranked, a.status, a.score, a.correct_count, a.wrong_count, a.skipped_count,
        a.started_at, a.submitted_at, a.graded_at,
        (SELECT count(*)::int FROM attempt_integrity_signals s WHERE s.attempt_id = a.id) integrity_signals
      FROM attempts a LEFT JOIN learner_names n ON n.user_id = a.user_id WHERE a.exam_id = $1
      ORDER BY a.is_ranked DESC, a.score DESC NULLS LAST, a.graded_at`, [examId]);
    const cell = (v: unknown) => { if (v == null) return ''; let s = v instanceof Date ? v.toISOString() : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;                    // no formula injection when opened in Excel
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    let rank = 0;
    const lines = [['rank', 'user_id', 'name', 'ranked', 'status', 'score', 'correct', 'wrong', 'skipped', 'started_at', 'submitted_at', 'graded_at', 'integrity_signals'].join(',')];
    for (const r of rows) lines.push([r.is_ranked && r.status === 'graded' ? ++rank : '', r.user_id, r.display_name ?? 'Deleted learner', r.is_ranked, r.status,
      r.score, r.correct_count, r.wrong_count, r.skipped_count, r.started_at, r.submitted_at, r.graded_at, r.integrity_signals].map(cell).join(','));
    await db.tx((q) => audit(q, 'assessment', me.userId, 'exam.export', 'exam', examId, { after: { rows: rows.length } }));
    reply.header('content-type', 'text/csv; charset=utf-8').header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename="${ex.slug}-results.csv"`);
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  });

  app.post('/api/v2/attempts/:id/integrity', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ kind: z.enum(['app_background', 'screen_capture', 'clock_skew', 'rapid_answers', 'multi_device']), detail: z.record(z.unknown()).default({}) }).parse(req.body);
    await ownedOpenAttempt(id, me.userId);
    await db.query(`INSERT INTO attempt_integrity_signals (attempt_id, user_id, kind, detail) VALUES ($1,$2,$3,$4)`, [id, me.userId, b.kind, JSON.stringify(b.detail)]);
    return reply.status(204).send();
  });

  return { app, papers, sendMaps: start.sendMaps, refreshPools: async () => { const out = await bank.refresh(); papers.forgetPools(); start.forgetPools(); return out; }, workOnce, sweepOnce, gradeAttempt, onEvent, recover: () => kv.recover(GRADE_QUEUE) };
}

