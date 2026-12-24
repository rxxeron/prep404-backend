// Milestone maps: which topics belong together for one exam, and in what groups a learner proves them. The server drafts a map from the
// exam's subjects and the curriculum; learners only get one that staff approved.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit, emit } from '../../../packages/platform/src/events.ts';
import { AppError, notFound, requirePermission } from '../../../packages/platform/src/http.ts';
import { Milestones, MilestoneMapApproved, Topics } from '../../../packages/platform/src/contracts.ts';

type Milestone = z.infer<typeof Milestones>[number];
const parsed = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
const MOST = 8, TOPICS = 12;                                 // a check asks at least two questions per topic and at most 25 in all

/** Every subject gets milestones by its share of the marks, at least one, eight in all; its chapters stay in their order. */
export function draftMap(sections: { subject: string; subjectBn?: string; count: number; chapters: { name: string; nameBn: string | null; topics: number[] }[] }[]): Milestone[] {
  const usable = sections.map((s) => ({ ...s, chapters: s.chapters.filter((c) => c.topics.length) })).filter((s) => s.chapters.length); const total = usable.reduce((n, s) => n + s.count, 0); const out: Milestone[] = [];
  const parts = usable.map((s) => 1); const room = () => MOST - parts.reduce((a, b) => a + b, 0);
  while (room() > 0) { let best = -1, need = 0; usable.forEach((s, i) => { const want = Math.max((s.count / total) * MOST, s.chapters.reduce((n, c) => n + c.topics.length, 0) / TOPICS) - parts[i]!; if (parts[i]! < s.chapters.length && want > need) { need = want; best = i; } }); if (best < 0) break; parts[best]!++; }
  usable.forEach((s, i) => { const all = s.chapters.reduce((n, c) => n + c.topics.length, 0); let group: typeof s.chapters = [], done = 0;
    for (const [k, c] of s.chapters.entries()) { group.push(c); done += c.topics.length; const made = out.filter((m) => m.id.startsWith(`${i + 1}-`)).length;
      const left = s.chapters.length - k - 1; if (left === 0 || (made < parts[i]! - 1 && (done >= (all * (made + 1)) / parts[i]! || left === parts[i]! - 1 - made))) {
        const name = (bn: boolean) => { const names = group.map((g) => (bn && g.nameBn) || g.name); const text = names.length > 1 ? `${names[0]} – ${names.at(-1)}` : names[0]!; return `${(bn && s.subjectBn) || s.subject}: ${text}`.slice(0, 120); };
        out.push({ id: `${i + 1}-${made + 1}`, title: { en: name(false), bn: name(true) }, topicIds: group.flatMap((g) => g.topics) }); group = []; } } });
  return out;
}

export function milestoneMaps(app: FastifyInstance, deps: { db: Db; uuid: (key: string) => string }) {
  const { db } = deps; const ROLES = ['content_lead', 'admin'] as const;
  async function examOf(q: Queryable, code: string) {
    const { rows } = await q.query<any>(`SELECT s.name subject, x.count, coalesce((SELECT json_agg(json_build_object('name', c.name, 'nameBn', c.name_bn, 'topics', coalesce((SELECT json_agg(t.id ORDER BY t.sort_order, t.id) FROM topics t
        WHERE t.chapter_id = c.id AND EXISTS (SELECT 1 FROM questions qn WHERE qn.topic_id = t.id AND qn.status = 'approved')), '[]')) ORDER BY c.paper NULLS FIRST, c.sort_order, c.id) FROM chapters c WHERE c.subject_id = s.id), '[]') chapters
      FROM blueprint_sections x JOIN subjects s ON s.id = x.subject_id WHERE x.blueprint_code = $1 ORDER BY x.position`, [code]);
    if (!rows.length) throw notFound('blueprint'); return rows.map((r) => ({ ...r, chapters: parsed(r.chapters) }));
  }
  /** The map as staff left it, or a draft nobody has saved yet. */
  app.get('/api/v2/management/milestone-maps/:code', async (req) => {
    requirePermission(req, 'blueprints', ...ROLES); const { code } = z.object({ code: z.string().max(64) }).parse(req.params);
    const { rows: [m] } = await db.query<any>(`SELECT * FROM milestone_maps WHERE blueprint_code = $1`, [code]);
    if (m) return { blueprintCode: code, version: m.version, approvedVersion: m.approved, milestones: parsed(m.milestones), draft: false };
    return { blueprintCode: code, version: 0, approvedVersion: null, milestones: draftMap(await examOf(db, code)), draft: true };
  });
  app.put('/api/v2/management/milestone-maps/:code', async (req) => {
    const me = requirePermission(req, 'blueprints', ...ROLES); const { code } = z.object({ code: z.string().max(64) }).parse(req.params);
    const b = z.object({ version: z.number().int().min(0), milestones: Milestones }).parse(req.body);
    return db.tx(async (q) => {
      const known = new Set((await examOf(q, code)).flatMap((s: any) => s.chapters.flatMap((c: any) => c.topics as number[]))); const stranger = b.milestones.flatMap((m) => m.topicIds).find((t) => !known.has(t));
      if (stranger !== undefined) throw new AppError(400, 'unknown_topic', `topic ${stranger} is not part of this exam's subjects`);
      const { rows: [m] } = await q.query<any>(`INSERT INTO milestone_maps (blueprint_code, version, milestones, updated_by) SELECT $1, 1, $2, $3 WHERE $4 = 0
        ON CONFLICT DO NOTHING RETURNING version`, [code, JSON.stringify(b.milestones), me.userId, b.version]);
      const { rows: [n] } = m ? { rows: [m] } : await q.query<any>(`UPDATE milestone_maps SET milestones = $2, updated_by = $3, updated_at = now(), version = version + 1 WHERE blueprint_code = $1 AND version = $4 RETURNING version`, [code, JSON.stringify(b.milestones), me.userId, b.version]);
      if (!n) throw new AppError(409, 'changed_meanwhile', 'somebody else saved this map in the meantime: load it again');
      await audit(q, 'content', me.userId, 'milestone_map.save', 'blueprint', code, { after: { version: n.version, milestones: b.milestones.length } }); return { blueprintCode: code, version: n.version };
    });
  });
  /** From now on learners work with this version. */
  app.post('/api/v2/management/milestone-maps/:code/approve', async (req) => {
    const me = requirePermission(req, 'blueprints', ...ROLES); const { code } = z.object({ code: z.string().max(64) }).parse(req.params); const { version } = z.object({ version: z.number().int().min(1) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [m] } = await q.query<any>(`UPDATE milestone_maps SET approved = version WHERE blueprint_code = $1 AND version = $2 RETURNING version, milestones`, [code, version]);
      if (!m) throw new AppError(409, 'changed_meanwhile', 'this is not the newest version of the map: load it again');
      await emit(q, Topics.milestoneMapApproved, deps.uuid(`milestone_map:${code}`), MilestoneMapApproved.parse({ blueprintCode: code, version, milestones: parsed(m.milestones) }));
      await audit(q, 'content', me.userId, 'milestone_map.approve', 'blueprint', code, { after: { version } }); return { blueprintCode: code, approvedVersion: version };
    });
  });
}
