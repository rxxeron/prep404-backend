// Paper cache: an exam start is one small write and no question reads.
//
// A published question version and a published exam version never change, so they can be cached without
// invalidation. Each instance keeps them in memory; Redis holds a copy so a fresh instance fills from Redis, not
// Postgres; only a cold Redis falls back to the database, and then once per key (single-flight), however many
// learners arrive in the same second.
//
//   fixed exam paper   exam_id@version  → items (no key) + key            memory → Redis → Postgres
//   question version   question_id@ver  → stem, options, key              memory (bounded) → Postgres, in one batch
//   exam settings      exam_id          → window, limits, version          memory, 2 s (cancel / reschedule show up fast)
//   draw pool          subject          → ids of current, unreserved ones, the most trusted first   memory, 15 s (dynamic papers)
import type { Queryable } from '../../../packages/platform/src/db.ts';
import { NOT_HELD } from './pools.ts';
import type { KV } from '../../../packages/platform/src/kv.ts';

export interface Version { questionId: string; version: number; topicId: number; subjectCode: string; passageId: string | null;
  stem: string; options: { pos: number; body: string }[]; correctOption: number; explanation: string | null }
export interface PublicItem { position: number; questionId: string; version: number; stem: string; passageId: string | null; options: { pos: number; body: string }[] }
export interface CachedPaper { examId: string; version: number; items: PublicItem[]; versions: Version[] }
export type Ref = { questionId: string; version: number };

/** What a learner may see: never the key or the explanation. */
export const publicItem = (v: Version, position: number): PublicItem =>
  ({ position, questionId: v.questionId, version: v.version, stem: v.stem, passageId: v.passageId, options: v.options });
const fromRow = (r: any): Version => ({ questionId: r.question_id, version: r.version, topicId: r.topic_id, subjectCode: r.subject_code,
  passageId: r.passage_id, stem: r.stem, options: typeof r.options === 'string' ? JSON.parse(r.options) : r.options,
  correctOption: r.correct_option, explanation: r.explanation });
const VERSION_COLS = `question_id, version, topic_id, subject_code, passage_id, stem, options, correct_option, explanation`;

export function paperCache(deps: { db: Queryable; kv: KV; now: () => Date; maxVersions?: number; examTtlMs?: number; poolTtlMs?: number }) {
  const { db, kv, now } = deps;
  const papers = new Map<string, CachedPaper>();
  const versions = new Map<string, Version>();                         // insertion order = LRU order
  const exams = new Map<string, { at: number; row: any }>();
  const pools = new Map<string, { at: number; levels: Ref[][] }>();
  let poolGen = 0;                                                     // bumped by forgetPools(); a fill started earlier is not kept
  const inflight = new Map<string, Promise<unknown>>();
  const pending = new Map<string, Promise<Version[]>>();  // question versions being fetched
  const stats = { dbPaperLoads: 0, dbVersionLoads: 0, dbExamLoads: 0, dbPoolLoads: 0, redisHits: 0 };
  const maxVersions = deps.maxVersions ?? 50_000;

  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const hit = inflight.get(key) as Promise<T> | undefined; if (hit) return hit;
    const p = fn().finally(() => inflight.delete(key)); inflight.set(key, p); return p;
  };
  const remember = (v: Version) => {
    const k = `${v.questionId}@${v.version}`; versions.delete(k); versions.set(k, v);
    if (versions.size > maxVersions) versions.delete(versions.keys().next().value!);
  };
  const redisKey = (examId: string, version: number) => `paper2:${examId}:${version}`;     // 2: copies made before the reading texts were linked are not used

  /** Called from exam.published with the paper the event carries: warm before anyone can start. */
  async function put(examId: string, version: number, vs: (Version & { position: number })[]) {
    const sorted = [...vs].sort((a, b) => a.position - b.position);
    const p: CachedPaper = { examId, version, versions: sorted, items: sorted.map((v) => publicItem(v, v.position)) };
    papers.set(`${examId}@${version}`, p); sorted.forEach(remember);
    await kv.hset(redisKey(examId, version), { json: JSON.stringify(p) }, 14 * 86_400).catch(() => {});
  }

  /** The fixed paper of one exam version. */
  /** A Redis copy is used only if it is the paper it claims to be (exam, version, matching non-empty lists). */
  const validPaper = (p: any, examId: string, version: number): p is CachedPaper =>
    !!p && p.examId === examId && p.version === version && Array.isArray(p.items) && Array.isArray(p.versions) && p.items.length > 0
    && p.items.length === p.versions.length && p.versions.every((v: any, i: number) => v && v.questionId === p.items[i]?.questionId
      && Number.isInteger(v.correctOption) && Array.isArray(v.options));

  /** `q`: the caller's transaction connection, so a grader holding a connection never waits for a second one. */
  function fixed(examId: string, version: number, q: Queryable = db): Promise<CachedPaper> {
    const k = `${examId}@${version}`; const hit = papers.get(k); if (hit) return Promise.resolve(hit);
    return once(`paper:${k}`, async () => {
      const cached = await kv.hgetall(redisKey(examId, version)).catch(() => ({} as Record<string, string>));
      let fromRedis: unknown = null; try { fromRedis = cached.json ? JSON.parse(cached.json) : null; } catch { fromRedis = null; }
      if (validPaper(fromRedis, examId, version)) { stats.redisHits++; papers.set(k, fromRedis); fromRedis.versions.forEach(remember); return fromRedis; }
      stats.dbPaperLoads++;
      const { rows } = await q.query<any>(`SELECT ei.position, ${VERSION_COLS.split(', ').map((c) => 'v.' + c).join(', ')} FROM exam_items ei
        JOIN question_versions v ON v.question_id = ei.question_id AND v.version = ei.version
        WHERE ei.exam_id = $1 AND ei.exam_version = $2 ORDER BY ei.position`, [examId, version]);
      if (!rows.length) throw new Error(`no paper for exam ${k}`);
      const vs = rows.map((r) => ({ ...fromRow(r), position: r.position as number }));
      await put(examId, version, vs);
      return papers.get(k)!;
    });
  }

  /** Full versions for a list of refs, in the given order; whatever is missing is read in one query. */
  async function versionsOf(refs: Ref[], q: Queryable = db): Promise<Version[]> {
    // results for this request are kept here, not only in the LRU, which may evict them before we read them back
    const local = new Map<string, Version>();
    for (const r of refs) { const v = versions.get(`${r.questionId}@${r.version}`); if (v) local.set(`${r.questionId}@${r.version}`, v); }
    // one batch per set of keys nobody is fetching yet; requests that need a key already on its way wait for that batch
    const key = (r: Ref) => `${r.questionId}@${r.version}`;
    const missing = refs.filter((r) => !local.has(key(r)) && !pending.has(key(r)));
    if (missing.length) {
      stats.dbVersionLoads++;
      const load = q.query<any>(`SELECT ${VERSION_COLS} FROM question_versions
        WHERE (question_id, version) IN (SELECT * FROM unnest($1::uuid[], $2::int[]))`, [missing.map((r) => r.questionId), missing.map((r) => r.version)])
        .then(({ rows }) => { const vs = rows.map(fromRow); vs.forEach(remember); return vs; })
        .finally(() => missing.forEach((r) => pending.delete(key(r))));
      missing.forEach((r) => pending.set(key(r), load));
    }
    const waits = [...new Set(refs.filter((r) => !local.has(key(r))).map((r) => pending.get(key(r))).filter(Boolean))] as Promise<Version[]>[];
    for (const vs of await Promise.all(waits)) for (const v of vs) local.set(`${v.questionId}@${v.version}`, v);
    return refs.map((r) => { const v = local.get(`${r.questionId}@${r.version}`);
      if (!v) throw new Error(`question version ${r.questionId}@${r.version} is missing`); return v; });
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** Exam settings for a start: a 2-second copy (cancellation and rescheduling take effect within that). Accepts UUID or slug. */
  function exam(examIdOrSlug: string): Promise<any> {
    const hit = exams.get(examIdOrSlug); if (hit && Date.now() - hit.at < (deps.examTtlMs ?? 2_000)) return Promise.resolve(hit.row);
    return once(`exam:${examIdOrSlug}`, async () => {
      stats.dbExamLoads++;
      const byUuid = UUID_RE.test(examIdOrSlug);
      const { rows: [row] } = await db.query<any>(
        byUuid ? `SELECT * FROM exam_projection WHERE exam_id = $1` : `SELECT * FROM exam_projection WHERE slug = $1`,
        [examIdOrSlug],
      );
      const entry = { at: Date.now(), row: row ?? null };
      exams.set(examIdOrSlug, entry);
      if (row?.exam_id && row.exam_id !== examIdOrSlug) exams.set(row.exam_id, entry);
      return row ?? null;
    });
  }
  const forgetExam = (examId: string) => {
    const hit = exams.get(examId);
    exams.delete(examId);
    if (hit?.row?.slug) exams.delete(hit.row.slug);
  };

  /** Current versions of a subject that sit in no open fixed exam: what a dynamic paper may draw `need` questions from.
   *  The most trusted ones, as long as there are enough of them for papers to differ. */
  async function pool(subjectCode: string, need = 1): Promise<Ref[]> {
    const levels = await poolLevels(subjectCode);
    return levels.find((refs) => refs.length >= need * 4) ?? levels.at(-1)!;
  }
  /** By trust: checked twice, then those and the trusted ones, then all. */
  function poolLevels(subjectCode: string): Promise<Ref[][]> {
    const hit = pools.get(subjectCode); if (hit && Date.now() - hit.at < (deps.poolTtlMs ?? 15_000)) return Promise.resolve(hit.levels);
    const gen = poolGen;
    return once(`pool:${subjectCode}:${gen}`, async () => {
      stats.dbPoolLoads++;
      // ids only: a subject holds tens of thousands of questions, and reading their text here stalled the whole service
      const { rows } = await db.query<any>(`SELECT b.question_id, b.version, b.trust FROM question_versions b WHERE b.is_current AND b.subject_code = $2 AND ${NOT_HELD}
        AND NOT EXISTS (SELECT 1 FROM exam_items ei JOIN exam_projection p ON p.exam_id = ei.exam_id
          WHERE ei.question_id = b.question_id AND ei.exam_version = p.version AND p.status IN ('scheduled', 'live') AND p.closes_at > $1)`, [now(), subjectCode]);
      const levels = [2, 1, 0].map((least) => rows.filter((r) => r.trust >= least).map((r) => ({ questionId: r.question_id, version: r.version })));
      if (gen === poolGen) pools.set(subjectCode, { at: Date.now(), levels });   // a change landed meanwhile: don't keep it
      return levels;
    });
  }
  /** A bank change (approve, withdraw, a fixed exam reserving questions) makes the next draw re-read the pool. */
  const forgetPools = () => { poolGen++; pools.clear(); };

  return { put, fixed, versionsOf, exam, forgetExam, pool, forgetPools, stats };
}
export type PaperCache = ReturnType<typeof paperCache>;
