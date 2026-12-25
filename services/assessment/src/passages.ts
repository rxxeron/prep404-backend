// The text a reading or cloze question belongs to. A passage never changes once it is saved, so a text that was read once is kept.
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { PassageSaved } from '../../../packages/platform/src/contracts.ts';

export function passageTexts(db: Db, most = 2_000) {
  const known = new Map<string, string>();
  return {
    /** `q`: the caller's connection; inside a transaction a second one is never waited for. Adds `passage` to each question that has one. A text that did not arrive yet is left out, never invented. */
    async attach<T extends { passageId?: string | null }>(items: T[], q: Queryable = db): Promise<(T & { passage?: string })[]> {
      if (known.size > most) known.clear();
      const missing = [...new Set(items.map((i) => i.passageId).filter((p): p is string => !!p && !known.has(p)))];
      if (missing.length) {
        const { rows } = await q.query<{ id: string; body: string }>(`SELECT id, body FROM passages WHERE id = ANY($1::uuid[])`, [missing]);
        for (const r of rows) known.set(r.id, r.body);
      }
      return items.map((i) => { const passage = i.passageId ? known.get(i.passageId) : undefined; return passage ? { ...i, passage } : i; });
    },
    async onSaved(q: Queryable, payload: unknown) {
      const p = PassageSaved.parse(payload); const text = [p.title, p.instructions, p.body, p.wordBox.length ? `Words: ${p.wordBox.join(', ')}` : null].filter(Boolean).join('\n\n');
      await q.query(`INSERT INTO passages (id, body) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [p.passageId, text]);
    },
  };
}
