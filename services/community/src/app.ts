// community service: study circles (weekly board, peers near your level, live 1v1 challenges) and human mentoring.
// Ported from v1. Learners are often minors: peers see first name + initial, level band and weekly points only, there
// is no learner-to-learner chat, contact details are refused in learner text and redacted from mentor text.
import { z } from 'zod';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { consumeOnce, audit, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, requirePermission, notFound, conflict, forbidden, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { AttemptGraded, PracticeGraded, UserRegistered, ProfileChanged, CardChanged, UserDeleted, BattleFinished, Topics, BattleTopics } from '../../../packages/platform/src/contracts.ts';
import { settingsStore, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';
import { teaching, PortalsChanged } from './teaching.ts';

export const MAX_CIRCLES = 3, PEER_WINDOW = 150, CHALLENGE_WINDOW_SEC = 85, MENTOR_OPEN_LIMIT = 3;
export type LevelBand = 'foundation' | 'core' | 'advanced';
export const levelBand = (rating: number): LevelBand => (rating < 1100 ? 'foundation' : rating < 1350 ? 'core' : 'advanced');
/** "Nusrat Jahan" → "Nusrat J."; empty → "Learner". */
export function publicName(full: string | null | undefined) {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Learner';
  const first = parts[0].slice(0, 20);
  return parts.length > 1 ? `${first} ${parts.at(-1)![0].toUpperCase()}.` : first;
}
/** Saturday 00:00 Asia/Dhaka of the week containing `d`, as a date string. */
export function weekStartDhaka(d: Date) {
  const dhaka = new Date(d.getTime() + 6 * 3_600_000);
  const back = (dhaka.getUTCDay() + 1) % 7;                       // Sat = 0 … Fri = 6
  return new Date(Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth(), dhaka.getUTCDate() - back)).toISOString().slice(0, 10);
}
// phone numbers in ASCII or Bengali digits (০-৯); text in either script is otherwise left as written
const CONTACT = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\+?[8৮][8৮][0০]|[0০])?[1১][3-9৩-৯](?:[\s()-]*[0-9০-৯]){8}/g;
export const hasContact = (t: string) => new RegExp(CONTACT.source).test(t);
export const redactContact = (t: string) => t.replace(CONTACT, '[contact removed]');
const noContact = (s: z.ZodString) => s.refine((v) => !hasContact(v), "please don't share phone numbers or emails; mentors reply here in the app");
const MOD_ROLES = ['admin', 'super_admin', 'support'] as const;
const TRACKS = ['engineering', 'medical', 'du_science', 'du_business', 'du_arts', 'private_university', 'hsc'] as const;

export function createCommunity(deps: { db: Db; bus: Bus; verify: Verifier; now?: () => Date }) {
  const { db } = deps; const now = deps.now ?? (() => new Date()); const app = buildApp('community', deps.verify);
  const cfg = settingsStore(db); const teach = teaching(app, db, cfg, now);

  /** Per-learner lock + tombstone check: deletion and every projection write for that learner run one at a time, and
   *  nothing is written for a deleted learner. */
  async function live(q: Queryable, userId: string) {
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('community:user:' || $1))`, [userId]);
    return !(await q.query(`SELECT 1 FROM deleted_learners WHERE user_id = $1`, [userId])).rows.length;
  }
  async function touch(q: Queryable, userId: string, at: string, points: number) {
    if (!(await live(q, userId))) return;
    await q.query(`INSERT INTO learners (user_id, last_active_at) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE
      SET last_active_at = greatest(learners.last_active_at, EXCLUDED.last_active_at)`, [userId, at]);
    if (points > 0) await q.query(`INSERT INTO weekly_points VALUES ($1, $2, $3) ON CONFLICT (user_id, week_start) DO UPDATE SET points = weekly_points.points + EXCLUDED.points`,
      [userId, weekStartDhaka(new Date(at)), points]);
  }
  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === CONFIG_TOPIC) return cfg.apply(q, env.payload);
      if (env.topic === Topics.examPublished) return teach.onExam(q, 'published', env.payload);
      if (env.topic === Topics.examCancelled) return teach.onExam(q, 'cancelled', env.payload);
      if (env.topic === Topics.userRegistered || env.topic === Topics.profileChanged) {
        const p = (env.topic === Topics.userRegistered ? UserRegistered : ProfileChanged).parse(env.payload);
        if (!(await live(q, p.userId))) return;
        await q.query(`INSERT INTO learners (user_id, display_name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
          [p.userId, p.displayName]);
      } else if (env.topic === Topics.cardChanged) {
        const p = CardChanged.parse(env.payload);
        if (!(await live(q, p.userId))) return;
        // learners see this card when the person mentors them, so no contact details in it
        await q.query(`INSERT INTO people (user_id, display_name, avatar_url, university, revision) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, avatar_url = EXCLUDED.avatar_url, university = EXCLUDED.university, revision = EXCLUDED.revision
          WHERE people.revision < EXCLUDED.revision`, [p.userId, redactContact(p.displayName), p.avatarUrl, p.university && redactContact(p.university), p.revision]);
      } else if (env.topic === 'staff.role_changed') {
        const { userId, portals } = z.object({ userId: z.string().uuid(), portals: PortalsChanged.optional() }).parse(env.payload);
        if (portals && (await live(q, userId))) await teach.onPortals(q, userId, portals);
      } else if (env.topic === Topics.attemptGraded) {
        const p = AttemptGraded.parse(env.payload); await touch(q, p.userId, p.gradedAt, p.correct);
        if (await live(q, p.userId)) await teach.onGraded(q, 'exam', p);
      } else if (env.topic === Topics.practiceGraded) {
        const p = PracticeGraded.parse(env.payload); await touch(q, p.userId, p.gradedAt, p.correct);
        if (await live(q, p.userId)) await teach.onGraded(q, 'practice', p);
      } else if (env.topic === BattleTopics.battleFinished) {
        const p = BattleFinished.parse(env.payload);
        for (const pl of p.players) {
          if (!(await live(q, pl.userId))) continue;                // only the deleted participant is skipped
          await q.query(`INSERT INTO learners (user_id, rating) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET rating = EXCLUDED.rating`, [pl.userId, pl.ratingAfter]);
          await touch(q, pl.userId, p.finishedAt, 0);
        }
      } else if (env.topic === Topics.userDeleted) {
        const { userId } = UserDeleted.parse(env.payload);
        await live(q, userId);
        await q.query(`INSERT INTO deleted_learners (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
        for (const t of ['circle_members', 'weekly_points', 'learners', 'people']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]);
        await q.query(`DELETE FROM challenges WHERE from_user_id = $1 OR to_user_id = $1`, [userId]);
        await q.query(`DELETE FROM mentor_requests WHERE learner_id = $1`, [userId]);
        await teach.onUserDeleted(q, userId);
      }
    });
  }
  deps.bus.subscribe('community', [Topics.userRegistered, Topics.profileChanged, Topics.cardChanged, Topics.attemptGraded, Topics.practiceGraded,
    BattleTopics.battleFinished, Topics.userDeleted, Topics.examPublished, Topics.examCancelled, CONFIG_TOPIC, 'staff.role_changed'], onEvent);

  const isMember = async (circleId: string, userId: string) =>
    (await db.query(`SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2`, [circleId, userId])).rows.length > 0;

  // ---------------- circles ----------------
  app.get('/api/v2/community/circles', async (req) => {
    const me = user(req);
    const { rows: [l] } = await db.query<any>(`SELECT rating FROM learners WHERE user_id = $1`, [me.userId]);
    const band = levelBand(l?.rating ?? 1000);
    const { rows } = await db.query<any>(`SELECT c.id, c.slug, c.name, c.name_bn, c.track, c.level_band, c.description,
        (SELECT count(*)::int FROM circle_members m WHERE m.circle_id = c.id) members,
        EXISTS (SELECT 1 FROM circle_members m WHERE m.circle_id = c.id AND m.user_id = $1) joined
      FROM circles c WHERE c.is_active ORDER BY c.track, c.level_band, c.name`, [me.userId]);
    return { myLevelBand: band, maxCircles: MAX_CIRCLES, circles: rows.map((c) => ({ ...c, suggested: !c.joined && c.level_band === band })) };
  });

  app.post('/api/v2/community/circles/:id/join', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      if (!(await live(q, me.userId))) throw notFound('account');
      await q.query(`INSERT INTO learners (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [me.userId]);
      await q.query(`SELECT 1 FROM learners WHERE user_id = $1 FOR UPDATE`, [me.userId]);          // serialise one learner's joins
      const { rows: [c] } = await q.query(`SELECT 1 FROM circles WHERE id = $1 AND is_active`, [id]);
      if (!c) throw notFound('circle');
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n, bool_or(circle_id = $2) here FROM circle_members WHERE user_id = $1`, [me.userId, id]);
      if (n.here) return { joined: true };
      if (n.n >= MAX_CIRCLES) throw conflict('circle_limit', `you can be in ${MAX_CIRCLES} circles; leave one to join another`);
      await q.query(`INSERT INTO circle_members (circle_id, user_id) VALUES ($1, $2)`, [id, me.userId]);
      return { joined: true };
    });
  });
  app.post('/api/v2/community/circles/:id/leave', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await db.query(`DELETE FROM circle_members WHERE circle_id = $1 AND user_id = $2`, [id, me.userId]);
    return { joined: false };
  });

  /** Members only: this week's board and peers within ±150 rating who were active in the last 14 days. */
  app.get('/api/v2/community/circles/:id', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    if (!(await isMember(id, me.userId))) throw new AppError(403, 'not_a_member', 'join this circle to see its members');
    const t = now(); const week = weekStartDhaka(t);
    const { rows: [c] } = await db.query<any>(`SELECT id, slug, name, name_bn, track, level_band, description,
        (SELECT count(*)::int FROM circle_members m WHERE m.circle_id = circles.id) members FROM circles WHERE id = $1`, [id]);
    const { rows: board } = await db.query<any>(`SELECT m.user_id, l.display_name, l.rating, coalesce(w.points, 0) points
      FROM circle_members m LEFT JOIN learners l ON l.user_id = m.user_id LEFT JOIN weekly_points w ON w.user_id = m.user_id AND w.week_start = $2
      WHERE m.circle_id = $1 ORDER BY points DESC, m.joined_at LIMIT 50`, [id, week]);
    // the viewer's own rating, even when they are outside the top 50 shown
    const { rows: [mine] } = await db.query<any>(`SELECT rating FROM learners WHERE user_id = $1`, [me.userId]);
    const myRating = mine?.rating ?? 1000;
    const { rows: peers } = await db.query<any>(`SELECT m.user_id, l.display_name, l.rating FROM circle_members m JOIN learners l ON l.user_id = m.user_id
      WHERE m.circle_id = $1 AND m.user_id <> $2 AND abs(l.rating - $3) <= $4 AND l.last_active_at >= $5
      ORDER BY abs(l.rating - $3), l.last_active_at DESC LIMIT 20`, [id, me.userId, myRating, PEER_WINDOW, new Date(t.getTime() - 14 * 86_400_000)]);
    const show = (r: any) => ({ userId: r.user_id, name: publicName(r.display_name), levelBand: levelBand(r.rating ?? 1000), isMe: r.user_id === me.userId });
    return { circle: c, weekStart: week, board: board.map((b, i) => ({ rank: i + 1, ...show(b), points: b.points })), peersNearYou: peers.map(show) };
  });

  // ---------------- challenges (the app creates a private battle room first and sends its PIN) ----------------
  app.post('/api/v2/community/challenges', async (req, reply) => {
    const me = user(req);
    const b = z.object({ circleId: z.string().uuid(), toUserId: z.string().uuid(), roomPin: z.string().regex(/^\d{6}$/) }).parse(req.body);
    if (b.toUserId === me.userId) throw new AppError(400, 'self_challenge', "you can't challenge yourself");
    const out = await db.tx(async (q) => {
      // one sender at a time: the pending check and the hourly cap hold across parallel requests
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('challenge:' || $1))`, [me.userId]);
      const { rows: [both] } = await q.query<any>(`SELECT count(*)::int n FROM circle_members WHERE circle_id = $1 AND user_id = ANY($2::uuid[])`, [b.circleId, [me.userId, b.toUserId]]);
      if (both.n !== 2) throw new AppError(403, 'not_in_circle', 'you can only challenge people in your circles');
      const t = now();
      const { rows: [busy] } = await q.query(`SELECT 1 FROM challenges WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'pending' AND expires_at > $3`, [me.userId, b.toUserId, t]);
      if (busy) throw conflict('already_pending', 'you already have a challenge waiting with this learner');
      const { rows: [hour] } = await q.query<any>(`SELECT count(*)::int n FROM challenges WHERE from_user_id = $1 AND created_at > $2`, [me.userId, new Date(t.getTime() - 3_600_000)]);
      if (hour.n >= 20) throw new AppError(429, 'too_many_challenges', 'that is a lot of challenges; try again in a while');
      const { rows: [c] } = await q.query<any>(`INSERT INTO challenges (circle_id, from_user_id, to_user_id, room_pin, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6)
        RETURNING id, status, expires_at`, [b.circleId, me.userId, b.toUserId, b.roomPin, t, new Date(t.getTime() + CHALLENGE_WINDOW_SEC * 1000)]);
      return c;
    });
    return reply.status(201).send(out);
  });
  app.get('/api/v2/community/challenges', async (req) => {
    const me = user(req); const t = now();
    const { rows } = await db.query<any>(`SELECT c.id, c.status, c.room_pin, c.created_at, c.expires_at, c.circle_id, c.to_user_id = $1 incoming,
        lf.display_name from_name, lt.display_name to_name, lf.rating from_rating
      FROM challenges c LEFT JOIN learners lf ON lf.user_id = c.from_user_id LEFT JOIN learners lt ON lt.user_id = c.to_user_id
      WHERE (c.to_user_id = $1 OR c.from_user_id = $1) AND c.created_at > $2 ORDER BY c.created_at DESC LIMIT 30`, [me.userId, new Date(t.getTime() - 86_400_000)]);
    return { items: rows.map((c) => {
      const status = c.status === 'pending' && new Date(c.expires_at) <= t ? 'expired' : c.status;
      // the invitee only gets the PIN while the challenge can still be accepted
      return { id: c.id, status, incoming: c.incoming, circleId: c.circleId ?? c.circle_id, createdAt: c.created_at, expiresAt: c.expires_at,
        from: { name: publicName(c.from_name), levelBand: levelBand(c.from_rating ?? 1000) }, to: { name: publicName(c.to_name) },
        roomPin: c.incoming && status !== 'pending' ? null : c.room_pin };
    }) };
  });
  app.post('/api/v2/community/challenges/:id/respond', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { accept } = z.object({ accept: z.boolean() }).parse(req.body);
    const { rows: [c] } = await db.query<any>(`UPDATE challenges SET status = $3, responded_at = $4
      WHERE id = $1 AND to_user_id = $2 AND status = 'pending' AND expires_at > $4 RETURNING room_pin`, [id, me.userId, accept ? 'accepted' : 'declined', now()]);
    if (!c) throw new AppError(410, 'expired', 'this challenge has expired');
    return accept ? { status: 'accepted', roomPin: c.room_pin } : { status: 'declined' };
  });

  // ---------------- staff: circles ----------------
  app.get('/api/v2/management/community/circles', async (req) => {
    requirePermission(req, 'audit', ...MOD_ROLES);
    const { rows } = await db.query(`SELECT c.*, (SELECT count(*)::int FROM circle_members m WHERE m.circle_id = c.id) members FROM circles c ORDER BY c.track, c.level_band, c.name`);
    return { items: rows };
  });
  app.post('/api/v2/management/community/circles', async (req, reply) => {
    const me = requirePermission(req, 'audit', ...MOD_ROLES);
    const b = z.object({ slug: z.string().trim().regex(/^[a-z0-9-]{3,60}$/), name: z.string().trim().min(3).max(80), nameBn: z.string().trim().max(80).optional(),
      track: z.enum(TRACKS), levelBand: z.enum(['foundation', 'core', 'advanced']), description: z.string().trim().max(500).optional(),
      isActive: z.boolean().default(true) }).parse(req.body);
    const c = await db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`INSERT INTO circles (slug, name, name_bn, track, level_band, description, is_active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, name_bn = EXCLUDED.name_bn, track = EXCLUDED.track, level_band = EXCLUDED.level_band,
          description = EXCLUDED.description, is_active = EXCLUDED.is_active RETURNING *, (xmax = 0) created`,
        [b.slug, b.name, b.nameBn ?? null, b.track, b.levelBand, b.description ?? null, b.isActive, me.userId]);
      await audit(q, 'community', me.userId, c.created ? 'circle.create' : 'circle.update', 'circle', c.id, { after: b });
      return c;
    });
    return reply.status(c.created ? 201 : 200).send(c);
  });

  // ---------------- human mentors ----------------
  app.post('/api/v2/mentor/requests', async (req, reply) => {
    const me = user(req);
    const b = z.object({ subject: noContact(z.string().trim().min(3).max(80)), message: noContact(z.string().trim().min(10).max(2000)),
      questionId: z.string().uuid().optional(), myAttempt: noContact(z.string().trim().max(1000)).optional(),
      hintsSeen: z.number().int().min(0).max(5).optional(), language: z.enum(['bn', 'en']).default('bn') }).parse(req.body);
    // the app sends its own display language, which says nothing about a question typed in Bangla
    const language = /[\u0980-\u09FF]/.test(`${b.message} ${b.myAttempt ?? ''}`) ? 'bn' : b.language;
    const out = await db.tx(async (q) => {
      // the learner row may not have arrived yet (registration event in flight): create it here, unless deleted,
      // and hold it so the open-request cap is checked one request at a time
      if (!(await live(q, me.userId))) throw notFound('account');
      await q.query(`INSERT INTO learners (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [me.userId]);
      await q.query(`SELECT 1 FROM learners WHERE user_id = $1 FOR UPDATE`, [me.userId]);
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM mentor_requests WHERE learner_id = $1 AND status IN ('open', 'claimed', 'answered')`, [me.userId]);
      if (n.n >= MENTOR_OPEN_LIMIT) throw new AppError(429, 'too_many_open', `you already have ${MENTOR_OPEN_LIMIT} open questions with mentors; close one first`);
      const { rows: [r] } = await q.query<any>(`INSERT INTO mentor_requests (learner_id, subject, question_id, language, context) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [me.userId, b.subject, b.questionId ?? null, language, JSON.stringify({ myAttempt: b.myAttempt ?? null, hintsSeen: b.hintsSeen ?? 0 })]);
      await q.query(`INSERT INTO mentor_messages (request_id, author_type, author_id, body) VALUES ($1, 'learner', $2, $3)`, [r.id, me.userId, b.message]);
      return { id: r.id, status: 'open' };
    });
    return reply.status(201).send(out);
  });
  /** Who a mentor is to a learner: name, picture and university, never an id or contact details. */
  const MENTOR_CARD = `coalesce(e.display_name, p.display_name) mentor_name, p.avatar_url mentor_photo, coalesce(p.university, e.institution) mentor_university`;
  const cardJoin = (idColumn: string) => `LEFT JOIN people p ON p.user_id = ${idColumn} LEFT JOIN educators e ON e.user_id = ${idColumn} AND e.role = 'mentor'`;
  const mentorCard = (r: any) => ({ name: r.mentor_name ? redactContact(r.mentor_name) : 'Mentor', photoUrl: r.mentor_photo ?? null,
    university: r.mentor_university ? redactContact(r.mentor_university) : null });
  const thread = async (id: string) => (await db.query<any>(`SELECT m.id, m.author_type, m.body, m.at, ${MENTOR_CARD}
      FROM mentor_messages m ${cardJoin(`(CASE WHEN m.author_type = 'mentor' THEN m.author_id END)`)} WHERE m.request_id = $1 ORDER BY m.id`, [id])).rows
    .map((m) => ({
      id: String(m.id),
      from: m.author_type,
      authorType: m.author_type,
      authorName: m.author_type === 'mentor' ? mentorCard(m).name : 'You',
      mentor: m.author_type === 'mentor' ? mentorCard(m) : null,
      body: m.body,
      at: m.at,
      createdAt: m.at,
    }));
  const LEARNER_REQUEST = `SELECT r.id, r.subject, r.status, r.question_id, r.language, r.learner_rating, r.created_at, r.updated_at, r.mentor_id IS NOT NULL has_mentor, ${MENTOR_CARD}
    FROM mentor_requests r ${cardJoin('r.mentor_id')}`;
  const mapLearnerRequest = ({ has_mentor, mentor_name, mentor_photo, mentor_university, ...r }: any) => ({
    ...r,
    mentor: has_mentor ? mentorCard({ mentor_name, mentor_photo, mentor_university }) : null,
    mentorName: has_mentor ? mentorCard({ mentor_name }).name : null,
    questionId: r.question_id ?? null,
    rating: r.learner_rating ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at ?? r.created_at,
  });
  app.get('/api/v2/mentor/requests', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`${LEARNER_REQUEST} WHERE r.learner_id = $1 ORDER BY r.updated_at DESC LIMIT 50`, [me.userId]);
    const items = rows.map(mapLearnerRequest);
    return { items, requests: items };
  });
  app.get('/api/v2/mentor/requests/:id', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [r] } = await db.query<any>(`${LEARNER_REQUEST} WHERE r.id = $1 AND r.learner_id = $2`, [id, me.userId]);
    if (!r) throw notFound('request');
    const mapped = mapLearnerRequest(r);
    return { ...mapped, request: mapped, messages: await thread(id) };
  });
  app.post('/api/v2/mentor/requests/:id/messages', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { body } = z.object({ body: noContact(z.string().trim().min(1).max(2000)) }).parse(req.body);
    await db.tx(async (q) => {
      const { rows: [r] } = await q.query(`UPDATE mentor_requests SET status = CASE WHEN status = 'answered' THEN 'claimed' ELSE status END, updated_at = now()
        WHERE id = $1 AND learner_id = $2 AND status <> 'closed' RETURNING id`, [id, me.userId]);
      if (!r) throw notFound('open conversation');
      await q.query(`INSERT INTO mentor_messages (request_id, author_type, author_id, body) VALUES ($1, 'learner', $2, $3)`, [id, me.userId, body]);
    });
    return reply.status(201).send({ sent: true });
  });
  /** Reopens an ended session at any time, with the same mentor. If that mentor has left, it waits for a new one. */
  app.post('/api/v2/mentor/requests/:id/reconnect', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { body } = z.object({ body: noContact(z.string().trim().min(1).max(2000)) }).parse(req.body);
    const out = await db.tx(async (q) => {
      await q.query(`SELECT 1 FROM learners WHERE user_id = $1 FOR UPDATE`, [me.userId]);
      const { rows: [r] } = await q.query<any>(`SELECT status, mentor_id FROM mentor_requests WHERE id = $1 AND learner_id = $2 FOR UPDATE`, [id, me.userId]);
      if (!r) throw notFound('request');
      if (r.status !== 'closed') throw conflict('still_open', 'this session is still open');
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM mentor_requests WHERE learner_id = $1 AND status <> 'closed'`, [me.userId]);
      if (n.n >= MENTOR_OPEN_LIMIT) throw new AppError(429, 'too_many_open', `you already have ${MENTOR_OPEN_LIMIT} open questions with mentors; close one first`);
      const { rows: [gone] } = await q.query(`SELECT 1 FROM educators WHERE user_id = $1 AND role = 'mentor' AND status <> 'approved'
        UNION ALL SELECT 1 FROM deleted_learners WHERE user_id = $1`, [r.mentor_id]);
      const mentorId = gone ? null : r.mentor_id; const status = mentorId ? 'claimed' : 'open';
      await q.query(`UPDATE mentor_requests SET status = $2, mentor_id = $3, updated_at = now() WHERE id = $1`, [id, status, mentorId]);
      await q.query(`INSERT INTO mentor_messages (request_id, author_type, author_id, body) VALUES ($1, 'learner', $2, $3)`, [id, me.userId, body]);
      return { status, sameMentor: !!mentorId };
    });
    return reply.status(201).send(out);
  });
  app.post('/api/v2/mentor/requests/:id/rate', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(300).optional() }).parse(req.body);
    const { rows: [r] } = await db.query(`UPDATE mentor_requests SET learner_rating = $3, learner_comment = $4, status = 'closed', updated_at = now()
      WHERE id = $1 AND learner_id = $2 AND status IN ('answered', 'claimed', 'closed')
        AND EXISTS (SELECT 1 FROM mentor_messages m WHERE m.request_id = $1 AND m.author_type = 'mentor') RETURNING id`,
      [id, me.userId, b.rating, b.comment ? redactContact(b.comment) : null]);
    if (!r) throw new AppError(400, 'not_rateable', 'you can rate once a mentor has replied');
    return { status: 'closed', rating: b.rating };
  });

  /** A mentor who is also a learner can't handle their own question: it would let them answer and rate themselves. */
  const notOwn = async (id: string, mentorId: string) => {
    const { rows: [r] } = await db.query(`SELECT 1 FROM mentor_requests WHERE id = $1 AND learner_id = $2`, [id, mentorId]);
    if (r) throw new AppError(403, 'own_request', 'another mentor has to answer your own question');
  };
  app.get('/api/v2/management/mentor/requests', async (req) => {
    const me = await teach.mentor(req);
    const f = z.object({ status: z.enum(['open', 'claimed', 'answered', 'closed']).optional(), mine: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') }).parse(req.query);
    if (me.access && !me.access.admin?.includes('mentoring') && !me.access.mentor?.includes('all')) {
      const tab = f.mine ? 'mine' : f.status ?? 'all';
      if (!me.access.mentor?.includes(tab)) throw forbidden('your access does not include this mentor tab; ask your admin');
    }
    // "mine" without a status is every session the mentor still holds: a reply must not make it disappear
    const { rows } = await db.query(`SELECT r.id, r.subject, r.status, r.question_id, r.language, r.context, r.mentor_id, r.created_at, r.updated_at,
        r.learner_id = $3 own, (SELECT count(*)::int FROM mentor_messages m WHERE m.request_id = r.id) messages
      FROM mentor_requests r WHERE ($1::text IS NULL OR r.status = $1) AND (NOT $2 OR (r.mentor_id = $3 AND ($1::text IS NOT NULL OR r.status <> 'closed')))
      ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END, r.created_at LIMIT 100`, [f.status ?? null, f.mine, me.userId]);
    const { rows: [s] } = await db.query(`SELECT count(*) FILTER (WHERE status = 'open')::int open, count(*) FILTER (WHERE status = 'claimed')::int claimed,
        count(*) FILTER (WHERE status = 'answered')::int answered, round(avg(learner_rating)::numeric, 1)::float avg_rating,
        count(*) FILTER (WHERE status = 'claimed' AND mentor_id = $1)::int my_claimed,
        count(*) FILTER (WHERE status IN ('claimed', 'answered') AND mentor_id = $1)::int my_active,
        round((avg(learner_rating) FILTER (WHERE mentor_id = $1))::numeric, 1)::float my_rating,
        (SELECT count(*)::int FROM mentor_messages m WHERE m.author_type = 'mentor' AND m.author_id = $1) my_replies FROM mentor_requests`, [me.userId]);
    return { stats: s, items: rows };
  });
  app.get('/api/v2/management/mentor/requests/:id/messages', async (req) => {
    await teach.mentor(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [r] } = await db.query(`SELECT 1 FROM mentor_requests WHERE id = $1`, [id]); if (!r) throw notFound('request');
    return { messages: await thread(id) };
  });
  app.post('/api/v2/management/mentor/requests/:id/claim', async (req) => {
    const me = await teach.mentor(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await notOwn(id, me.userId);
    const { rows: [r] } = await db.query(`UPDATE mentor_requests SET status = 'claimed', mentor_id = $2, updated_at = now()
      WHERE id = $1 AND status = 'open' AND learner_id <> $2 RETURNING id`, [id, me.userId]);
    if (!r) throw conflict('not_open', 'already claimed or closed');
    return { status: 'claimed' };
  });
  app.post('/api/v2/management/mentor/requests/:id/reply', async (req, reply) => {
    const me = await teach.mentor(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { body } = z.object({ body: z.string().trim().min(1).max(4000) }).parse(req.body);
    await notOwn(id, me.userId);
    await db.tx(async (q) => {
      const { rows: [r] } = await q.query(`UPDATE mentor_requests SET status = 'answered', mentor_id = coalesce(mentor_id, $2), updated_at = now()
        WHERE id = $1 AND status IN ('open', 'claimed', 'answered') AND (mentor_id IS NULL OR mentor_id = $2) RETURNING id`, [id, me.userId]);
      if (!r) throw conflict('not_yours', 'closed, or claimed by another mentor');
      await q.query(`INSERT INTO mentor_messages (request_id, author_type, author_id, body) VALUES ($1, 'mentor', $2, $3)`, [id, me.userId, redactContact(body)]);
    });
    return reply.status(201).send({ status: 'answered' });
  });
  app.post('/api/v2/management/mentor/requests/:id/close', async (req) => {
    const me = await teach.mentor(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await notOwn(id, me.userId);
    return db.tx(async (q) => {
      const { rows: [r] } = await q.query(`UPDATE mentor_requests SET status = 'closed', updated_at = now() WHERE id = $1 AND status <> 'closed' RETURNING id`, [id]);
      if (!r) throw conflict('closed', 'already closed');
      await audit(q, 'community', me.userId, 'mentor_request.close', 'mentor_request', id);
      return { status: 'closed' };
    });
  });

  app.get('/ready', async () => ({ ok: true }));
  return { app, onEvent };
}
