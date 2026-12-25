// From mistakes to proof: progress groups wrong answers, assessment adds the questions, the AI names one cause, new right answers close it.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { emit, memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { createAi } from '../services/ai/src/app.ts';
import { withoutOptions } from '../services/ai/src/hints.ts';
import { aboutLearner, causeTurns, predictTurns, proven, readCause, readPrediction, type Missed } from '../services/ai/src/mistakes.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('9h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let at = new Date('2026-12-26T04:00:00Z');
let ai: ReturnType<typeof createAi>, progress: ReturnType<typeof createProgress>, assessment: ReturnType<typeof createAssessment>; let me: string, myId: string, admin: string;
let answers: (string | Error)[] = []; let asked: string[] = []; let predicted: string[] = [];
/** The prediction test: one letter for each question. */
const LEADS = (...letters: string[]) => JSON.stringify({ choices: letters });
const GOOD = (over: object = {}) => JSON.stringify({ cause: 'formula', questions: [1, 2], en: 'You leave out friction, so your net force is too big.', bn: 'তুমি ঘর্ষণ বাদ দিচ্ছ, তাই মোট বল বেশি আসছে।', ...over });
const pump = async () => { for (let i = 0; i < 8; i++) { let n = 0; for (const s of ['assessment', 'progress', 'ai']) n += await relayOnce(dbs[s]!, bus); n += await bus.drain(); if (!n) return; } };
const call = async (method: string, url: string, t = me) => { const r = await ai.app.inject({ method: method as any, url: `/api/v2/${url}`, headers: { authorization: `Bearer ${t}` } }); return { status: r.statusCode, body: r.body ? r.json() : null }; };
const rows = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows;
const T = 501; let qs: { id: string; correct: number }[] = [];
/** A graded practice: [question, chosen] pairs. */
async function practise(list: [number, number][], extra: object = {}, topicId = T) {
  at = new Date(at.getTime() + 60_000);
  const items = list.map(([n, chosen]) => ({ questionId: qs[n]!.id, version: 1, topicId, chosen, correctOption: qs[n]!.correct, ms: 9000, ...extra }));
  await dbs.assessment!.tx((q) => emit(q, 'practice.graded', randomUUID(), { sessionId: randomUUID(), userId: myId, mode: 'topic', correct: items.filter((i) => i.chosen === i.correctOption).length, wrong: items.filter((i) => i.chosen && i.chosen !== i.correctOption).length,
    skipped: items.filter((i) => !i.chosen).length, gradedAt: at.toISOString(), durationMs: 9000, items }));
  await pump();
}
/** The letters the learner chose in the newest check. */
const choices = async () => { const [c] = await rows(`SELECT items FROM ai.mistake_checks WHERE user_id = $1 AND replaced_at IS NULL ORDER BY created_at DESC, try_at LIMIT 1`, [myId]); return (typeof c.items === 'string' ? JSON.parse(c.items) : c.items).map((i: any) => 'ABCD'[i.chosen - 1]) as string[]; };
const mine = async () => (await call('GET', 'ai/mistake-checks')).body.items;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['assessment', 'progress', 'ai']) dbs[s] = pgliteDb(lite, s);
  const now = () => at;
  assessment = createAssessment({ db: dbs.assessment!, kv: memoryKv(), bus, verify, now }); progress = createProgress({ db: dbs.progress!, bus, verify, now });
  ai = createAi({ db: dbs.ai!, bus, verify, now, retryAfterMs: 0, llm: async () => { throw new Error('no fleet'); }, modal: { baseUrl: 'http://m', llm: async (_n, turns) => {
    asked.push(turns.at(-1)!.content); const a = answers.shift() ?? (turns.at(-1)!.content.startsWith('A teacher says') ? LEADS(...predicted) : GOOD()); if (a instanceof Error) throw a; return { text: a, model: 'test-model', inputTokens: 100, outputTokens: 20 }; } } });
  admin = await token(randomUUID(), 'admin');
  qs = Array.from({ length: 24 }, (_, i) => ({ id: randomUUID(), correct: 1 + (i % 4) }));
  for (const [i, x] of qs.entries()) await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust, topic_sure) VALUES ($1, 1, $2, 'physics', 'medium', $3, '[{"pos":2,"body":"b"},{"pos":1,"body":"a"},{"pos":3,"body":"c"},{"pos":4,"body":"d"}]', $4, true, 1, true)`, [x.id, T, `Box ${i}`, x.correct]);
});
beforeEach(async () => { while (await ai.mistakes.work());                        // nothing of the test before is left in the queue
  myId = randomUUID(); me = await token(myId); answers = []; asked = []; predicted = []; at = new Date(at.getTime() + 86_400_000); });
const wrong = (n: number) => (qs[n]!.correct % 4) + 1;

test('three wrong answers in a topic: the cause has to lead to the chosen options, is shown, and closed by right answers', async () => {
  await practise([[0, wrong(0)], [1, wrong(1)], [2, 0]]); assert.deepEqual(await mine(), [], 'two wrong and one skipped say too little'); assert.equal(await ai.mistakes.work(), false);
  await practise([[3, wrong(3)]]); assert.deepEqual((await mine()).map((x: any) => [x.topicId, x.status, x.mistakes]), [[T, 'waiting', 3]]);
  answers = [GOOD(), LEADS('A', ...(await choices()).slice(1, 2), 'none')];
  assert.equal(await ai.mistakes.work(), true); assert.equal(asked.length, 2); assert.doesNotMatch(asked[1]!, /student chose|Correct:/); assert.match(asked[1]!, /You leave out friction/); assert.match(asked[0]!, /\[1\] Box 3\nA\) a\nB\) b\nC\) c\nD\) d\nCorrect: D\. The student chose: A\./);
  const [c] = await mine(); assert.equal(c.status, 'found'); assert.equal(c.cause, 'formula'); assert.match(c.text.en, /friction/); assert.equal(c.evidence.length, 2); assert.ok(c.evidence.includes(qs[3]!.id)); assert.equal(await ai.mistakes.work(), false, 'done is done');
  const other = [0, 1].find((n) => c.evidence.includes(qs[n]!.id))!;
  await practise([[3, qs[3]!.correct]]); assert.deepEqual((await mine()).map((x: any) => [x.closed.length, x.fixedAt]), [[1, null]]);
  // a new question on the same thing speaks for the old mistake
  await practise([[5, qs[5]!.correct]], { standsFor: qs[other]!.id }); assert.ok((await mine())[0].fixedAt);
  const w = (await call('GET', 'management/ai/mistake-checks', admin)).body; const row = w.items.find((x: any) => x.id === c.id);
  assert.deepEqual(row.steps.map((s: any) => s.what), ['grouped', 'asked', 'predicted', 'proven', 'closed', 'fixed']); assert.equal(row.tokens, 240); assert.doesNotMatch(JSON.stringify(w), new RegExp(myId)); assert.equal(row.questions[0].chosen, wrong(3));
  assert.equal((await call('GET', 'management/ai/mistake-checks')).status, 403);
});

test('a reason that does not lead to the chosen options, a broken one, or no clear cause: nothing is claimed', async () => {
  for (const [first, second] of [[GOOD(), LEADS('none', 'none', 'none')], [GOOD(), LEADS('E', 'E', 'E')], [GOOD(), LEADS('A')], [GOOD(), 'I cannot say'], [GOOD({ cause: 'unsure' })], ['Sorry, I cannot'], [GOOD({ questions: [1, 9] })], [GOOD({ en: 'Read more: the answer is B in both of them.' })]] as string[][]) {
    myId = randomUUID(); me = await token(myId); answers = [first!, ...(second ? [second] : [])]; asked = [];
    await practise([[0, wrong(0)], [1, wrong(1)], [2, wrong(2)]]); await ai.mistakes.work(); const [c] = await mine();
    assert.deepEqual([c.status, c.text, c.cause, asked.length], ['unsure', null, null, second ? 2 : 1]);
  }
});

test('the model does not answer: tried again later, three times at most', async () => {
  const down = () => { answers = Array.from({ length: 2 }, () => new Error('down')); };
  await practise([[0, wrong(0)], [1, wrong(1)], [2, wrong(2)]]);
  for (let i = 1; i <= 3; i++) { down(); assert.equal(await ai.mistakes.work(), true); assert.equal(await ai.mistakes.work(), false); at = new Date(at.getTime() + 30 * 60_000); }
  assert.equal((await rows(`SELECT status FROM ai.mistake_checks WHERE user_id = $1`, [myId]))[0].status, 'failed'); assert.equal((await mine())[0].status, 'unsure'); assert.equal(await ai.mistakes.work(), false);
  // a process that died in the middle: somebody takes it up again
  await practise([[4, wrong(4)]]); await lite.query(`UPDATE ai.mistake_checks SET status = 'working', try_at = $2 WHERE user_id = $1 AND replaced_at IS NULL`, [myId, new Date(at.getTime() + 60_000)]);
  assert.equal(await ai.mistakes.work(), false); at = new Date(at.getTime() + 120_000); answers = []; predicted = await choices(); assert.equal(await ai.mistakes.work(), true); assert.equal((await mine())[0].status, 'found');
});

test('new mistakes take the place of an old check; the learner can say it is not theirs; a day has a limit', async () => {
  await practise([[0, wrong(0)], [1, wrong(1)], [2, wrong(2)]]); predicted = await choices(); await ai.mistakes.work(); const [first] = await mine();
  assert.equal((await call('POST', `ai/mistake-checks/${first.id}/not-mine`, await token(randomUUID()))).status, 404); assert.equal((await call('POST', `ai/mistake-checks/${first.id}/not-mine`)).body.denied, true); assert.deepEqual(await mine(), []);
  await practise([[0, wrong(0)]]); assert.deepEqual(await mine(), [], 'the same mistakes again are not asked again');
  for (const n of [3, 4, 5, 6, 7, 8]) { await practise([[n, wrong(n)]]); }
  assert.equal((await mine()).length, 1); assert.equal((await rows(`SELECT count(*)::int n FROM ai.mistake_checks WHERE user_id = $1 AND replaced_at IS NULL`, [myId]))[0].n, 1);
});

test('a learner has six checks a day, the next waits for tomorrow; a deleted account leaves nothing', async () => {
  for (let k = 0; k < 7; k++) await practise([0, 1, 2].map((i) => [k * 3 + i, wrong(k * 3 + i)] as [number, number]), {}, 600 + k);
  for (let k = 0; k < 6; k++) assert.equal(await ai.mistakes.work(), true, String(k)); assert.equal(await ai.mistakes.work(), false);
  at = new Date(at.getTime() + 86_400_000); assert.equal(await ai.mistakes.work(), true);
  await dbs.progress!.tx((q) => emit(q, 'user.deleted', myId, { userId: myId })); await pump(); assert.equal((await rows(`SELECT count(*)::int n FROM ai.mistake_checks WHERE user_id = $1`, [myId]))[0].n, 0);
  const items = [0, 1, 2].map((n) => ({ questionId: qs[n]!.id, version: 1, stem: 's', options: ['a', 'b'], correct: 1, chosen: 2 }));
  await dbs.progress!.tx((q) => emit(q, 'mistakes.written', myId, { userId: myId, topicId: T, subjectCode: 'physics', at: at.toISOString(), items })); await pump(); assert.equal((await rows(`SELECT count(*)::int n FROM ai.mistake_checks WHERE user_id = $1`, [myId]))[0].n, 0);
});

test('the bigger model does the checks when there is one, and the tutor keeps its own', async () => {
  let thought = 0; const big = createAi({ db: dbs.ai!, bus: memoryBus(), verify, now: () => at, retryAfterMs: 0, llm: async () => { throw new Error('no fleet'); }, modal: { baseUrl: 'http://m', llm: async () => { throw new Error('the tutor was asked'); } },
    thinker: { baseUrl: 'http://big', name: 'Big model', llm: async (_n, turns) => { thought++; return { text: turns.at(-1)!.content.startsWith('A teacher says') ? LEADS(...predicted) : GOOD(), model: 'v4', adapter: 'v4' }; } } });
  await practise([[0, wrong(0)], [1, wrong(1)], [2, wrong(2)]]); predicted = await choices(); assert.equal(await big.mistakes.work(), true); assert.equal(thought, 2); assert.equal((await mine())[0].status, 'found');
  assert.equal((await rows(`SELECT model FROM ai.mistake_checks WHERE user_id = $1`, [myId]))[0].model, 'Big model');
  await big.app.close();
});

test('Bhaiya tells what was found in the learner\'s mistakes, only when they ask, and never what they denied', async () => {
  let asked = 0; const chat = createAi({ db: dbs.ai!, bus: memoryBus(), verify, now: () => at, retryAfterMs: 0, llm: async () => { throw new Error('no fleet'); }, modal: { baseUrl: 'http://m', llm: async () => { asked++; return { text: 'Force is mass times acceleration.', model: 'm' }; } } });
  const say = async (body: string, t = me) => { const post = (url: string, payload: object) => chat.app.inject({ method: 'POST', url: `/api/v2/ai/${url}`, headers: { authorization: `Bearer ${t}` }, payload });
    const c = (await post('conversations', { persona: 'bhaiya_mentor' })).json(); const r = await post(`conversations/${c.conversationId}/messages`, { body }); assert.equal(r.statusCode, 200, r.body); return r.json().reply as string; };
  assert.match(await say('What are my weak topics?'), /haven't found a pattern/);
  await practise([[0, wrong(0)], [1, wrong(1)], [2, wrong(2)]]); predicted = await choices(); await ai.mistakes.work();
  assert.match(await say('Which topic do I keep getting wrong?'), /\*\*1\. Physics:\*\* You leave out friction, so your net force is too big\.[\s\S]*Fix it/); assert.match(await say('আমার কোথায় বেশি ভুল হচ্ছে?'), /1\. পদার্থবিজ্ঞান:\*\* তুমি ঘর্ষণ বাদ দিচ্ছ/);
  assert.match(await say('amar kon topic e beshi vul hocche, ajke ki porbo?'), /Tomar nijer vul/); assert.equal(asked, 0, 'the model may sleep');
  assert.match(await say("Explain Newton's second law"), /Force is mass/); assert.equal(asked, 1);
  assert.doesNotMatch(await say('What are my weak topics?', await token(randomUUID())), /friction/, 'somebody else');
  await call('POST', `ai/mistake-checks/${(await mine())[0].id}/not-mine`); assert.doesNotMatch(await say('What are my weak topics?'), /friction/);
  await chat.app.close();
});

test('what is known: a proven reason first, and what is fixed is said to be fixed', () => {
  const k = (over: object) => ({ subject: 'higher_math', mistakes: 4, example: 'lim', reason: null, closed: 0, of: 0, fixed: false, ...over }); const why = { en: 'You forget the 2.', bn: 'তুমি ২ ভুলে যাও।' };
  assert.match(aboutLearner('What are my weak topics?', [k({}), k({ subject: 'physics', reason: why })])!, /1\. Physics:\*\* You forget the 2\.\n\n\*\*2\. Higher math:\*\* 4 wrong answers/);
  const done = aboutLearner('How am I doing?', [k({ reason: why, fixed: true })])!; assert.match(done, /already fixed:\n\n\*\*1\. Higher math:\*\* You forget the 2\.\n\nNothing I know of is still open/); assert.doesNotMatch(done, /Fix it/);
});

test('a hint does not end in one of the options', () => {
  const ask = (q: string, ...o: string[]) => `Give exactly 3 short, progressive Socratic hints for this.\n\nQuestion:\n${q}\nOptions:\n${o.map((x, i) => `${'ABCD'[i]}) ${x}`).join('\n')}`;
  const e = ask('What is $\\lim_{x \\to \\infty}(1+\\frac{1}{x})^x = $?', '1', '-e', '$e^2$', 'e');
  assert.equal(withoutOptions(e, 'HINT 2: Recall the identity $\\lim_{n \\to \\infty}(1+\\frac{1}{n})^n = e$.'), 'HINT 2: Recall the identity $\\lim_{n \\to \\infty}(1+\\frac{1}{n})^n$.');
  assert.equal(withoutOptions(e, 'HINT 2: Use $y = \\ln x$ and $a = b$.'), 'HINT 2: Use $y = \\ln x$ and $a = b$.');
  assert.equal(withoutOptions(ask('A car starts with $u = 0$ and ...', '0', '5'), 'HINT 3: Put $u = 0$ into $v = u + at$, so $s = 5$.'), 'HINT 3: Put $u = 0$ into $v = u + at$, so $s$.');
  const c = ask('If $\\cos t + \\sec t = 2$, what is $\\cos 3t + \\sec 3t$?', '1', '2', '3'); assert.equal(withoutOptions(c, 'HINT 3: Solve $\\cos t + \\frac{1}{\\cos t} = 2$.'), 'HINT 3: Solve $\\cos t + \\frac{1}{\\cos t} = 2$.', 'given in the question');
  assert.equal(withoutOptions('Give exactly 3 short, progressive Socratic hints', 'Use $F = ma$'), 'Use $F = ma$');
});

test('when a learner asks about themselves', () => {
  const asks = (q: string) => aboutLearner(q, []) !== null;
  for (const q of ['ar amar kon topic e beshi vul hocche, ajke ki porbo?', 'What should I study today?', 'where am I weak', 'What mistakes do I make most?', 'Which topic do I keep getting wrong, and why?', 'How am I doing?', 'What are my weak topics?', 'What do you know about me?', 'What do I keep getting wrong?', 'Why do I keep making mistakes?', 'What am I getting wrong?', 'where do I make mistakes', 'What mistakes do I usually make?', 'What are my most common mistakes?', 'ami kothay vul kori', 'amar bar bar ki vul hoy', 'আমি বারবার কী ভুল করি?', 'আমার কেন ভুল হয়?', 'আমার দুর্বল জায়গা কোনগুলো?', 'আমার কোন টপিকে বেশি ভুল হয়?', 'আমি কোথায় দুর্বল?', 'আজকে কী পড়ব?', 'আজকে কি পড়বো?', 'amar durbolota kothay', 'ajke ki porbo']) assert.ok(asks(q), q);
  for (const q of ['Explain the second law', 'What is a weak acid?', 'দুর্বল এসিড কোনটি?', 'দুর্বল নিউক্লিয় বল কী?', 'Is my answer wrong?', 'What am I doing wrong here?', 'Why do I always get this wrong?', 'What is wrong with option B?', 'ei onke ami ki vul korlam?', 'এই অংকে আমি কী ভুল করেছি?', 'Why did I get this wrong?', 'Which book should I read?', 'F = ma mane ki?', 'কোষ বিভাজন কী?', 'এই অংকে আমার ভুল কী?', 'physics er jonno kon boi porbo?', 'Is a weakly bound electron easy to remove?']) assert.ok(!asks(q), q);
});

test('reading the reply, on paper', () => {
  const items: Missed[] = [1, 2, 3].map((n) => ({ questionId: String(n), version: 1, stem: `s${n}`, options: ['a', 'b'], correct: 1, chosen: 2 }));
  const r = readCause('Here:\n```json\n{"cause":"formula","questions":[2,1,2],"en":"You use $\\frac{u^2}{g}$ and forget the 2 below.","bn":"তুমি সূত্রের নিচের ২ ভুলে যাও।"}\n```', items); assert.ok('cause' in r); assert.deepEqual(r.questions, [1, 2]); assert.match(r.en, /\\frac/);
  assert.deepEqual(readCause(GOOD({ questions: [2] }), items), { unsure: true }); assert.ok('problem' in readCause(GOOD({ bn: 'English only text here' }), items)); assert.ok('problem' in readCause(GOOD({ cause: 'guess' }), items));
  const f = readCause(GOOD({ questions: [1, 2, 3] }), items) as any; const two = readCause(GOOD(), items) as any;                 // the student chose B each time
  assert.deepEqual(readPrediction(LEADS('b', 'none', 'B'), items), [1, 3]); assert.equal(readPrediction(LEADS('B'), items), null); assert.equal(readPrediction('no', items), null);
  assert.deepEqual(proven(f, [1, 3])!.questions, [1, 3]); assert.equal(proven(f, [1]), null); assert.equal(proven(two, [1, 3]), null, 'it explains another one than it said'); assert.deepEqual(proven(two, [1, 2, 3])!.questions, [1, 2, 3]); assert.equal(proven(two, null), null);
  assert.doesNotMatch(predictTurns(items, f)[1]!.content, /chose|Correct/);
  assert.match(causeTurns(items)[1]!.content, /Correct: A\. The student chose: B\./);
});
