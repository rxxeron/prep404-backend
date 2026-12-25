// Hints that are kept. The app writes the same request for the same question, so one good reply serves every learner after the first,
// without waking the AI server. Kept in Postgres: Redis holds the exam answers and never evicts, so hints must not fill it.
import { createHash } from 'node:crypto';
import type { Queryable } from '../../../packages/platform/src/db.ts';

/** How the app's hint button starts its message. */
export const HINT_REQUEST = 'Give exactly 3 short, progressive Socratic hints';
/** "Help me understand this question", its text and options, and the learner's choice if they made one, exactly as the practice screen writes it. */
const HELP_REQUEST = /^Help me understand this question\.\n[\s\S]+\n[^\n]{1,3}[).] ?[^\n]*(\nI chose [^\n]{1,3}\.)?$/;
const KEEP_DAYS = 90;                                        // an answer key can be corrected without a change to the question's text

/** The key of a request the app wrote, or null for anything a learner typed: that can depend on them, or hold something personal. */
export function hintKey(server: string, persona: string, body: string): string | null {
  const text = body.replace(/\r\n/g, '\n').trim();
  if (!text.startsWith(HINT_REQUEST) && !HELP_REQUEST.test(text)) return null;
  return createHash('sha256').update(JSON.stringify([server, persona, text])).digest('hex');
}

/** The button must bring all three hints; the other kind is one short reply. */
export const isWhole = (request: string, reply: string) =>
  request.startsWith(HINT_REQUEST) ? /HINT\s*1[\s\S]*HINT\s*2[\s\S]*HINT\s*3/i.test(reply) : reply.trim().length >= 20;

export async function findHint(db: Queryable, key: string, now: Date): Promise<string | undefined> {
  const { rows } = await db.query<any>(`UPDATE saved_hints SET uses = uses + 1 WHERE key = $1 AND created_at > $2 RETURNING body`,
    [key, new Date(now.getTime() - KEEP_DAYS * 86_400_000)]);
  return rows[0]?.body;
}
export const keepHint = (db: Queryable, key: string, body: string, model: string, now: Date) =>
  db.query(`INSERT INTO saved_hints (key, body, model, created_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, model = EXCLUDED.model, uses = 0, created_at = EXCLUDED.created_at`, [key, body, model, now]);
/** A learner disliked or reported this reply: the next one to ask gets a new hint. Only while it is still the kept one. */
export const dropHint = (db: Queryable, key: string, body: string) => db.query(`DELETE FROM saved_hints WHERE key = $1 AND body = $2`, [key, body]);

const bare = (t: string) => t.replace(/\\(?:left|right|,|;|!|quad|displaystyle|text|mathrm)/g, '').replace(/\\dfrac/g, '\\frac').replace(/[\s${}()]/g, '').toLowerCase();
/** A hint may show a formula, but not one that ends in an option: "lim (1 + 1/n)^n = e" is the answer when e is one. Only the end is
 *  taken off. A value the question gives itself stays. */
export function withoutOptions(request: string, reply: string): string {
  const [asked = '', rest = ''] = request.slice(request.indexOf('Question:')).split(/\nOptions:\n/);
  const options = new Set(rest.split('\n').map((l) => bare(l.replace(/^\s*\S{1,2}[).]\s*/, ''))).filter(Boolean)); if (!options.size) return reply;
  const given = bare(asked);
  return reply.replace(/(\$\$?)([^$]+)\1/g, (whole, mark: string, formula: string) => {
    const at = Math.max(formula.lastIndexOf('='), formula.lastIndexOf('\\approx')); if (at < 1) return whole;
    const end = formula.slice(at).replace(/^(?:=|\\approx)/, '');
    return options.has(bare(end)) && !given.includes(`=${bare(end)}`) ? `${mark}${formula.slice(0, at).trim()}${mark}` : whole;
  });
}
