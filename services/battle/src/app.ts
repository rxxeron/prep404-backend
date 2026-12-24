// battle service: WebSocket duels + rooms, persisted once per finished match. Ratings are per format: a match with no
// format is rated in 'open'.
import { z } from 'zod';
import websocket from '@fastify/websocket';
import type { FastifyRequest } from 'fastify';

const WS_PROTOCOL = 'prep404.bearer';
import type { Db } from '../../../packages/platform/src/db.ts';
import { emit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, requirePermission, notFound, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { ExamPublished, ExamCancelled, QuestionApproved, QuestionWithdrawn, QuestionsHeld, QuestionsShown, BlueprintPublished, UserDeleted, Topics, BattleFinished, BattleTopics } from '../../../packages/platform/src/contracts.ts';
import { isOff } from '../../../packages/platform/src/switches.ts';
import { BattleEngine, elo, type FinishedMatch, type Schedule } from './engine.ts';

const ClientMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUEUE'), format: z.string().min(1).max(64).optional() }),
  z.object({ type: z.literal('CREATE_ROOM'), capacity: z.number().int().min(2).max(8).default(2), format: z.string().min(1).max(64).optional() }),
  z.object({ type: z.literal('JOIN_ROOM'), pin: z.string().regex(/^\d{6}$/) }),
  z.object({ type: z.literal('START_ROOM') }),
  z.object({ type: z.literal('ANSWER'), round: z.number().int().min(0), option: z.number().int().min(1).max(6) }),
]);

export function createBattle(deps: { db: Db; bus: Bus; verify: Verifier; schedule?: Schedule; now?: () => number }) {
  const { db } = deps; const app = buildApp('battle', deps.verify);
  const schedule: Schedule = deps.schedule ?? ((ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });

  async function saveMatch(m: FinishedMatch) {
    await db.tx(async (q) => {
      const ids = m.players.map((p) => p.userId); const format = m.formatCode ?? 'open';
      await q.query(`INSERT INTO ratings (user_id, format_code) SELECT unnest($1::uuid[]), $2 ON CONFLICT DO NOTHING`, [ids, format]);
      const { rows } = await q.query<any>(`SELECT user_id, rating FROM ratings WHERE user_id = ANY($1::uuid[]) AND format_code = $2 ORDER BY user_id FOR UPDATE`, [ids, format]);
      const before = new Map(rows.map((r) => [r.user_id, r.rating as number]));
      const after = new Map(elo(m.players.map((p) => ({ userId: p.userId, score: p.score, rating: before.get(p.userId)! }))).map((x) => [x.userId, x.ratingAfter]));
      const ranked = [...m.players].sort((a, b) => b.score - a.score);
      const placement = (u: string) => 1 + ranked.findIndex((p) => p.score === m.players.find((x) => x.userId === u)!.score);
      await q.query(`INSERT INTO matches (id, format_code, mode, room_pin, rounds, started_at, finished_at, outcome)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed')`, [m.matchId, format, m.mode, m.roomPin, m.questions.length, m.startedAt, m.finishedAt]);
      for (const [i, x] of m.questions.entries())
        await q.query(`INSERT INTO match_rounds VALUES ($1, $2, $3, $4)`, [m.matchId, i + 1, x.questionId, x.version]);
      for (const p of m.players) {
        await q.query(`INSERT INTO match_players VALUES ($1, $2, $3, $4, $5, $6)`,
          [m.matchId, p.userId, placement(p.userId), p.score, before.get(p.userId), after.get(p.userId)]);
        for (const [i, chosen] of p.answers.entries())
          await q.query(`INSERT INTO round_answers VALUES ($1, $2, $3, $4, $5)`, [m.matchId, i + 1, p.userId, chosen, p.answerMs[i] ?? 0]);
        await q.query(`UPDATE ratings SET rating = $3, matches = matches + 1, wins = wins + $4, updated_at = now() WHERE user_id = $1 AND format_code = $2`,
          [p.userId, format, after.get(p.userId), placement(p.userId) === 1 ? 1 : 0]);
      }
      if (m.questions.length) await emit(q, Topics.questionsShown, m.matchId, QuestionsShown.parse({ userIds: ids, questionIds: m.questions.map((x) => x.questionId), place: 'battle', at: m.finishedAt.toISOString() }));
      await emit(q, BattleTopics.battleFinished, m.matchId, BattleFinished.parse({ matchId: m.matchId, formatCode: format, finishedAt: m.finishedAt.toISOString(),
        players: m.players.map((p) => ({ userId: p.userId, placement: placement(p.userId), score: p.score, correct: p.correct, ratingAfter: after.get(p.userId)! })) }));
    });
  }

  const toQ = (r: any) => ({ questionId: r.question_id, version: r.version, stem: r.stem, options: typeof r.options === 'string' ? JSON.parse(r.options) : r.options, correctOption: r.correct_option });
  const NOT_RESERVED = `NOT EXISTS (SELECT 1 FROM reserved_questions r WHERE r.question_id = q.question_id AND r.closes_at > now())`;
  /** General: any subject. Format: rounds split across its sections by their question counts (largest remainder),
   *  then topped up from the format's other subjects if one runs short. */
  async function pickQuestions(n: number, format: string | null) {
    const pick = async (subjects: string[] | null, k: number, not: string[]) => k <= 0 ? [] : (await db.query<any>(
      `SELECT question_id, version, stem, options, correct_option FROM question_versions q WHERE is_current AND ${NOT_RESERVED} AND NOT EXISTS (SELECT 1 FROM held_questions h WHERE h.question_id = q.question_id)
         AND ($1::text[] IS NULL OR subject_code = ANY($1)) AND NOT (question_id = ANY($2::uuid[])) ORDER BY trust = 0, random() LIMIT $3`, [subjects, not, k])).rows;
    if (!format) return (await pick(null, n, [])).map(toQ);
    const { rows: [f] } = await db.query<any>(`SELECT sections FROM formats WHERE code = $1 AND is_active`, [format]);
    if (!f) return [];
    if (format === 'open') return (await pick(null, n, [])).map(toQ);
    const sections: { subjectCode: string; count: number }[] = typeof f.sections === 'string' ? JSON.parse(f.sections) : f.sections;
    const total = sections.reduce((a, s) => a + s.count, 0);
    const share = sections.map((s) => ({ s, exact: (s.count / total) * n })).map((x) => ({ ...x, k: Math.floor(x.exact) }));
    let left = n - share.reduce((a, x) => a + x.k, 0);
    for (const x of [...share].sort((a, b) => (b.exact - b.k) - (a.exact - a.k))) { if (left <= 0) break; x.k++; left--; }
    const out: any[] = [];
    for (const x of share) out.push(...await pick([x.s.subjectCode], x.k, out.map((r) => r.question_id)));
    if (out.length < n) out.push(...await pick(sections.map((s) => s.subjectCode), n - out.length, out.map((r) => r.question_id)));
    return out.map(toQ);
  }

  const engine = new BattleEngine({
    schedule, now: deps.now ?? Date.now, onFinished: saveMatch,
    pickQuestions,
    reservedNow: async (ids) => new Set((await db.query<{ question_id: string }>(`SELECT DISTINCT question_id FROM reserved_questions
      WHERE question_id = ANY($1::uuid[]) AND closes_at > now()`, [ids])).rows.map((r) => r.question_id)),
  });

  // Battle questions come from the approved bank. Every round reveals the key, so a question that sits in an exam
  // that has not closed (reserved_questions) is never picked.
  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === Topics.questionApproved) {
        const p = QuestionApproved.parse(env.payload);
        await q.query(`INSERT INTO question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current, trust)
          VALUES ($1, $2, $3, $4, $5, $6, $7, false,
            coalesce($8::smallint, (SELECT o.trust FROM question_versions o WHERE o.question_id = $1 AND o.version < $2 ORDER BY o.version DESC LIMIT 1), 0)) ON CONFLICT (question_id, version) DO NOTHING`,
          [p.questionId, p.version, p.subjectCode, p.difficulty, p.stem, JSON.stringify(p.options), p.correctOption, p.trust ?? null]);
        const { rows: [gone] } = await q.query(`SELECT 1 FROM question_withdrawals WHERE question_id = $1 AND version >= $2`, [p.questionId, p.version]);
        const { rows: [newer] } = await q.query(`SELECT 1 FROM question_versions WHERE question_id = $1 AND version > $2 AND is_current`, [p.questionId, p.version]);
        // a question about a text cannot be asked in a duel: the text is not shown there
        if (!newer && !gone && !p.passageId) {
          await q.query(`UPDATE question_versions SET is_current = false WHERE question_id = $1 AND is_current AND version <> $2`, [p.questionId, p.version]);
          await q.query(`UPDATE question_versions SET is_current = true WHERE question_id = $1 AND version = $2`, [p.questionId, p.version]);
        }
      } else if (env.topic === Topics.questionsHeld) {
        const p = QuestionsHeld.parse(env.payload);
        await q.query(`INSERT INTO held_questions SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING`, [p.hold]);
        await q.query(`DELETE FROM held_questions WHERE question_id = ANY($1::uuid[])`, [p.free]);
      } else if (env.topic === Topics.questionWithdrawn) {
        const p = QuestionWithdrawn.parse(env.payload);
        await q.query(`INSERT INTO question_withdrawals VALUES ($1, $2) ON CONFLICT (question_id) DO UPDATE SET version = greatest(question_withdrawals.version, EXCLUDED.version)`,
          [p.questionId, p.version]);
        await q.query(`UPDATE question_versions SET is_current = false WHERE question_id = $1 AND version <= $2 AND is_current`, [p.questionId, p.version]);
      } else if (env.topic === Topics.examPublished) {
        const p = ExamPublished.parse(env.payload);
        // only a newer version replaces the reservation, and nothing revives a cancelled exam
        const { rows: [applied] } = await q.query(`INSERT INTO exam_marks VALUES ($1, $2, false) ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version
          WHERE exam_marks.version < EXCLUDED.version AND NOT exam_marks.cancelled RETURNING 1`, [p.examId, p.version]);
        if (!applied) return;
        await q.query(`DELETE FROM reserved_questions WHERE exam_id = $1`, [p.examId]);
        await q.query(`INSERT INTO reserved_questions (exam_id, question_id, closes_at) SELECT $1, unnest($2::uuid[]), $3 ON CONFLICT DO NOTHING`,
          [p.examId, p.items.map((i) => i.questionId), p.closesAt]);
      } else if (env.topic === Topics.examCancelled) {
        const c = ExamCancelled.parse(env.payload);
        await q.query(`INSERT INTO exam_marks VALUES ($1, $2, true) ON CONFLICT (exam_id) DO UPDATE SET cancelled = true,
          version = greatest(exam_marks.version, EXCLUDED.version)`, [c.examId, c.version]);
        await q.query(`DELETE FROM reserved_questions WHERE exam_id = $1`, [c.examId]);
      } else if (env.topic === Topics.blueprintPublished) {
        const p = BlueprintPublished.parse(env.payload);
        await q.query(`INSERT INTO formats VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO UPDATE SET version = EXCLUDED.version, name = EXCLUDED.name,
          institution_code = EXCLUDED.institution_code, unit_code = EXCLUDED.unit_code, sections = EXCLUDED.sections, is_active = EXCLUDED.is_active
          WHERE formats.version < EXCLUDED.version`, [p.code, p.version, p.name, p.institutionCode, p.unitCode, JSON.stringify(p.sections), p.isActive]);
      } else if (env.topic === Topics.userDeleted) {
        const { userId } = UserDeleted.parse(env.payload);
        await q.query(`DELETE FROM ratings WHERE user_id = $1`, [userId]);   // match rows stay: other players' history and ratings depend on them
        await q.query(`DELETE FROM match_reports WHERE reporter_id = $1`, [userId]);
      }
    });
  }
  deps.bus.subscribe('battle', [Topics.questionApproved, Topics.questionWithdrawn, Topics.questionsHeld, Topics.examPublished, Topics.examCancelled,
    Topics.blueprintPublished, Topics.userDeleted], onEvent);

  /** Socket-independent message handler (used by the WS route and by tests). `open` says whether the socket is still
   *  connected: a command that finishes after the socket closed never registers the player. */
  async function handle(userId: string, send: (m: object) => void, raw: unknown, open: () => boolean = () => true) {
    const parsed = ClientMsg.safeParse(raw); if (!parsed.success) return send({ type: 'ERROR', code: 'bad_message' });
    const m = parsed.data;
    // a duel that runs goes on; no new one begins while duels are switched off
    if ((m.type === 'QUEUE' || m.type === 'CREATE_ROOM' || m.type === 'JOIN_ROOM') && await isOff('battles')) return send({ type: 'ERROR', code: 'feature_off' });
    if ((m.type === 'QUEUE' || m.type === 'CREATE_ROOM') && m.format &&
        !(await db.query(`SELECT 1 FROM formats WHERE code = $1 AND is_active`, [m.format])).rows.length) return send({ type: 'ERROR', code: 'unknown_format' });
    if (!open()) return;
    if (m.type === 'QUEUE') return engine.joinQueue(userId, send, m.format ?? null);
    if (m.type === 'CREATE_ROOM') return engine.createRoom(userId, send, m.capacity, m.format ?? null);
    if (m.type === 'JOIN_ROOM') return engine.joinRoom(userId, send, m.pin);
    if (m.type === 'START_ROOM') return engine.startRoom(userId);
    return engine.answer(userId, m.round, m.option);
  }

  // The token never goes in the URL (URLs end up in logs). Browsers can't set headers on a WebSocket, so they send it
  // as a subprotocol: new WebSocket(url, ['prep404.bearer', token]); other clients may use the Authorization header.
  // The server answers with the 'prep404.bearer' protocol only, never echoing the token.
  void app.register(websocket, { options: { maxPayload: 8 * 1024,
    handleProtocols: (protocols: Set<string>) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false) } });
  const wsToken = (req: FastifyRequest) => {
    const auth = req.headers.authorization; if (auth?.startsWith('Bearer ')) return auth.slice(7);
    const ps = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const i = ps.indexOf(WS_PROTOCOL); return i >= 0 ? ps[i + 1] ?? '' : '';
  };
  void app.register(async (s) => {
    // authentication finishes before the upgrade: a bad token gets a plain 401 and no socket is opened
    s.get('/ws/v2/battle', { websocket: true, preValidation: async (req, reply) => {
      try { (req as any).battleUser = (await deps.verify(wsToken(req))).userId; }
      catch (e) {
        const blocked = e instanceof AppError && e.code === 'account_suspended';
        return reply.code(blocked ? 403 : 401).send({ error: blocked ? 'account_suspended' : 'unauthenticated' });
      }
    } }, (socket, req) => {
      const userId: string = (req as any).battleUser; const since = Date.now();
      let open = true;
      req.log.info({ event: 'battle.open', userId }, 'battle connection opened');
      const send = (m: object) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
      socket.on('message', (buf: Buffer) => { let msg: unknown; try { msg = JSON.parse(buf.toString()); } catch { return send({ type: 'ERROR', code: 'bad_json' }); }
        handle(userId, send, msg, () => open).catch((err) => { app.log.error({ err }, 'battle command failed'); send({ type: 'ERROR', code: 'internal' }); }); });
      socket.on('close', (code: number) => { open = false; engine.leave(userId, send); req.log.info({ event: 'battle.close', userId, code, seconds: Math.round((Date.now() - since) / 1000) }, 'battle connection closed'); });
    });
  });

  app.get('/api/v2/battle/history', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`SELECT m.id, m.mode, m.format_code, m.finished_at, p.placement, p.score, p.rating_after,
        (SELECT json_agg(json_build_object('userId', o.user_id, 'score', o.score)) FROM match_players o WHERE o.match_id = m.id AND o.user_id <> $1) opponents
      FROM match_players p JOIN matches m ON m.id = p.match_id WHERE p.user_id = $1 ORDER BY m.finished_at DESC LIMIT 30`, [me.userId]);
    const { rows: ratings } = await db.query<any>(`SELECT format_code, rating, matches, wins FROM ratings WHERE user_id = $1 ORDER BY matches DESC`, [me.userId]);
    const open = ratings.find((r) => r.format_code === 'open');
    return { rating: open ? { rating: open.rating, matches: open.matches, wins: open.wins } : { rating: 1000, matches: 0, wins: 0 }, ratings, matches: rows };
  });

  app.post('/api/v2/battle/reports', async (req, reply) => {
    const me = user(req);
    const b = z.object({ matchId: z.string().uuid(), reportedId: z.string().uuid(), reason: z.enum(['cheating', 'abuse', 'name', 'other']), note: z.string().max(1000).optional() }).parse(req.body);
    const { rows } = await db.query(`SELECT 1 FROM match_players WHERE match_id = $1 AND user_id = ANY($2::uuid[])`, [b.matchId, [me.userId, b.reportedId]]);
    if (rows.length !== 2 || me.userId === b.reportedId) throw notFound('match with that opponent');
    await db.query(`INSERT INTO match_reports (match_id, reporter_id, reported_id, reason, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [b.matchId, me.userId, b.reportedId, b.reason, b.note ?? null]);
    return reply.status(201).send({ reported: true });
  });

  /** v1 "university programs": the formats a learner can queue for, grouped by institution. */
  app.get('/api/v2/battle/formats', async (_req, reply) => {
    const { rows } = await db.query<any>(`SELECT code, name, institution_code, unit_code, sections FROM formats WHERE is_active AND code <> 'open' ORDER BY institution_code NULLS LAST, name`);
    const groups = new Map<string, any[]>();
    for (const r of rows) { const k = r.institution_code ?? 'GENERAL'; groups.set(k, [...(groups.get(k) ?? []),
      { code: r.code, name: r.name, unitCode: r.unit_code, sections: typeof r.sections === 'string' ? JSON.parse(r.sections) : r.sections }]); }
    reply.header('cache-control', 'public, max-age=60');
    return { institutions: [...groups].map(([institutionCode, formats]) => ({ institutionCode, formats })) };
  });

  // ---------- moderation ----------
  const CONTACT = /(\+?88)?01[3-9]\d{8}|[\w.+-]+@[\w-]+\.[\w.]+/;
  app.get('/api/v2/management/battle-reports', async (req) => {
    requirePermission(req, 'support', 'admin', 'support');
    const f = z.object({ status: z.enum(['open', 'in_review', 'resolved', 'dismissed', 'all']).default('open'),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const { rows } = await db.query(`SELECT r.id, r.match_id, r.reporter_id, r.reported_id, r.reason, r.note, r.status, r.review_note, r.reviewed_by,
        r.reviewed_at, r.created_at, m.format_code, m.finished_at,
        (SELECT count(*)::int FROM match_reports o WHERE o.reported_id = r.reported_id) reports_against_player
      FROM match_reports r JOIN matches m ON m.id = r.match_id WHERE ($1 = 'all' OR r.status = $1) ORDER BY r.created_at DESC LIMIT $2`, [f.status, f.limit]);
    return { items: rows };
  });

  app.post('/api/v2/management/battle-reports/:id/review', async (req) => {
    const me = requirePermission(req, 'support', 'admin', 'support'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['in_review', 'resolved', 'dismissed']),
      note: z.string().trim().min(3).max(1000).refine((v) => !CONTACT.test(v), 'do not include phone numbers or email addresses') }).parse(req.body);
    const { rows: [r] } = await db.query<any>(`UPDATE match_reports SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now()
      WHERE id = $1 AND status IN ('open', 'in_review') RETURNING id, status`, [id, b.status, b.note, me.userId]);
    if (!r) throw new AppError(409, 'not_reviewable', 'report not found or already closed');
    return r;
  });

  app.get('/ready', async (_req, reply) => reply.send({ activeMatches: engine.activeMatches }));
  return { app, engine, handle, onEvent, pickQuestions };
}
