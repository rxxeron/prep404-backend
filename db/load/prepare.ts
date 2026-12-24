// Turns the app-ready question set into the file the "Load question bank" workflow reads.
//   npx tsx db/load/prepare.ts <folder with 1_verified, 2_printed, 3_ai_answer> <out.ndjson.gz>
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export interface Source { i: string; y: number; r: string | null }
export interface Ready { id: string; subject: string; chapter: string | null; chapter_guess: string | null; topic_code: string | null; question: string; options: Record<string, string>;
  answer: string; answer_from: string; explanation: string | null; ai_note: string | null; asked_in: string[]; sources: string[] }
export interface Line { id: string; hash: string; subject: string; chapter: string; topic: string | null; sure: boolean; stem: string; explanation: string | null; options: string[]; correct: number;
  trust: 0 | 1 | 2; from: string; bankId: string; sources: Source[] }

const SUBJECT: Record<string, string> = { analytical_ability: 'analytical', general_knowledge: 'gk' };
const TRUST: Record<string, 0 | 1 | 2> = { '1_verified': 2, '2_printed': 1, '3_ai_answer': 0 };
/** Same rule as services/content/src/app.ts: only then is a question that is already in the bank recognised. */
const normalise = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const sha = (s: string) => createHash('sha256').update(s);
const uuid = (key: string) => { const h = sha(key).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
/** Text the database accepts, without the control characters the copy uses as separators. */
const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/g, '').trim();
const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{4,}|[ঀ-৿]{3,}|[0-9]+(?:\.[0-9]+)?/g) ?? []);

/** An explanation is kept only when it is about this question; otherwise the short reasoning of the check, named as the AI's. */
function explain(q: Ready, stem: string, options: string[]): string | null {
  const own = clean(q.explanation ?? ''), about = words(`${stem} ${options.join(' ')}`);
  if (own.length >= 20 && [...words(own)].filter((w) => about.has(w)).length >= 2) return own.slice(0, 3000);
  const note = clean(q.ai_note ?? ''); return note.length >= 15 ? `AI: ${note.slice(0, 1200)}` : null;
}
export function sources(q: Ready): Source[] {
  const out = new Map<string, Source>();
  const put = (i: string, y: number) => { if (!out.has(`${i}/${y}`)) out.set(`${i}/${y}`, { i, y, r: y ? `${i} admission test ${y}-${String((y + 1) % 100).padStart(2, '0')}` : i === 'GENERAL' ? 'Practice book' : `${i} admission test` }); };
  for (const s of q.sources) { const m = /^([A-Z][A-Z0-9_]{1,24}) admission test, session (?:(\d{4})|not)/.exec(s); if (m && !/GENERAL|MIXED/.test(m[1]!)) put(m[1]!, m[2] && +m[2] >= 1970 && +m[2] <= 2100 ? +m[2] : 0); }
  for (const a of q.asked_in) if (/^[A-Z][A-Z0-9_]{1,24}$/.test(a) && !/GENERAL|MIXED/.test(a) && ![...out.values()].some((s) => s.i === a)) put(a, 0);
  if (!out.size) put('GENERAL', 0);
  return [...out.values()].slice(0, 8);
}
export function toLine(q: Ready, level: string): Line | { left: string } {
  const chapter = q.chapter ?? q.chapter_guess; if (q.subject === 'unknown') return { left: 'subject unknown' }; if (!chapter) return { left: 'no chapter' };
  const keys = Object.keys(q.options).sort(), stem = clean(q.question), options = keys.map((k) => clean(q.options[k]!)), correct = keys.indexOf(q.answer) + 1;
  if (stem.length < 8 || stem.length > 4000) return { left: 'question too short or too long' };
  if (options.length < 3 || options.length > 6 || options.some((o) => !o || o.length > 2000) || correct < 1) return { left: 'options not complete' };
  if (new Set(options.map((o) => o.replace(/\s+/g, ' '))).size !== options.length) return { left: 'the same option twice' };
  const digest = sha(normalise(stem) + '\u0000' + options.map(normalise).join('\u0000')).digest('hex');
  return { id: uuid(`${digest}:${correct}`), hash: digest, subject: SUBJECT[q.subject] ?? q.subject, chapter, topic: q.topic_code, sure: q.chapter !== null, stem, explanation: explain(q, stem, options), options, correct,
    trust: TRUST[level]!, from: q.answer_from, bankId: q.id, sources: sources(q) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [dir, out] = process.argv.slice(2); if (!dir || !out) { console.error('usage: prepare.ts <app_ready folder> <out.ndjson.gz>'); process.exit(1); }
  const walk = (d: string): string[] => readdirSync(d).sort().flatMap((f) => { const p = `${d}/${f}`; return statSync(p).isDirectory() ? walk(p) : p.endsWith('.jsonl') ? [p] : []; });
  const lines = new Map<string, Line>(); const count: Record<string, number> = {}; const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
  for (const level of Object.keys(TRUST)) for (const f of walk(`${dir}/${level}`)) for (const l of readFileSync(f, 'utf8').split('\n')) { if (!l) continue;
    const r = toLine(JSON.parse(l), level); if ('left' in r) { add(`left out: ${r.left}`); continue; }
    if (lines.has(r.hash)) { add('left out: same text and options again'); continue; } lines.set(r.hash, r); add(`trust ${r.trust}`); }      // the most trusted level is read first
  const text = [...lines.values()].map((l) => JSON.stringify(l)).join('\n') + '\n', gz = gzipSync(text, { level: 9 }); writeFileSync(out, gz);
  console.log(count, 'in the set', lines.size, `${(text.length / 1e6).toFixed(0)} MB, packed ${(gz.length / 1e6).toFixed(1)} MB`); console.log('sha256', createHash('sha256').update(gz).digest('hex'));
}
