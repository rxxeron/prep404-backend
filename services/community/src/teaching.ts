// Teachers and mentors: educators apply, staff approve. Approved teachers run classes that students join with a code,
// and set assignments (an exam, or practice on chosen topics). Results come from attempt.graded / practice.graded.
// Privacy (learners are often minors): a teacher sees a student only while the student is an active member, and only
// that class's assignment results, which the student agreed to share when joining. Leaving deletes them.
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import { user, requirePermission, notFound, conflict, forbidden, AppError, type Principal } from '../../../packages/platform/src/http.ts';
import { ExamPublished, ExamCancelled, AttemptGraded, PracticeGraded } from '../../../packages/platform/src/contracts.ts';
import { canMentor, canTeach } from '../../../packages/platform/src/access.ts';
import type { settingsStore } from '../../../packages/platform/src/settings.ts';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const newJoinCode = () => Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const TRACKS = ['engineering', 'medical', 'du_science', 'du_business', 'du_arts', 'private_university', 'hsc'] as const;
const MENTOR_STAFF = ['question_setter', 'reviewer', 'content_lead', 'admin', 'support'] as const;
const DECIDERS = ['admin', 'support'] as const;
const Id = z.object({ id: z.string().uuid() });

const EXAM_MATCH = "a.kind = 'exam' AND a.exam_id = $3";
const PRACTICE_MATCH = "a.kind = 'topic_practice' AND $3::uuid IS NULL";

type Settings = ReturnType<typeof settingsStore>;

/** The teacher's own, not archived class (locked for the rest of the transaction when `q` is one). */
async function ownClass(q: Queryable, classId: string, teacherId: string, lock = false) {
  const { rows: [c] } = await q.query<any>(`SELECT * FROM classes WHERE id = $1 AND teacher_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [classId, teacherId]);
  if (!c) throw notFound('class');
  return c;
}

/** Ends an active membership and deletes that class's results for the student. */
async function endMembership(q: Queryable, classId: string, learnerId: string, status: 'left' | 'removed') {
  const { rows: [m] } = await q.query(`UPDATE class_members SET status = $3, ended_at = now() WHERE class_id = $1 AND learner_id = $2 AND status = 'active' RETURNING 1`,
    [classId, learnerId, status]);
  if (!m) return false;
  await q.query(`DELETE FROM assignment_results r USING assignments a WHERE a.id = r.assignment_id AND a.class_id = $1 AND r.learner_id = $2`, [classId, learnerId]);
  return true;
}

async function onExam(q: Queryable, topic: 'published' | 'cancelled', payload: unknown) {
  if (topic === 'published') {
    const p = ExamPublished.parse(payload);
    await q.query(`INSERT INTO exam_refs (exam_id, version, title, opens_at, closes_at) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version, title = EXCLUDED.title, opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at
      WHERE exam_refs.version < EXCLUDED.version AND NOT exam_refs.is_cancelled`, [p.examId, p.version, p.title, p.opensAt, p.closesAt]);
  } else {
    const p = ExamCancelled.parse(payload);
    await q.query(`INSERT INTO exam_refs (exam_id, version, title, opens_at, closes_at, is_cancelled)
        VALUES ($1, 0, '', now(), now(), true)
      ON CONFLICT (exam_id) DO UPDATE SET is_cancelled = true`, [p.examId]);
    await q.query(`UPDATE assignments SET cancelled_at = now() WHERE exam_id = $1 AND cancelled_at IS NULL`, [p.examId]);
  }
}

/** Adds one graded attempt / practice session to the learner's open assignments. Each source counts once. */
async function onGraded(q: Queryable, kind: 'exam' | 'practice', payload: unknown) {
  const p = kind === 'exam' ? AttemptGraded.parse(payload) : PracticeGraded.parse(payload);
  const sourceId = 'attemptId' in p ? p.attemptId : p.sessionId;
  const { rows } = await q.query<any>(`SELECT a.id, a.kind, a.exam_id, a.topic_ids, a.question_target FROM assignments a
    JOIN class_members m ON m.class_id = a.class_id AND m.learner_id = $1 AND m.status = 'active'
    WHERE a.cancelled_at IS NULL
      AND (${kind === 'exam' ? `$2::timestamptz IS NOT NULL AND a.kind = 'exam' AND a.exam_id = $3` : `a.kind = 'topic_practice' AND $3::uuid IS NULL AND $2::timestamptz BETWEEN a.opens_at AND a.due_at`})
    FOR SHARE OF m`,
    [p.userId, p.gradedAt, 'examId' in p ? p.examId : null]);
  for (const a of rows) {
    let answered: number, correct: number, score: number | null = null;
    if (a.kind === 'exam') {
      const e = p as z.infer<typeof AttemptGraded>; answered = e.correct + e.wrong; correct = e.correct; score = e.score;
    } else {
      const items = p.items.filter((i) => a.topic_ids.includes(i.topicId) && i.chosen > 0);
      answered = items.length; correct = items.filter((i) => i.chosen === i.correctOption).length;
      if (!answered) continue;
    }
    // exam: the first attempt is the result. practice: adds up until the target is reached.
    await q.query(`INSERT INTO assignment_results AS r (assignment_id, learner_id, answered, correct, score, duration_ms, source_ids, completed_at)
        VALUES ($1, $2, $3::int, $4::int, $5::numeric, $6::bigint, ARRAY[$7::uuid], CASE WHEN $8::boolean OR $3::int >= $9::int THEN $10::timestamptz END)
      ON CONFLICT (assignment_id, learner_id) DO UPDATE SET answered = r.answered + EXCLUDED.answered, correct = r.correct + EXCLUDED.correct,
        duration_ms = r.duration_ms + EXCLUDED.duration_ms, source_ids = r.source_ids || EXCLUDED.source_ids, updated_at = now(),
        completed_at = coalesce(r.completed_at, CASE WHEN r.answered + EXCLUDED.answered >= $9::int THEN $10::timestamptz END)
      WHERE NOT ($7::uuid = ANY (r.source_ids)) AND NOT $8 AND r.completed_at IS NULL`,
      [a.id, p.userId, answered, correct, score, p.durationMs, sourceId, a.kind === 'exam', a.question_target ?? 0, p.gradedAt]);
  }
}

/** Questions a mentor had taken go back to the open queue. */
const releaseClaims = (q: Queryable, mentorId: string) =>
  q.query(`UPDATE mentor_requests SET mentor_id = NULL, status = 'open', updated_at = now() WHERE mentor_id = $1 AND status = 'claimed'`, [mentorId]);

/** The part of staff.role_changed that is present when portals were chosen. */
export const PortalsChanged = z.object({ version: z.number().int(), teacher: z.boolean(), mentor: z.boolean(),
  displayName: z.string().nullable(), by: z.string().uuid() });

async function onUserDeleted(q: Queryable, userId: string) {
  await q.query(`DELETE FROM assignment_results WHERE learner_id = $1`, [userId]);
  await q.query(`DELETE FROM class_members WHERE learner_id = $1`, [userId]);
  // a deleted teacher's classes go with them: their students' results in those classes are deleted too
  await q.query(`DELETE FROM assignment_results r USING assignments a, classes c WHERE a.id = r.assignment_id AND c.id = a.class_id AND c.teacher_id = $1`, [userId]);
  await q.query(`DELETE FROM assignments a USING classes c WHERE c.id = a.class_id AND c.teacher_id = $1`, [userId]);
  await q.query(`DELETE FROM class_members m USING classes c WHERE c.id = m.class_id AND c.teacher_id = $1`, [userId]);
  await q.query(`DELETE FROM classes WHERE teacher_id = $1`, [userId]);
  await q.query(`UPDATE mentor_requests SET mentor_id = NULL, status = CASE WHEN status = 'claimed' THEN 'open' ELSE status END WHERE mentor_id = $1`, [userId]);
  await q.query(`DELETE FROM educators WHERE user_id = $1`, [userId]);
}
export function teaching(app: FastifyInstance, db: Db, cfg: Settings, now: () => Date) {
  const approved = async (q: Queryable, userId: string, role: 'teacher' | 'mentor') =>
    (await q.query(`SELECT 1 FROM educators WHERE user_id = $1 AND role = $2 AND status = 'approved'`, [userId, role])).rows.length > 0;

  async function teacher(req: FastifyRequest): Promise<Principal> {
    const me = user(req);
    if (me.access) { if (canTeach(me.access)) return me; throw forbidden('your access does not include Classes; ask your admin'); }
    if (me.staffRole === 'super_admin' || me.staffRole === 'admin' || me.staffPermissions?.includes('classrooms')) return me;
    if (me.isGuest || !(await approved(db, me.userId, 'teacher'))) throw forbidden('an approved teacher account is required');
    return me;
  }

  // ---------------- applying and approval ----------------
  app.post('/api/v2/educators/apply', async (req, reply) => {
    const me = user(req);
    if (me.isGuest) throw forbidden('sign in with an email or phone first');
    const b = z.object({
      role: z.enum(['teacher', 'mentor']), displayName: z.string().trim().min(2).max(80), institution: z.string().trim().max(120).optional(),
      subjects: z.array(z.string().trim().min(1).max(60)).max(12).default([]), languages: z.array(z.enum(['bn', 'en'])).min(1).max(2).default(['bn']),
      bio: z.string().trim().max(1000).optional(),
    }).parse(req.body);
    const status = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('community:user:' || $1))`, [me.userId]);
      const { rows: del } = await q.query(`SELECT 1 FROM deleted_learners WHERE user_id = $1`, [me.userId]);
      if (del.length) throw notFound('account');
      const { rows: [r] } = await q.query<any>(`INSERT INTO educators (user_id, role, display_name, institution, subjects, languages, bio)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (user_id, role) DO UPDATE SET display_name = EXCLUDED.display_name, institution = EXCLUDED.institution, subjects = EXCLUDED.subjects,
          languages = EXCLUDED.languages, bio = EXCLUDED.bio, status = 'pending', applied_at = now(), decided_by = NULL, decided_at = NULL, decision_reason = NULL
          WHERE educators.status = 'rejected'
        RETURNING status`, [me.userId, b.role, b.displayName, b.institution ?? null, [...new Set(b.subjects)], [...new Set(b.languages)], b.bio ?? null]);
      if (!r) throw conflict('already_applied', 'you already applied for this role, or were suspended');
      return r.status as string;
    });
    return reply.status(201).send({ role: b.role, status });
  });
  app.get('/api/v2/educators/me', async (req) => {
    const me = user(req);
    const { rows } = await db.query<any>(`SELECT role, status, display_name, institution, subjects, languages, bio, applied_at, decided_at, decision_reason
      FROM educators WHERE user_id = $1 ORDER BY role`, [me.userId]);
    if (me.staffRole === 'super_admin') {
      const existing = new Set(rows.map((r: any) => String(r.role)));
      const ts = now().toISOString();
      for (const role of ['mentor', 'teacher'] as const) {
        if (!existing.has(role)) {
          rows.push({
            role,
            status: 'approved',
            display_name: 'Prep404 Super Admin',
            institution: 'Prep404',
            subjects: [],
            languages: ['bn', 'en'],
            bio: null,
            applied_at: ts,
            decided_at: ts,
            decision_reason: 'super_admin universal portal access',
          });
        }
      }
      rows.sort((a: any, b: any) => String(a.role).localeCompare(String(b.role)));
    }
    return { roles: rows };
  });
  /** An educator changes their own name, institution or bio after applying (approved or pending; not when suspended or rejected). */
  const EducatorEdit = z.object({ displayName: z.string().trim().min(2).max(80).optional(), institution: z.string().trim().max(120).nullable().optional(),
    bio: z.string().trim().max(1000).nullable().optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
  const editEducator = async (actorId: string, userId: string, role: 'teacher' | 'mentor', b: z.infer<typeof EducatorEdit>, statuses: string[]) =>
    db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT status, display_name, institution, bio FROM educators WHERE user_id = $1 AND role = $2 FOR UPDATE`, [userId, role]);
      if (!before) throw notFound(`${role} record`);
      if (!statuses.includes(before.status)) throw conflict('not_editable', `a ${before.status} ${role} record cannot be changed`);
      const { rows: [r] } = await q.query<any>(`UPDATE educators SET display_name = coalesce($3, display_name),
          institution = CASE WHEN $4::boolean THEN $5 ELSE institution END, bio = CASE WHEN $6::boolean THEN $7 ELSE bio END
        WHERE user_id = $1 AND role = $2 RETURNING role, status, display_name, institution, bio`,
        [userId, role, b.displayName ?? null, b.institution !== undefined, b.institution ?? null, b.bio !== undefined, b.bio ?? null]);
      await audit(q, 'community', actorId, 'educator.edit', `educator:${role}`, userId,
        { before: { display_name: before.display_name, institution: before.institution, bio: before.bio }, after: { display_name: r.display_name, institution: r.institution, bio: r.bio } });
      return r;
    });
  app.patch('/api/v2/educators/me/:role', async (req) => {
    const me = user(req);
    if (me.isGuest) throw forbidden('sign in with an email or phone first');
    const { role } = z.object({ role: z.enum(['teacher', 'mentor']) }).parse(req.params);
    return editEducator(me.userId, me.userId, role, EducatorEdit.parse(req.body), ['approved', 'pending']);
  });
  app.patch('/api/v2/management/educators/:userId/:role', async (req) => {
    const me = requirePermission(req, 'support', ...DECIDERS);
    const p = z.object({ userId: z.string().uuid(), role: z.enum(['teacher', 'mentor']) }).parse(req.params);
    return editEducator(me.userId, p.userId, p.role, EducatorEdit.parse(req.body), ['approved', 'pending', 'suspended']);
  });
  app.get('/api/v2/management/educators', async (req) => {
    requirePermission(req, 'support', ...DECIDERS);
    const f = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).default('pending'), role: z.enum(['teacher', 'mentor']).optional() }).parse(req.query);
    const { rows } = await db.query(`SELECT user_id, role, status, display_name, institution, subjects, languages, bio, applied_at, decided_by, decided_at, decision_reason
      FROM educators WHERE status = $1 AND ($2::text IS NULL OR role = $2) ORDER BY applied_at LIMIT 200`, [f.status, f.role ?? null]);
    return { items: rows };
  });
  app.post('/api/v2/management/educators/:userId/:role/decide', async (req) => {
    const me = requirePermission(req, 'support', ...DECIDERS);
    const p = z.object({ userId: z.string().uuid(), role: z.enum(['teacher', 'mentor']) }).parse(req.params);
    const b = z.object({ status: z.enum(['approved', 'rejected', 'suspended']), reason: z.string().trim().max(500).optional() }).parse(req.body);
    if (b.status !== 'approved' && !b.reason) throw new AppError(400, 'reason_required', 'say why, so the applicant can be told');
    if (p.userId === me.userId) throw forbidden('you cannot decide your own application');
    return db.tx(async (q) => {
      // allowed moves: pending → any; approved ↔ suspended; rejected stays until they apply again
      const { rows: [r] } = await q.query<any>(`UPDATE educators SET status = $3, decided_by = $4, decided_at = now(), decision_reason = $5
        WHERE user_id = $1 AND role = $2 AND (status = 'pending' OR (status = 'approved' AND $3 = 'suspended') OR (status = 'suspended' AND $3 = 'approved'))
        RETURNING status`, [p.userId, p.role, b.status, me.userId, b.reason ?? null]);
      if (!r) throw conflict('bad_transition', 'not pending, or that change is not allowed');
      if (p.role === 'mentor' && b.status === 'suspended') await releaseClaims(q, p.userId);
      await audit(q, 'community', me.userId, `educator.${b.status}`, `educator:${p.role}`, p.userId, { after: { status: b.status, reason: b.reason ?? null } });
      return { status: r.status };
    });
  });

  // ---------------- teacher: classes ----------------
  app.post('/api/v2/teaching/classes', async (req, reply) => {
    const me = await teacher(req);
    const b = z.object({ name: z.string().trim().min(2).max(80), subject: z.string().trim().max(60).optional(), track: z.enum(TRACKS).optional() }).parse(req.body);
    const max = await cfg.get('teaching.max_classes_per_teacher');
    const out = await db.tx(async (q) => {
      if (me.staffRole === 'super_admin' || me.staffRole === 'admin' || me.staffPermissions?.includes('classrooms')) {
        await q.query(
          `INSERT INTO educators (user_id, role, status, display_name, institution, subjects, languages, decided_at, decision_reason)
           VALUES ($1, 'teacher', 'approved', 'Prep404 Admin', 'Prep404', '{}', ARRAY['bn','en'], now(), 'staff auto-provisioned')
           ON CONFLICT (user_id, role) DO UPDATE SET status = 'approved' WHERE educators.status <> 'approved'`,
          [me.userId],
        );
      }
      await q.query(`SELECT 1 FROM educators WHERE user_id = $1 AND role = 'teacher' FOR UPDATE`, [me.userId]);  // one teacher's creates in turn
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM classes WHERE teacher_id = $1 AND NOT is_archived`, [me.userId]);
      if (n.n >= max) throw conflict('class_limit', `you can run ${max} classes; archive one first`);
      for (let i = 0; i < 5; i++) {
        const code = newJoinCode();
        const { rows: [c] } = await q.query<any>(`INSERT INTO classes (teacher_id, name, subject, track, join_code) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (join_code) DO NOTHING RETURNING id, join_code`, [me.userId, b.name, b.subject ?? null, b.track ?? null, code]);
        if (c) return { id: c.id, joinCode: c.join_code };
      }
      throw new AppError(503, 'code_busy', 'try again');
    });
    return reply.status(201).send(out);
  });
  app.get('/api/v2/teaching/classes', async (req) => {
    const me = await teacher(req);
    const { rows } = await db.query(`SELECT c.id, c.name, c.subject, c.track, c.join_code, c.is_archived, c.created_at,
        (SELECT count(*)::int FROM class_members m WHERE m.class_id = c.id AND m.status = 'active') students,
        (SELECT count(*)::int FROM assignments a WHERE a.class_id = c.id AND a.cancelled_at IS NULL AND a.due_at > $2) open_assignments
      FROM classes c WHERE c.teacher_id = $1 ORDER BY c.is_archived, c.created_at DESC`, [me.userId, now()]);
    return { classes: rows };
  });
  app.get('/api/v2/teaching/classes/:id', async (req) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    const c = await ownClass(db, id, me.userId);
    const { rows: students } = await db.query(`SELECT l.user_id, l.display_name, m.joined_at,
        (SELECT count(*)::int FROM assignment_results r JOIN assignments a ON a.id = r.assignment_id
          WHERE a.class_id = m.class_id AND r.learner_id = m.learner_id AND r.completed_at IS NOT NULL) completed
      FROM class_members m JOIN learners l ON l.user_id = m.learner_id WHERE m.class_id = $1 AND m.status = 'active' ORDER BY l.display_name`, [id]);
    const { rows: assignments } = await db.query(`SELECT a.id, a.kind, a.title, a.exam_id, a.topic_ids, a.question_target, a.opens_at, a.due_at, a.cancelled_at,
        (SELECT count(*)::int FROM assignment_results r JOIN class_members m ON m.class_id = a.class_id AND m.learner_id = r.learner_id AND m.status = 'active'
          WHERE r.assignment_id = a.id AND r.completed_at IS NOT NULL) completed
      FROM assignments a WHERE a.class_id = $1 ORDER BY a.due_at DESC LIMIT 100`, [id]);
    return { class: { id: c.id, name: c.name, subject: c.subject, track: c.track, joinCode: c.join_code, isArchived: c.is_archived }, students, assignments };
  });
  app.post('/api/v2/teaching/classes/:id/archive', async (req) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    const { rows: [r] } = await db.query(`UPDATE classes SET is_archived = true, archived_at = now() WHERE id = $1 AND teacher_id = $2 AND NOT is_archived RETURNING id`, [id, me.userId]);
    if (!r) throw notFound('class');
    return { archived: true };
  });
  app.post('/api/v2/teaching/classes/:id/new-code', async (req) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    for (let i = 0; i < 5; i++) {
      const { rows: [r] } = await db.query<any>(`UPDATE classes SET join_code = $3 WHERE id = $1 AND teacher_id = $2 AND NOT is_archived
        AND NOT EXISTS (SELECT 1 FROM classes WHERE join_code = $3) RETURNING join_code`, [id, me.userId, newJoinCode()]);
      if (r) return { joinCode: r.join_code };
    }
    await ownClass(db, id, me.userId);
    throw new AppError(503, 'code_busy', 'try again');
  });
  app.post('/api/v2/teaching/classes/:id/students/:learnerId/remove', async (req) => {
    const me = await teacher(req);
    const p = z.object({ id: z.string().uuid(), learnerId: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      await ownClass(q, p.id, me.userId, true);
      if (!(await endMembership(q, p.id, p.learnerId, 'removed'))) throw notFound('student');
      return { removed: true };
    });
  });


  // ---------------- teacher: assignments ----------------
  app.get('/api/v2/teaching/exams', async (req) => {
    await teacher(req);
    const { rows } = await db.query(`SELECT exam_id, title, opens_at, closes_at FROM exam_refs WHERE NOT is_cancelled AND closes_at > $1 ORDER BY opens_at LIMIT 200`, [now()]);
    return { exams: rows };
  });
  app.post('/api/v2/teaching/classes/:id/assignments', async (req, reply) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    const b = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('exam'), title: z.string().trim().min(2).max(120), examId: z.string().uuid(), dueAt: z.string().datetime().optional() }),
      z.object({ kind: z.literal('topic_practice'), title: z.string().trim().min(2).max(120), topicIds: z.array(z.number().int().positive()).min(1).max(20),
        questionTarget: z.number().int().min(5).max(200), opensAt: z.string().datetime().optional(), dueAt: z.string().datetime() }),
    ]).parse(req.body);
    const max = await cfg.get('teaching.max_open_assignments'); const t = now();
    const out = await db.tx(async (q) => {
      const c = await ownClass(q, id, me.userId, true);
      if (c.is_archived) throw conflict('archived', 'this class is archived');
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM assignments WHERE class_id = $1 AND cancelled_at IS NULL AND due_at > $2`, [id, t]);
      if (n.n >= max) throw conflict('assignment_limit', `a class can have ${max} open assignments`);
      let opens: Date, due: Date, examId: string | null = null;
      if (b.kind === 'exam') {
        const { rows: [e] } = await q.query<any>(`SELECT opens_at, closes_at FROM exam_refs WHERE exam_id = $1 AND NOT is_cancelled FOR SHARE`, [b.examId]);
        if (!e) throw notFound('exam');
        opens = new Date(e.opens_at); due = b.dueAt ? new Date(b.dueAt) : new Date(e.closes_at); examId = b.examId;
        if (due > new Date(e.closes_at)) throw new AppError(400, 'due_after_close', 'the due time must be before the exam closes');
      } else {
        opens = b.opensAt ? new Date(b.opensAt) : t; due = new Date(b.dueAt);
      }
      if (due <= opens || due <= t) throw new AppError(400, 'bad_due', 'the due time must be in the future and after it opens');
      const { rows: [a] } = await q.query<any>(`INSERT INTO assignments (class_id, kind, title, exam_id, topic_ids, question_target, opens_at, due_at, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [id, b.kind, b.title, examId, b.kind === 'topic_practice' ? [...new Set(b.topicIds)] : null,
        b.kind === 'topic_practice' ? b.questionTarget : null, opens, due, me.userId]);
      return { id: a.id };
    });
    return reply.status(201).send(out);
  });
  app.post('/api/v2/teaching/assignments/:id/cancel', async (req) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    const { rows: [r] } = await db.query(`UPDATE assignments a SET cancelled_at = now() FROM classes c
      WHERE a.id = $1 AND c.id = a.class_id AND c.teacher_id = $2 AND a.cancelled_at IS NULL RETURNING a.id`, [id, me.userId]);
    if (!r) throw notFound('assignment');
    return { cancelled: true };
  });
  app.get('/api/v2/teaching/assignments/:id/results', async (req) => {
    const me = await teacher(req); const { id } = Id.parse(req.params);
    const { rows: [a] } = await db.query<any>(`SELECT a.* FROM assignments a JOIN classes c ON c.id = a.class_id WHERE a.id = $1 AND c.teacher_id = $2`, [id, me.userId]);
    if (!a) throw notFound('assignment');
    // only students who are still active members; someone who left is gone from the list and their results are deleted
    const { rows } = await db.query(`SELECT l.user_id, l.display_name, r.answered, r.correct, r.score, r.duration_ms, r.completed_at
      FROM class_members m JOIN learners l ON l.user_id = m.learner_id
      LEFT JOIN assignment_results r ON r.assignment_id = $1 AND r.learner_id = m.learner_id
      WHERE m.class_id = $2 AND m.status = 'active' ORDER BY r.completed_at NULLS LAST, l.display_name`, [id, a.class_id]);
    return { assignment: { id: a.id, kind: a.kind, title: a.title, dueAt: a.due_at, questionTarget: a.question_target, cancelledAt: a.cancelled_at },
      results: rows.map((r: any) => ({ ...r, accuracy: r.answered ? Math.round((r.correct / r.answered) * 100) : null })) };
  });

  // ---------------- student ----------------
  app.post('/api/v2/classes/join', async (req) => {
    const me = user(req);
    if (me.isGuest) throw forbidden('sign in with an email or phone to join a class');
    const b = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-HJ-NP-Z2-9]{8}$/), agreeToShareResults: z.literal(true) }).parse(req.body);
    const max = await cfg.get('teaching.max_students_per_class');
    return db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT c.id, c.name, c.teacher_id, e.display_name teacher FROM classes c
        JOIN educators e ON e.user_id = c.teacher_id AND e.role = 'teacher' AND e.status = 'approved'
        WHERE c.join_code = $1 AND NOT c.is_archived FOR UPDATE OF c`, [b.code]);
      if (!c) throw notFound('class');
      if (c.teacher_id === me.userId) throw conflict('own_class', 'you teach this class');
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('community:user:' || $1))`, [me.userId]);
      if ((await q.query(`SELECT 1 FROM deleted_learners WHERE user_id = $1`, [me.userId])).rows.length) throw notFound('account');
      await q.query(`INSERT INTO learners (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [me.userId]);
      const { rows: [m] } = await q.query<any>(`SELECT status FROM class_members WHERE class_id = $1 AND learner_id = $2`, [c.id, me.userId]);
      if (m?.status === 'active') return { classId: c.id, name: c.name, teacher: c.teacher };
      if (m?.status === 'removed') throw forbidden('the teacher removed you from this class');
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM class_members WHERE class_id = $1 AND status = 'active'`, [c.id]);
      if (n.n >= max) throw conflict('class_full', 'this class is full');
      await q.query(`INSERT INTO class_members (class_id, learner_id, agreed_at) VALUES ($1, $2, now())
        ON CONFLICT (class_id, learner_id) DO UPDATE SET status = 'active', agreed_at = now(), joined_at = now(), ended_at = NULL`, [c.id, me.userId]);
      return { classId: c.id, name: c.name, teacher: c.teacher };
    });
  });
  app.get('/api/v2/classes', async (req) => {
    const me = user(req);
    const { rows: classes } = await db.query<any>(`SELECT c.id, c.name, c.subject, e.display_name teacher, m.joined_at FROM class_members m
      JOIN classes c ON c.id = m.class_id JOIN educators e ON e.user_id = c.teacher_id AND e.role = 'teacher'
      WHERE m.learner_id = $1 AND m.status = 'active' AND NOT c.is_archived ORDER BY m.joined_at`, [me.userId]);
    const { rows: work } = await db.query<any>(`SELECT a.id, a.class_id, a.kind, a.title, a.exam_id, a.topic_ids, a.question_target, a.opens_at, a.due_at,
        coalesce(r.answered, 0) answered, coalesce(r.correct, 0) correct, r.completed_at
      FROM assignments a JOIN class_members m ON m.class_id = a.class_id AND m.learner_id = $1 AND m.status = 'active'
      LEFT JOIN assignment_results r ON r.assignment_id = a.id AND r.learner_id = $1
      WHERE a.cancelled_at IS NULL AND a.due_at > $2::timestamptz - interval '7 days' ORDER BY a.due_at`, [me.userId, now()]);
    return { classes: classes.map((c) => ({ ...c, assignments: work.filter((w) => w.class_id === c.id) })) };
  });
  app.post('/api/v2/classes/:id/leave', async (req) => {
    const me = user(req); const { id } = Id.parse(req.params);
    return db.tx(async (q) => {
      if (!(await endMembership(q, id, me.userId, 'left'))) throw notFound('class');
      return { left: true };
    });
  });

  // ---------------- events ----------------
  /** A super admin chose this person's portals: their teacher and mentor records follow, so students can join a new
   *  teacher's class, and someone whose access ended does not keep it through an older approval. */
  async function onPortals(q: Queryable, userId: string, p: z.infer<typeof PortalsChanged>) {
    const { rows } = await q.query(`INSERT INTO portal_access (user_id, version) VALUES ($1, $2)
      ON CONFLICT (user_id) DO UPDATE SET version = EXCLUDED.version WHERE portal_access.version < EXCLUDED.version RETURNING 1`, [userId, p.version]);
    if (!rows.length) return;                                       // a newer choice is already applied
    for (const role of ['teacher', 'mentor'] as const) {
      if (p[role]) await q.query(`INSERT INTO educators (user_id, role, status, display_name, languages, decided_by, decided_at, decision_reason)
          VALUES ($1, $2, 'approved', $3, ARRAY['bn','en'], $4, now(), 'access chosen in the admin panel')
        ON CONFLICT (user_id, role) DO UPDATE SET status = 'approved', decided_by = EXCLUDED.decided_by, decided_at = now(), decision_reason = EXCLUDED.decision_reason
          WHERE educators.status <> 'approved'`, [userId, role, p.displayName && p.displayName.length >= 2 ? p.displayName : `Prep404 ${role}`, p.by]);
      else await q.query(`UPDATE educators SET status = 'suspended', decided_by = $3, decided_at = now(), decision_reason = 'access removed in the admin panel'
        WHERE user_id = $1 AND role = $2 AND status IN ('approved', 'pending')`, [userId, role, p.by]);
    }
    if (!p.mentor) await releaseClaims(q, userId);
  }

  /** Mentor routes: mentoring staff, or an approved mentor. */
  async function mentor(req: FastifyRequest): Promise<Principal> {
    const me = user(req);
    if (me.access) { if (canMentor(me.access)) return me; throw forbidden('your access does not include mentoring; ask your admin'); }
    if (me.staffRole === 'super_admin' || (me.staffRole && (MENTOR_STAFF as readonly string[]).includes(me.staffRole))) return me;
    if (!me.isGuest && (await approved(db, me.userId, 'mentor'))) return me;
    throw forbidden('a mentor account is required');
  }

  return { onExam, onGraded, onUserDeleted, onPortals, mentor };
}
