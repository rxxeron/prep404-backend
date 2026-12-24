// What a learner has been shown before, in any mode. Seeing a question means seeing every copy of it, so everything here goes by family.
import type { Queryable } from '../../../packages/platform/src/db.ts';

const key = (id: string) => `coalesce((SELECT sf.family_id FROM question_families sf WHERE sf.question_id = ${id}), ${id})`;
/** The families this learner was shown outside `ref` (a session, attempt or test), with the first and the last time. */
export async function seenFamilies(q: Queryable, userId: string, ref: string | null = null): Promise<Map<string, { first: Date; last: Date }>> {
  const { rows } = await q.query<{ family: string; first: Date; last: Date }>(`SELECT ${key('s.question_id')} family, min(s.at) first, max(s.at) last FROM seen_questions s WHERE s.user_id = $1 AND ($2::uuid IS NULL OR s.ref IS DISTINCT FROM $2) GROUP BY 1`, [userId, ref]);
  return new Map(rows.map((r) => [r.family, { first: new Date(r.first), last: new Date(r.last) }]));
}
export async function familiesFor(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  const { rows } = await q.query<any>(`SELECT x.id, coalesce(f.family_id, x.id) family FROM unnest($1::uuid[]) x(id) LEFT JOIN question_families f ON f.question_id = x.id`, [ids]);
  return new Map(rows.map((r) => [r.id, r.family]));
}
/** Marks the answers that say something about knowing: the question, and every copy of it, was new to this learner, and no hint or tutor
 *  helped before the answer. Of two copies in one paper only the first counts. `answeredAt`: when, for answers that were final at once. */
export async function markFresh<T extends { questionId: string }>(q: Queryable, userId: string, ref: string, items: T[], answeredAt: (Date | string | null)[] = []): Promise<(T & { fresh: boolean })[]> {
  const [seen, family] = [await seenFamilies(q, userId, ref), await familiesFor(q, items.map((i) => i.questionId))]; const here = new Set<string>();
  return items.map((i, n) => { const f = family.get(i.questionId) ?? i.questionId; const before = seen.get(f)?.first; const mine = answeredAt[n] ? new Date(answeredAt[n]!) : null;
    const fresh = (!before || (!!mine && before > mine)) && !here.has(f); here.add(f); return { ...i, fresh }; });
}
