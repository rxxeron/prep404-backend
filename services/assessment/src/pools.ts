// Keeps the families of the trusted questions, and holds some of them back: only milestone checks may show those, so that passing a
// check means knowing the topic and not remembering the question.
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { requirePermission } from '../../../packages/platform/src/http.ts';
import { QuestionsHeld, Topics } from '../../../packages/platform/src/contracts.ts';
import type { settingsStore } from '../../../packages/platform/src/settings.ts';
import { familiesOf, isHeld, type Text } from './families.ts';

const ID = '00000000-0000-4000-8000-0000000f0041';
const parsed = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

export function questionPools(app: FastifyInstance, deps: { db: Db; cfg: ReturnType<typeof settingsStore> }) {
  const { db, cfg } = deps;

  /** One subject at a time. A topic holds questions back once it has enough families, and only ones that no paper has ever printed and
   *  whose copies agree on the answer. A family that practice may have shown never becomes a check question again, except when its
   *  topic grows past the limit: then the first split is made. */
  async function subject(code: string): Promise<{ families: number; held: number }> {
    const s = await cfg.get('learning.pools');
    // read and compared outside the transaction: it takes a moment, and nobody has to wait for it
    const { rows } = await db.query<any>(`SELECT v.question_id, v.topic_id, v.stem, v.options, v.correct_option FROM question_versions v
      WHERE v.subject_code = $1 AND v.is_current AND v.topic_sure AND v.trust > 0 AND v.passage_id IS NULL`, [code]);
    const texts: Text[] = rows.map((r) => ({ id: r.question_id, subject: code, topicId: r.topic_id, stem: r.stem, options: parsed(r.options), key: r.correct_option }));
    const families = familiesOf(texts, s.similarity);
    const { rows: shown } = await db.query<any>(`SELECT DISTINCT i.question_id FROM exam_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE v.subject_code = $1
      UNION SELECT l.question_id FROM question_levels l JOIN question_versions v ON v.question_id = l.question_id AND v.is_current WHERE v.subject_code = $1`, [code]);
    const { rows: before } = await db.query<any>(`SELECT f.question_id, f.family_id, f.topic_id, f.pool, f.key_conflict FROM question_families f JOIN question_versions v ON v.question_id = f.question_id AND v.is_current WHERE v.subject_code = $1`, [code]);
    const old = new Map(before.map((b) => [b.question_id as string, b])); const printed = new Set(shown.map((r) => r.question_id as string));
    const members = new Map<string, Text[]>(); const perTopic = new Map<number, Set<string>>(); const splitBefore = new Set(before.filter((b) => b.pool === 'check').map((b) => b.topic_id as number));
    for (const q of texts) { const f = families.get(q.id)!.family; (members.get(f) ?? members.set(f, []).get(f)!).push(q); (perTopic.get(q.topicId) ?? perTopic.set(q.topicId, new Set()).get(q.topicId)!).add(f); }
    const next = new Map<string, { family: string; topic: number; pool: 'practice' | 'check'; conflict: boolean }>(); let held = 0;
    for (const [f, qs] of members) {
      const conflict = families.get(qs[0]!.id)!.conflict; const open = splitBefore.has(qs[0]!.topicId) && qs.some((q) => old.get(q.id)?.pool === 'practice');
      const check = !conflict && !open && !qs.some((q) => printed.has(q.id)) && qs.every((q) => perTopic.get(q.topicId)!.size >= s.minFamilies) && isHeld(f, s.checkShare);
      if (check) held++;
      for (const q of qs) next.set(q.id, { family: f, topic: q.topicId, pool: check ? 'check' : 'practice', conflict });
    }
    const changed = [...next].filter(([id, n]) => { const o = old.get(id); return !o || o.family_id !== n.family || o.topic_id !== n.topic || o.pool !== n.pool || o.key_conflict !== n.conflict; });
    const gone = before.filter((b) => !next.has(b.question_id)).map((b) => b.question_id as string);
    if (changed.length || gone.length) await db.tx(async (q: Queryable) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('question-pools'))`);
      if (gone.length) await q.query(`DELETE FROM question_families WHERE question_id = ANY($1::uuid[])`, [gone]);
      for (let i = 0; i < changed.length; i += 2000) { const c = changed.slice(i, i + 2000);
        await q.query(`INSERT INTO question_families (question_id, family_id, topic_id, pool, key_conflict) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::text[], $5::boolean[])
          ON CONFLICT (question_id) DO UPDATE SET family_id = EXCLUDED.family_id, topic_id = EXCLUDED.topic_id, pool = EXCLUDED.pool, key_conflict = EXCLUDED.key_conflict`,
          [c.map(([id]) => id), c.map(([, n]) => n.family), c.map(([, n]) => n.topic), c.map(([, n]) => n.pool), c.map(([, n]) => n.conflict)]); }
      const hold = changed.filter(([id, n]) => n.pool === 'check' && old.get(id)?.pool !== 'check').map(([id]) => id);
      const free = [...changed.filter(([id, n]) => n.pool !== 'check' && old.get(id)?.pool === 'check').map(([id]) => id), ...before.filter((b) => b.pool === 'check' && !next.has(b.question_id)).map((b) => b.question_id as string)];
      if (hold.length || free.length) await emit(q, Topics.questionsHeld, ID, QuestionsHeld.parse({ hold, free }));
    });
    return { families: members.size, held };
  }
  async function refresh() {
    const { rows } = await db.query<{ code: string }>(`SELECT DISTINCT subject_code code FROM question_versions WHERE is_current AND trust > 0 ORDER BY 1`);
    const out: Record<string, { families: number; held: number }> = {}; for (const { code } of rows) out[code] = await subject(code); return out;
  }

  /** For staff: is the bank ready for milestones? Counts families, not rows. Also the copies that disagree on the answer. */
  app.get('/api/v2/management/start-test/bank', async (req) => {
    requirePermission(req, ['blueprints', 'questions', 'exams'], 'content_lead', 'admin', 'analyst');
    const s = await cfg.get('learning.pools');
    const { rows: topics } = await db.query<any>(`SELECT v.subject_code "subjectCode", v.topic_id "topicId", count(*)::int questions, count(DISTINCT f.family_id)::int families,
        count(DISTINCT f.family_id) FILTER (WHERE f.pool = 'check')::int "checkFamilies", count(DISTINCT f.family_id) FILTER (WHERE f.pool = 'check' AND v.trust = 2)::int "checkedTwice",
        count(DISTINCT f.family_id) FILTER (WHERE (v.stem || v.options::text) !~ '[ঀ-৿]')::int english,
        count(*) FILTER (WHERE l.level = 'easy')::int easy, count(*) FILTER (WHERE l.level = 'medium')::int medium, count(*) FILTER (WHERE l.level = 'hard')::int hard
      FROM question_families f JOIN question_versions v ON v.question_id = f.question_id AND v.is_current LEFT JOIN question_levels l ON l.question_id = f.question_id GROUP BY 1, 2 ORDER BY 1, families DESC`);
    const { rows: noTopic } = await db.query<any>(`SELECT subject_code "subjectCode", count(*)::int questions FROM question_versions WHERE is_current AND NOT topic_sure GROUP BY 1 ORDER BY 1`);
    const { rows: conflicts } = await db.query<any>(`SELECT f.family_id "familyId", json_agg(json_build_object('questionId', v.question_id, 'stem', left(v.stem, 300), 'correctOption', v.correct_option,
        'options', v.options) ORDER BY v.question_id) questions FROM question_families f JOIN question_versions v ON v.question_id = f.question_id AND v.is_current WHERE f.key_conflict GROUP BY 1 ORDER BY 1 LIMIT 200`);
    return { minFamilies: s.minFamilies, topics: topics.map((t) => ({ ...t, enough: t.families >= s.minFamilies })), withoutTopic: noTopic, conflicts: conflicts.map((c) => ({ ...c, questions: parsed(c.questions) })) };
  });
  return { refresh };
}
/** For the pickers: `b` is the question row. Check questions are shown by checks alone. */
export const NOT_HELD = `NOT EXISTS (SELECT 1 FROM question_families hf WHERE hf.question_id = b.question_id AND hf.pool = 'check')`;
