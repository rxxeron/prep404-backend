// Printable OMR packs (ported from v1): a learner prints a closed exam as a paper set with a QR code, fills the bubble
// sheet offline, then scans or types the answers. Unlike v1 the answer key never goes to the phone: grading is here.
// Only fixed exams whose window has closed can be printed, so a pack can never leak a live paper.
import { randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../packages/platform/src/db.ts';
import { user, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LETTERS = 'ABCDEF';
export const newPackCode = () => 'P404-' + Array.from(randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');
/** Accepts "P404-XXXXXX", "prep404://omr/P404-XXXXXX" or a URL ending in /omr/P404-XXXXXX. */
export function normalizePackCode(raw: string) {
  const t = raw.trim(); const m = t.match(/(?:prep404:\/\/omr\/|\/omr\/)([A-Za-z0-9-]+)/i);
  return (m ? m[1] : t).toUpperCase();
}
const shuffled = (n: number) => { const a = Array.from({ length: n }, (_, i) => i + 1);
  for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export function omr(app: FastifyInstance, deps: { db: Db; now: () => Date }) {
  const { db, now } = deps;
  const opts = (o: any) => (typeof o === 'string' ? JSON.parse(o) : o) as { pos: number; body: string }[];

  async function packFor(code: string, userId: string) {
    const { rows: [p] } = await db.query<any>(`SELECT p.*, (SELECT count(*)::int FROM omr_pack_items i WHERE i.pack_id = p.id) total
      FROM omr_packs p WHERE code = $1 AND user_id = $2`, [normalizePackCode(code), userId]);
    if (!p) throw notFound('OMR pack');                                     // other learners' packs look the same as missing ones
    return p;
  }
  /** The pack's items with their exact versions; the key is derived here and never sent to the phone. */
  async function packItems(packId: string) {
    const { rows } = await db.query<any>(`SELECT i.number, i.option_order, v.stem, v.options, v.correct_option FROM omr_pack_items i
      JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE i.pack_id = $1 ORDER BY i.number`, [packId]);
    return rows.map((r) => ({ ...r, letter: LETTERS[r.option_order.indexOf(r.correct_option)] }));
  }
  async function printable(p: any) {
    return (await packItems(p.id)).map((q) => { const o = opts(q.options);
      return { number: q.number, stem: q.stem, options: q.option_order.map((pos: number, k: number) => ({ letter: LETTERS[k], body: o.find((x) => x.pos === pos)!.body })) }; });
  }
  const summary = (p: any) => ({ code: p.code, qrPayload: `prep404://omr/${p.code}`, title: p.title, setLabel: p.set_label, examId: p.exam_id,
    durationMinutes: Math.round(p.duration_sec / 60), marksPerCorrect: Number(p.marks_per_correct), negativeMark: Number(p.negative_mark),
    totalQuestions: p.total, createdAt: p.created_at });

  app.post('/api/v2/omr-packs/generate', async (req, reply) => {
    const me = user(req);
    const b = z.object({ examId: z.string().uuid(), setLabel: z.string().trim().min(1).max(16).default('SET-A'), shuffleOptions: z.boolean().default(false) }).parse(req.body);
    for (let tries = 0; ; tries++) {
      try {
        const p = await db.tx(async (q) => {
          // eligibility, the quota and the items are read in one transaction: the projection row is held, so a
          // reschedule can't swap in a newly open version between the close check and the item read
          const { rows: [ex] } = await q.query<any>(`SELECT title, version, closes_at, duration_sec, marks_per_correct, negative_mark, dynamic_sections, status
            FROM exam_projection WHERE exam_id = $1 FOR SHARE`, [b.examId]);
          if (!ex || ex.status === 'cancelled') throw notFound('exam');
          if (ex.dynamic_sections) throw new AppError(400, 'dynamic_exam', 'this exam gives each learner a different paper, so it cannot be printed');
          if (now() < new Date(ex.closes_at)) throw conflict('exam_open', 'you can print this exam after it closes');
          await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`omr:${me.userId}`]);    // one pack at a time per learner
          const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM omr_packs WHERE user_id = $1 AND created_at > $2`, [me.userId, new Date(now().getTime() - 86_400_000)]);
          if (n.n >= 20) throw new AppError(429, 'too_many_packs', 'you can print 20 packs a day');
          const { rows: items } = await q.query<any>(`SELECT ei.question_id, ei.version, v.options FROM exam_items ei
            JOIN question_versions v ON v.question_id = ei.question_id AND v.version = ei.version
            WHERE ei.exam_id = $1 AND ei.exam_version = $2 ORDER BY ei.position`, [b.examId, ex.version]);
          const orders = items.map((i) => (b.shuffleOptions ? shuffled(opts(i.options).length) : opts(i.options).map((o) => o.pos)));
          const { rows: [p] } = await q.query<any>(`INSERT INTO omr_packs (code, exam_id, user_id, title, set_label, marks_per_correct, negative_mark, duration_sec)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [newPackCode(), b.examId, me.userId, ex.title, b.setLabel, ex.marks_per_correct, ex.negative_mark, ex.duration_sec]);
          for (const [k, i] of items.entries())
            await q.query(`INSERT INTO omr_pack_items VALUES ($1,$2,$3,$4,$5)`, [p.id, k + 1, i.question_id, i.version, orders[k]]);
          return { ...p, total: items.length };
        });
        return reply.status(201).send({ ...summary(p), questions: await printable(p) });
      } catch (e: any) { if (e.code !== '23505' || tries >= 4) throw e; }       // code collision: retry with a new code
    }
  });

  app.get('/api/v2/omr-packs/my-history', async (req) => {
    const me = user(req);
    const { rows } = await db.query<any>(`SELECT p.*, (SELECT count(*)::int FROM omr_pack_items i WHERE i.pack_id = p.id) total, (SELECT row_to_json(a) FROM (SELECT score, correct_count, wrong_count, skipped_count, created_at FROM omr_attempts
        WHERE pack_id = p.id ORDER BY created_at DESC LIMIT 1) a) last_attempt FROM omr_packs p WHERE p.user_id = $1 ORDER BY p.created_at DESC LIMIT 50`, [me.userId]);
    return { items: rows.map((p) => ({ ...summary(p), lastAttempt: p.last_attempt })) };
  });

  app.get('/api/v2/omr-packs/:code', async (req) => {
    const me = user(req); const p = await packFor((req.params as any).code, me.userId);
    const { rows: attempts } = await db.query(`SELECT id, score, correct_count, wrong_count, skipped_count, time_spent_min, created_at FROM omr_attempts
      WHERE pack_id = $1 ORDER BY created_at DESC LIMIT 20`, [p.id]);
    return { ...summary(p), questions: await printable(p), attempts };
  });

  app.post('/api/v2/omr-packs/:code/attempts', async (req, reply) => {
    const me = user(req); const p = await packFor((req.params as any).code, me.userId);
    // question numbers are canonical ("1", not "001") so every answer lands on the question it names
    const b = z.object({ answers: z.record(z.string().regex(/^[1-9]\d{0,2}$/), z.string().trim().toUpperCase().regex(/^[A-F]?$/)),
      timeSpentMinutes: z.number().int().min(0).max(600).optional(), notes: z.string().trim().max(500).optional() }).parse(req.body);
    const key = (await packItems(p.id)).map((i) => i.letter); const total = key.length;
    const outside = Object.keys(b.answers).filter((k) => Number(k) > total);
    if (outside.length) throw new AppError(400, 'bad_question_number', `this pack has ${total} questions`);
    const answers = Array.from({ length: total }, (_, i) => b.answers[String(i + 1)] ?? '');
    let correct = 0, wrong = 0;
    answers.forEach((a, i) => { if (a) (a === key[i] ? correct++ : wrong++); });
    const score = Math.round(correct * Number(p.marks_per_correct) * 100 - wrong * Number(p.negative_mark) * 100) / 100;
    const { rows: [a] } = await db.query<any>(`INSERT INTO omr_attempts (pack_id, user_id, answers, correct_count, wrong_count, skipped_count, score, time_spent_min, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, created_at`, [p.id, me.userId, answers, correct, wrong, total - correct - wrong, score, b.timeSpentMinutes ?? null, b.notes ?? null]);
    return reply.status(201).send({ attemptId: a.id, score, correct, wrong, skipped: total - correct - wrong, totalQuestions: total,
      accuracyPercent: correct + wrong ? Math.round((correct / (correct + wrong)) * 1000) / 10 : 0,
      review: answers.map((chosen, i) => ({ number: i + 1, chosen: chosen || null, correct: key[i] })) });
  });
}
