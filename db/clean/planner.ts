// Decides what the question clean-up does to each question. Pure: rows in, plan out, no database access, and the
// same rows always give the same plan. The rules follow the dataset clean-up (tools_organize/clean_raw_ocr.py).
// Nothing is ever deleted: a question is cleaned in place, sent to review, or hidden (extra copy of another one).

import { BROAD, DEFAULTS, NEAR, SIGNS } from './topic-signs.ts';
export type Option = [pos: number, body: string, correct: boolean];
export type Row = { id: string; kind: string; status: string; approvedVersion: number | null; version: number; stem: string;
  explanation: string | null; modelAnswer: string | null; topicId: number; options: Option[]; hash: string };
export type Topic = { id: number; subject: string; code: string; name: string };
export type Item = { id: string; action: 'clean' | 'review' | 'hide'; reasons: string[]; note: string; baseVersion: number;
  suggestedTopicId: number | null; copyOf: string | null; content: null | { stem: string; explanation: string | null;
    modelAnswer: string | null; options: { pos: number; body: string }[] }; hash: string | null };

const REASON: Record<string, string> = {
  garbled: 'garbled text', page_text: 'leftover page text', not_a_question: 'not a question', options: 'broken options',
  no_passage: 'cloze question without its passage', answer_shown: 'the answer is printed inside the question',
  answer_not_option: 'the stated answer is not one of the options', conflict: 'copies of this question have different answers',
  subject: 'wrong subject', topic: 'wrong topic', copy: 'copy of another question', text: 'text cleaned', answer_mark: 'printed answer removed', names: 'names removed' };

// ---------- text ----------
const NAME_RULES: RegExp[] = [
  /^[ \t]*\*{0,2}RETINA\*{0,2}\s*নির্ধারিত মূল বই[^\n]*$/gm, /\s*\[MCQ\s*:[^\]\n]*\]/g,
  /\s*[[(][^[\]()]{0,80}(?:(?<![\u0980-\u09FF])স্যার|ম্যাডাম|সৌজন্যে|কোচিং|\bCoaching\b|\bSir\b)[^[\]()]{0,40}[\])]\s*$/i,
  /\s*\[[^[\]]{0,60}(?:\bSir\b|(?<![\u0980-\u09FF])স্যার)[^[\]]{0,30}\]/g,
  /\s*[[(]?\s*\bRef\s*[:.][^\n\])]*[\])]?/g,
  /\s*[[(][^[\]()]{0,60}(?:প্রশ্নব্যাংক|Question Bank)[^[\]()]{0,60}[\])]/gi,
  /,?\s*(?:as (?:assessed|tested|presented|explained|outlined|described)|presented|found)\s+in\s+(?:the\s+)?(?:Cliffs|Mentors['’]?)[^.\n]*/gi,
  /(?:\*{0,2}RETINA\*{0,2}|উদ্ভাস|উন্মেষ)\s*(?:অনুশীলনীর?\s*)?(?:প্রশ্নব্যাংক(?:ের|ে)?)\s*/g,
  /\s*\(Page\s*\d+\)/gi];
const TEXT_RULES: [RegExp, string][] = [
  [/\s*\(\d(?:\.\d+)? points?\)/gi, ''], [/\uFFFD/g, ''],
  [/^\W*Question Stem[^:\n]{0,60}:\**\s*/i, ''], [/^\W*Passage Text\s*:\**\s*/i, ''], [/\s*\*\*\s*(?:Question Stem|Question|Passage Text)[^:*\n]{0,60}:?\s*\*\*:?\s*/gi, '\n\n'],
  [/[\s\-*]*\bOptions?\s*(?:\([A-F][A-F,\s–-]*\))?\s*:[\s*]*$/i, ''], [/\s*(?:-{3,}|#{2,})\s*$/, '']];
const ANSWER_TAIL = /[\s([*]*(?:সঠিক\s+|Correct\s+)?(?:\bAns(?:wer)?|উত্তর|উঃ)\s*[:.ঃ]\s*\(?([A-Ea-eক-ঙ])[\s).\]*]*$/i;
const DOUBLED = /([\u09BE-\u09CD])\1+/g; // the same vowel sign twice, which no Bangla word has
const OPTION_TAIL = /\s*(?:(?:^|\s)-{3,}|#{2,}|```|\*\*\s*(?:Comprehensive|Explanation|Correct Answer|Answer|Grammatical))[\s\S]*$/;
const LEFTOVER = /\*\*\s*(?:Question|Options|Passage)|#{3,}|```|transcription of|Comprehensive Grammatical|^\{'bn':/im;
const NOT_QUESTION = /The image provided|Analyze and master the core|Here is (?:a|the) transcription/i;

function names(s: string): string { for (const r of NAME_RULES) s = s.replace(r, ''); return s; }
function text(s: string): string { for (const [r, to] of TEXT_RULES) s = s.replace(r, to); return s; }
export function cleanRow(r: Row): { row: Row; reasons: string[] } {
  const why = new Set<string>();
  const run = (s: string | null, stemLike: boolean, option = false): string | null => {
    if (!s) return s;
    let out = names(s); if (out !== s) why.add('names');
    const before = out; out = out.replace(DOUBLED, '$1'); if (stemLike) out = text(out); if (option) out = out.replace(OPTION_TAIL, '');
    if (out !== before) why.add('text');
    return out === s ? s : out.trim();
  };
  const options = r.options.map(([p, b, c]): Option => [p, run(b, false, true) ?? '', c]);
  // "Ans: B" printed at the end of the last option or the question goes when it matches the recorded answer
  const right = r.options.find((o) => o[2]), told = isChoice(r) ? (right ? 'ABCDEF'[right[0] - 1] : null) : statedAnswer(r.modelAnswer) ?? statedAnswer(r.explanation);
  const drop = (s: string) => { const m = s.match(ANSWER_TAIL); if (!m || !told || letter(m[1]) !== told) return s; const t = s.slice(0, m.index).trim(); if (t) why.add('answer_mark'); return t || s; };
  const last = options.at(-1); if (last) last[1] = drop(last[1]);
  // a clean-up that would empty the question or a field it needs is not applied; the checks below send it to review
  const stem = drop(run(r.stem, true) || r.stem);
  const row = { ...r, stem, options: options.map((o, i): Option => (o[1] ? o : r.options[i])), explanation: run(r.explanation, false) || r.explanation,
    modelAnswer: run(r.modelAnswer, false) || r.modelAnswer };
  const same = row.stem === r.stem && row.explanation === r.explanation && row.modelAnswer === r.modelAnswer && row.options.every((o, i) => o[1] === r.options[i][1]);
  return { row, reasons: same ? [] : [...why] };
}

// ---------- checks ----------
const words = (s: string) => (s.match(/[A-Za-z]{2,}|[\u0980-\u09FF]{2,}|\\[a-z]+/g) ?? []).map((w) => w.toLowerCase());
const FOREIGN = /[\u0600-\u06FF\u0900-\u0963\u0966-\u097F\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0B80-\u0BFF\u0C00-\u0C7F\u0E00-\u0E7F\uFFFD※⁂]|[\u0980-\u09FF][\u0100-\u024F]|[\u0100-\u024F][\u0980-\u09FF]/;
const BIJOY = /[†‡ÖØ¨¯Ð]|\b(?:Kiv|nq|Ges|Kvb|Kx|Zvi|wK)\b/g;
const BN: Record<string, string> = { 'ক': 'A', 'খ': 'B', 'গ': 'C', 'ঘ': 'D', 'ঙ': 'E' };
const letter = (c: string) => BN[c] ?? c.toUpperCase();
export const norm = (s: string | null) => (s ?? '').normalize('NFC').toLowerCase().replace(/\\(text|mathrm|mathbf|left|right|,|;|quad)/g, '')
  .replace(/[^\p{L}\p{N}\p{M}+\-*/=<>^_≤≥≠±√∞]/gu, '');
/** Options written inside the question text ("A. … B. …"), as key/body pairs in the order printed. */
function inline(stem: string): [string, string][] {
  const at = [...stem.matchAll(/(?:^|\s)\(?([A-E]|[ক-ঙ])[.)।]\s*(?=\S)/g)];
  return at.map((m, i) => [letter(m[1]), stem.slice(m.index! + m[0].length, at[i + 1]?.index ?? stem.length).trim()]);
}
export function statedAnswer(s: string | null): string | null {
  for (const ln of (s ?? '').split('\n').slice(0, 3)) {
    const m = ln.match(/^\s*\(?([A-Ea-e])\)?[.\s]*$/) ?? ln.match(/\b(?:Ans(?:wer)?|Correct(?:\s+answer)?)\s*[:=.-]+\s*\(?([A-Ea-e])(?![A-Za-z])/i)
      ?? ln.match(/(?:সঠিক উত্তর|উত্তর|উঃ)\s*[:ঃ=.-]+\s*\(?([A-Ea-eক-ঙ])(?![A-Za-z\u0980-\u09FF])/);
    if (m) return letter(m[1]);
  }
  return null;
}
const isChoice = (r: Row) => r.kind === 'mcq' || r.kind === 'cloze';
function check(r: Row, freq: Map<string, number>): string[] {
  const out: string[] = [], bn = r.stem.match(/[\u0980-\u09FF]{2,}/g) ?? [], all = [r.stem, ...r.options.map((o) => o[1])].join('\n');
  const rare = bn.filter((x) => (freq.get(x) ?? 0) <= 1).length;
  const translated = /\n\s*[A-Z(][^\n]*[a-z]{2,} [a-z]{2,}/.test(r.stem);   // comes with its own English version, so it was typed, not scanned
  if ((!translated && bn.length >= 4 && rare >= 2 && rare / bn.length > 0.25) || FOREIGN.test(all) || ((r.stem.match(BIJOY) ?? []).length >= 2 && !/[\u0980-\u09FF]/.test(r.stem))) out.push('garbled');
  if (NOT_QUESTION.test(all)) out.push('not_a_question'); else if (LEFTOVER.test(all)) out.push('page_text');
  const shown = /(?:\bAns(?:wer)?\s*[:.]\s*\(?[A-Ea-e](?![A-Za-z])|(?:উত্তর|উঃ)\s*[:ঃ]\s*\(?[A-Eক-ঙ](?![\u0980-\u09FF]))/i;
  if (shown.test(all)) out.push('answer_shown');
  if (isChoice(r)) {
    const b = r.options.map((o) => o[1].replace(/\s/g, ''));
    const stray = b.some((x, i) => x === 'ABCDEF'[i]) && !b.every((x) => x.length <= 2);
    if (b.length < 3 || b.length > 5 || b.some((x) => !x) || new Set(b).size < b.length || stray) out.push('options');
    if (r.kind === 'cloze') out.push('no_passage');
  } else {
    const opts = inline(r.stem), keys = [...new Set(opts.map((o) => o[0]))].sort();
    if (keys.length >= 2 && keys[0] === 'A') {
      const bodies = opts.map((o) => o[1].replace(/\s/g, ''));
      const whole = keys.length >= 3 && keys.every((k, i) => k === 'ABCDE'[i]);
      if (!whole || (opts.length === keys.length && new Set(bodies).size < bodies.length)) out.push('options');
      const a = statedAnswer(r.modelAnswer) ?? statedAnswer(r.explanation);
      if (whole && a && !keys.includes(a)) out.push('answer_not_option');
    }
  }
  return out;
}

// ---------- copies ----------
const live = (r: Row) => r.approvedVersion !== null;
function copies(rows: Row[], bad: Map<string, string[]>) {
  const groups = new Map<string, Row[]>(), copyOf = new Map<string, string>(), conflict = new Set<string>();
  for (const r of rows) {
    if (r.kind === 'cloze' || r.status === 'retired') continue;
    const s = norm(r.stem); if (s.length < (r.kind === 'mcq' ? 8 : 20)) continue;
    const key = r.kind === 'mcq' ? `m|${s}|${r.options.map((o) => norm(o[1])).sort().join('~')}`
      : `t|${s}|${s.length < 40 && inline(r.stem).length < 3 ? norm(r.modelAnswer ?? r.explanation).slice(0, 200) : ''}`;
    const g = groups.get(key); if (g) g.push(r); else groups.set(key, [r]);
  }
  const answer = (r: Row) => { const c = r.options.find((o) => o[2]); return c ? norm(c[1]) : isChoice(r) ? null : statedAnswer(r.modelAnswer) ?? statedAnswer(r.explanation); };
  const rank = (r: Row) => [live(r) ? 1 : 0, answer(r) ? 1 : 0, -(bad.get(r.id)?.length ?? 0), (r.explanation ?? '').length + (r.modelAnswer ?? '').length];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    if (new Set(g.map(answer).filter(Boolean)).size > 1) { g.forEach((r) => conflict.add(r.id)); continue; }
    const [best, ...rest] = [...g].sort((a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i]; return a.id < b.id ? -1 : 1; });
    for (const r of rest) copyOf.set(r.id, best.id);
  }
  return { copyOf, conflict };
}

// ---------- subject and topic ----------
const BITS = 18, SIZE = 1 << BITS;
function hashOf(s: string, seed: number): number { let h = seed; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h ^ (h >>> 15)) & (SIZE - 1); }
type Features = { x: Int32Array; w: Int32Array };
function features(r: Row): Features {
  const t = [r.stem, ...r.options.map((o) => o[1])].join(' ').slice(0, 900).toLowerCase().replace(/\s+/g, ' ');
  const w = new Set(words(t).map((v) => hashOf(v, 7))), x = new Set(words(t).map((v) => hashOf(v, 2166136261)));
  for (let i = 0; i + 4 <= t.length; i++) x.add(hashOf(t.slice(i, i + 4), 40503));
  return { x: Int32Array.from(x), w: Int32Array.from(w) };
}
/** A perceptron on words and 4-letter pieces, and Naive Bayes on words. A label counts only when both agree. */
class Pair {
  W: Float32Array; C: Float32Array; tot: Float64Array; docs: Float64Array; n: number; k: number;
  constructor(data: { f: Features; y: number }[], k: number, epochs: number) {
    this.k = k; this.n = data.length; this.W = new Float32Array(SIZE * k); this.C = new Float32Array(SIZE * k); this.tot = new Float64Array(k); this.docs = new Float64Array(k);
    for (const { f, y } of data) { this.docs[y]++; for (const i of f.w) { this.C[i * k + y]++; this.tot[y]++; } }
    for (let e = 0; e < epochs; e++) for (let j = 0; j < data.length; j++) {
      const { f, y } = data[(j * 7919 + e * 13) % data.length], p = this.top(f, null);
      if (p !== y) for (const i of f.x) { this.W[i * k + y]++; this.W[i * k + p]--; }
    }
  }
  top(f: Features, allow: Set<number> | null): number {
    const s = new Float64Array(this.k); for (const i of f.x) for (let c = 0; c < this.k; c++) s[c] += this.W[i * this.k + c];
    let b = -1; for (let c = 0; c < this.k; c++) if ((!allow || allow.has(c)) && (b < 0 || s[c] > s[b])) b = c; return b;
  }
  bayes(f: Features, allow: Set<number> | null): [number, number] {
    if (f.w.length < 2) return [-1, 0];
    const s: number[] = []; let b = -1;
    for (let c = 0; c < this.k; c++) {
      if ((allow && !allow.has(c)) || !this.docs[c]) { s.push(-Infinity); continue; }
      let v = Math.log((this.docs[c] + 1) / this.n); for (const i of f.w) v += Math.log((this.C[i * this.k + c] + 1) / (this.tot[c] + 50_000));
      s.push(v); if (b < 0 || v > s[b]) b = c;
    }
    return [b, 1 / s.reduce((a, v) => a + Math.exp(v - s[b]), 0)];
  }
}
// Clear signs of one topic. The import put every question it could not place into one default topic per subject, so
// the stored topics cannot be trusted as training data; only questions matching exactly one of these are used.
const groupOf = (s: string) => (s === 'general_mathematics' || s === 'higher_mathematics' ? 'math' : s);

function classify(rows: Row[], bad: Map<string, string[]>, topics: Topic[]) {
  const tIdx = new Map(topics.map((t, i) => [t.id, i])), subjects = [...new Set(topics.map((t) => groupOf(t.subject)))].sort();
  const sOf = topics.map((t) => subjects.indexOf(groupOf(t.subject)));
  const signs = topics.map((t) => SIGNS[t.code]);
  const F = rows.map(features), clean = (r: Row) => !(bad.get(r.id) ?? []).some((x) => x === 'garbled' || x === 'not_a_question');
  const signed = rows.map((r) => { const s = [r.stem, ...r.options.map((o) => o[1])].join(' ').toLowerCase(); return signs.flatMap((re, i) => (re?.test(s) ? [i] : [])); });
  const half = (i: number) => i % 2;
  const sub = [0, 1].map((h) => new Pair(rows.flatMap((r, i) => (half(i) === h && live(r) && r.kind === 'mcq' && clean(r) ? [{ f: F[i], y: sOf[tIdx.get(r.topicId)!] }] : [])), subjects.length, 3));
  const top = [0, 1].map((h) => new Pair(rows.flatMap((r, i) => (half(i) === h && clean(r) && signed[i].length === 1 ? [{ f: F[i], y: signed[i][0] }] : [])), topics.length, 3));
  const out = new Map<string, { kind: 'subject' | 'topic'; topicId: number | null; subject: string }>();
  rows.forEach((r, i) => {
    if (!clean(r)) return;
    const cur = tIdx.get(r.topicId)!, h = 1 - half(i), [sb, sp] = sub[h].bayes(F[i], null), sOther = sub[half(i)];
    const trained = live(r) && r.kind === 'mcq';                 // judged only by the half that never saw it; the rest by both
    const agree = sb >= 0 && sp >= 0.95 && sub[h].top(F[i], null) === sb && (trained || (() => { const [b, p] = sOther.bayes(F[i], null); return b === sb && p >= 0.95 && sOther.top(F[i], null) === sb; })());
    const subject = agree ? sb : sOf[cur], allow = new Set(topics.flatMap((_, t) => (sOf[t] === subject ? [t] : [])));
    const [tb, tp] = top[h].bayes(F[i], allow), both = tb >= 0 && top[h].top(F[i], allow) === tb;
    const sign = signed[i].filter((t) => allow.has(t));
    const placed = DEFAULTS.has(topics[cur].code) ? 0.95 : 0.999;   // a topic picked by keyword needs stronger proof against it
    const loose = both && tp >= 0.95 && !BROAD.has(topics[tb].code);
    if (agree && sb !== sOf[cur]) {
      if (sp < placed || signed[i].includes(cur)) return;
      const to = sign.length === 1 ? sign[0] : loose ? tb : null;
      out.set(r.id, { kind: 'subject', topicId: to === null ? null : topics[to].id, subject: subjects[sb] }); return;
    }
    // wrong topic: the models agree, are sure, and nothing in the question points to the topic it is in now
    const sure = both && tp >= 0.95 && (sign.length === 1 ? sign[0] === tb : !sign.length && tp >= 0.99 && DEFAULTS.has(topics[cur].code) && !BROAD.has(topics[tb].code));
    if (sure && tb !== cur && !signed[i].includes(cur) && !NEAR.some((g) => g.includes(topics[tb].code) && g.includes(topics[cur].code))) out.set(r.id, { kind: 'topic', topicId: topics[tb].id, subject: topics[tb].subject });
  });
  return out;
}

// ---------- plan ----------
export function plan(input: Row[], topics: Topic[], sha256: (s: string) => string): Item[] {
  const rows = [...input].sort((a, b) => (a.id < b.id ? -1 : 1)), freq = new Map<string, number>();
  // in how many questions each word appears anywhere; a word seen in one question only is probably misread
  for (const r of rows) for (const w of new Set([r.stem, r.explanation, r.modelAnswer, ...r.options.map((o) => o[1])].join(' ').match(/[\u0980-\u09FF]{2,}/g) ?? [])) freq.set(w, (freq.get(w) ?? 0) + 1);
  const cleaned = new Map(rows.map((r) => [r.id, cleanRow(r)])), now = rows.map((r) => cleaned.get(r.id)!.row);
  const bad = new Map(now.map((r) => [r.id, check(r, freq)])), dup = copies(now, bad), cls = classify(now, bad, topics);
  const topicName = new Map(topics.map((t) => [t.id, `${t.subject} / ${t.name}`]));
  const taken = new Map<string, number>(); for (const r of rows) if (!dup.copyOf.has(r.id) && r.status !== 'retired') taken.set(r.hash, (taken.get(r.hash) ?? 0) + 1);
  const contentKey = (r: Row) => { const n = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase(); return n(r.stem) + '\u0000' + r.options.map((o) => n(o[1])).join('\u0000'); };
  const items: Item[] = [];
  for (const r of rows) {
    if (r.status === 'retired') continue;
    const c = cleaned.get(r.id)!, copy = dup.copyOf.get(r.id) ?? null, wrong = cls.get(r.id), problems = [...bad.get(r.id)!];
    if (dup.conflict.has(r.id)) problems.push('conflict'); if (wrong) problems.push(wrong.kind);
    const action = copy ? 'hide' : problems.length ? 'review' : c.reasons.length ? 'clean' : null; if (!action) continue;
    const changed = !copy && c.reasons.length > 0; let hash: string | null = null;
    if (changed) { const h = sha256(contentKey(c.row)); if (h !== r.hash && !taken.has(h)) { hash = h; taken.set(h, 1); } }
    const reasons = copy ? ['copy'] : [...problems, ...c.reasons], suggest = !copy && wrong ? wrong.topicId : null;
    const hint = copy || !wrong ? '' : suggest ? ` Suggested topic: ${topicName.get(suggest)}.` : ` Suggested subject: ${wrong.subject === 'math' ? 'mathematics' : wrong.subject}.`;
    items.push({ id: r.id, action, reasons, baseVersion: r.version, suggestedTopicId: suggest, copyOf: copy, hash,
      note: `Question clean-up: ${reasons.map((x) => REASON[x]).join('; ')}.${copy ? ` Kept copy: ${copy}.` : ''}${hint}`,
      content: changed ? { stem: c.row.stem, explanation: c.row.explanation, modelAnswer: c.row.modelAnswer, options: c.row.options.map(([pos, body]) => ({ pos, body })) } : null });
  }
  return items;
}
