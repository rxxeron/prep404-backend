// Question families: the same question copied from two books, typed a little differently or with its options in another order. Seeing one
// member is seeing them all. No I/O here.
import { createHash } from 'node:crypto';

export interface Text { id: string; subject: string; topicId: number; stem: string; options: { pos: number; body: string }[]; key: number }
const SUP: Record<string, string> = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-' };
/** The same text for "3.3 × 10⁻² M" and "$3.3 \times 10^{-2}\text{ M}$". */
export const plain = (t: string) => t.toLowerCase().replace(/[⁰¹²³⁴-⁹⁻]/g, (c) => SUP[c]!).replace(/\\(text|mathrm|mathbf|left|right|displaystyle|quad|,|;|!|~)/g, ' ').replace(/\\times/g, '×').replace(/\\d?frac/g, '/').replace(/\\/g, ' ')
  .replace(/−/g, '-').replace(/[°]|\^\s*\{?\s*circ\s*\}?/g, ' deg ').replace(/[$^{}~]/g, ' ').replace(/\s+/g, ' ').trim();
const squeezed = (t: string) => plain(t).replace(/[^\p{L}\p{M}\p{N}+\-=/×<>|√π]/gu, '');
/** Words that carry no meaning of their own in a question. */
const SMALL = new Set(['the', 'what', 'which', 'following', 'one', 'and', 'for', 'then', 'that', 'this', 'are', 'was', 'has', 'been', 'will', 'its', 'with', 'from', 'find', 'value', 'out']);
const words = (t: string) => new Set((plain(t).match(/\p{L}[\p{L}\p{M}]{2,}/gu) ?? []).filter((w) => !SMALL.has(w)));
/** Numbers and signs decide what is asked: "sin x" and "tan x", or 5 m and 6 m, are different questions. */
const numbers = (t: string) => (plain(t).match(/\d+(?:\.\d+)?/g) ?? []).sort().join(' ');
const FUNCTIONS = /\b(?:(?:sin|cos|tan|cot|sec|cosec|csc|log|ln|lim|int|sum)(?![a-z])|(?:not|except|incorrect|wrong|synonym|antonym|opposite|maximum|minimum|always|never|noun|pronoun|verb|adverb|adjective|active|passive)\b)/g;
const marks = (t: string) => (plain(t).match(FUNCTIONS) ?? []).sort().join(' ');
export const optionsKey = (q: Text) => createHash('md5').update(`${q.subject}|${q.options.map((o) => squeezed(o.body)).sort().join('|')}`).digest('hex');
export const sameAnswer = (a: Text, b: Text) => { const of = (q: Text) => squeezed(q.options.find((o) => o.pos === q.key)?.body ?? ''); return of(a) === of(b); };

/** For two questions with the same options: are they the same question? */
export function sameQuestion(a: Text, b: Text, similarity: number): boolean {
  if (squeezed(a.stem) === squeezed(b.stem)) return true;
  if (numbers(a.stem) !== numbers(b.stem) || marks(a.stem) !== marks(b.stem)) return false;
  const x = words(a.stem), y = words(b.stem); if (!x.size || !y.size) return false;
  const both = [...x].filter((w) => y.has(w)).length;
  return both / (x.size + y.size - both) >= similarity;
}

/** Groups questions of one subject. A family is named after its smallest question id, so the name does not depend on the order. */
export function familiesOf(all: Text[], similarity: number): Map<string, { family: string; conflict: boolean }> {
  const parent = new Map(all.map((q) => [q.id, q.id]));
  const root = (id: string): string => { let r = id; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(id, r); return r; };
  const byOptions = new Map<string, Text[]>(); for (const q of all) { const k = optionsKey(q); (byOptions.get(k) ?? byOptions.set(k, []).get(k)!).push(q); }
  const conflicts = new Set<string>();
  for (const group of byOptions.values()) for (let i = 1; i < group.length; i++) for (let j = 0; j < i; j++) {
    const a = group[i]!, b = group[j]!; if (!sameQuestion(a, b, similarity)) continue;
    if (!sameAnswer(a, b)) { conflicts.add(a.id); conflicts.add(b.id); }                        // at least one key is wrong
    const x = root(a.id), y = root(b.id); if (x !== y) parent.set(x > y ? x : y, x > y ? y : x);
  }
  const bad = new Set([...conflicts].map(root));
  return new Map(all.map((q) => [q.id, { family: root(q.id), conflict: bad.has(root(q.id)) }]));
}

/** The same family always falls on the same side. */
export const isHeld = (family: string, share: number) => parseInt(createHash('md5').update(`check:${family}`).digest('hex').slice(0, 8), 16) / 0xffffffff < share;
