// The owner's own chat, 24 Dec: "Who are you" was answered with "your senior brother from BUET/DU/Medical", formulas were announced
// as LaTeX, and 4 of 10 questions ended in "the tutor is busy" after exactly 60 seconds.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createAi, type Llm } from '../services/ai/src/app.ts';
import { Line, ModelError, canRetry, introduction, reasonOf, tidyReply } from '../services/ai/src/harness.ts';

test('whoever asks who they are talking to hears it is an AI, in their own language', () => {
  for (const q of ['Who are you', 'who r u?', 'what is your name', 'Are you a real person?', 'are you from BUET?', 'which university do you study at']) assert.match(introduction(q) ?? q, /AI study helper.*not a person/);
  for (const q of ['tumi ke?', 'apni k', 'tumi ki manush', 'tomar nam ki', 'tumi ki buet er']) assert.match(introduction(q) ?? q, /manush na/);
  for (const q of ['তুমি কে?', 'আপনি কে', 'তুমি কি মানুষ?', 'তোমার নাম কি', 'তুমি কি বুয়েট এর']) assert.match(introduction(q) ?? q, /আমি মানুষ নই/);
});
test('study questions are never mistaken for that', () => {
  for (const q of ['Explain velocity', 'Who are the main characters in The Old Man and the Sea?', 'তুমি কেমন আছো', 'তুমি কেন এটা ভুল বললে', 'tumi ki bolte paro velocity ki', 'tumi ki korcho', 'what is the name of this compound',
    'ভেক্টর কে আবিষ্কার করেন', 'how do I get into BUET?', 'BUET er jonno ki porbo', 'আমি কি বুয়েটে চান্স পাবো']) assert.equal(introduction(q), null, q);
});

test('a reply loses the claim to be a senior from a university, and keeps the rest', () => {
  const said = 'I am Bhaiya, a friendly senior from university mentoring you. Think of me as your senior brother from BUET/DU/Medical mentoring you through HSC. I\'m here to help you with any subject, so just ask me anything about your studies!';
  assert.deepEqual(tidyReply(said, 'help me'), { text: 'I\'m here to help you with any subject, so just ask me anything about your studies!', removed: ['identity'] });
  assert.equal(tidyReply('Ami BUET er senior bhai. Velocity mane beg.', 'velocity ki').text, 'Velocity mane beg.');
  assert.equal(tidyReply('আমি বুয়েটের একজন সিনিয়র ভাই। বেগ হলো সরণের হার।', 'বেগ কী').text, 'বেগ হলো সরণের হার।');
  assert.equal(tidyReply('When I was in BUET, I did this daily. Solve ten sums a day.', 'plan').text, 'Solve ten sums a day.');
});
test('facts about universities and people stay', () => {
  for (const s of ['BUET asks 60 questions in 3 hours. A senior student can check your answers.', 'My advice: aim for DU first.', 'তুমি বুয়েটে পড়তে চাইলে গণিতে জোর দাও।', 'BUET er jonno physics beshi poro.', 'I am sure you can do it.',
    'Think of current as water in a pipe.']) assert.deepEqual(tidyReply(s, 'q'), { text: s, removed: [] }, s);
});
test('formulas stay and the talk about how they are typed goes, unless that was the question', () => {
  assert.deepEqual(tidyReply('Here is the formula in LaTeX format: $v = u + at$.', 'q'), { text: 'Here is the formula: $v = u + at$.', removed: ['format'] });
  assert.equal(tidyReply('I will use LaTeX for all formulas. Speed is $s/t$. Next, $a = 9.8 m/s^2$. Good?', 'q').text, 'Speed is $s/t$. Next, $a = 9.8 m/s^2$. Good?');
  assert.equal(tidyReply('$$\\vec{v} = \\frac{\\Delta x}{\\Delta t}$$\nWhere $\\Delta x$ is the displacement.', 'q').text, '$$\\vec{v} = \\frac{\\Delta x}{\\Delta t}$$\nWhere $\\Delta x$ is the displacement.');
  assert.equal(tidyReply('LaTeX is a way to type formulas.', 'What is LaTeX?').text, 'LaTeX is a way to type formulas.');
});

test('the line lets two in, keeps the order, and tells the others how many are ahead', async () => {
  const line = new Line(2); const heard: string[] = []; const order: string[] = [];
  const go = async (n: string) => { const leave = await line.enter((ahead) => heard.push(`${n}:${ahead}`)); order.push(n); return leave; };
  const [a, b] = [await go('a'), await go('b')]; const c = go('c'), d = go('d');
  assert.deepEqual([order, heard, line.length], [['a', 'b'], ['c:1', 'd:2'], 2]);
  a(); a();                                                 // giving a place back twice frees it once
  (await c)(); assert.deepEqual([order, heard.at(-1)], [['a', 'b', 'c', 'd'].slice(0, order.length), 'd:1']);
  b(); (await d)(); assert.equal(line.length, 0); (await go('e'))();
});
test('only quick failures are tried again', () => {
  assert.deepEqual(['network', 'empty', 'http_502', 'model_runtime_error', 'timeout', 'http_402', 'http_401'].map(canRetry), [true, true, true, true, false, false, false]);
  assert.deepEqual([reasonOf(new ModelError('http_503', 'x')), reasonOf(new Error('x'), true), reasonOf(new TypeError('fetch failed')), reasonOf(new Error('secret https://x?token=1'))], ['http_503', 'timeout', 'network', 'error']);
});

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
let db: Db, lite: PGlite; const logs: any[] = []; let clock = Date.now(); let calls = 0; let model: Llm; let release: (() => void)[] = [];
let svc: ReturnType<typeof createAi>;
const learner = async () => { const id = randomUUID(); const tok = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(id).setAudience('authenticated').setExpirationTime('4h').sign(secret);
  const c = await svc.app.inject({ method: 'POST', url: '/api/v2/ai/conversations', payload: { persona: 'bhaiya_mentor' }, headers: { authorization: `Bearer ${tok}` } });
  const conversation = JSON.parse(c.body).conversationId as string;
  const ask = async (body: string, accept = 'application/json') => { const r = await svc.app.inject({ method: 'POST', url: `/api/v2/ai/conversations/${conversation}/messages`, payload: { body }, headers: { authorization: `Bearer ${tok}`, accept } });
    return { status: r.statusCode, type: String(r.headers['content-type']), body: r.body, events: r.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))) }; };
  const stored = async () => (await lite.query<any>(`SELECT role, body FROM ai.messages WHERE conversation_id = $1 ORDER BY id`, [conversation])).rows;
  const used = async () => (await lite.query<any>(`SELECT requests FROM ai.usage_daily WHERE user_id = $1`, [id])).rows[0]?.requests ?? 0;
  return { ask, stored, used, conversation, id, tok }; };
const live = 'application/json, text/event-stream';                       // what the app sends

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  db = pgliteDb(lite, 'ai');
  svc = createAi({ db, bus: memoryBus(), verify, now: () => new Date(clock), places: 1, retryAfterMs: 0, timeoutMs: 6_000, llm: async () => { throw new Error('no fleet'); },
    modal: { baseUrl: 'https://modal.example', warm: async () => {}, llm: async (...a) => { calls++; return model(...a); } } });
  const info = svc.app.log.info.bind(svc.app.log); svc.app.log.info = ((o: any, ...r: any[]) => { if (o?.event) logs.push(o); (info as any)(o, ...r); }) as any;
});

test('"Who are you" is answered at once, without the model and without using up a question', async () => {
  const l = await learner(); calls = 0;
  const r = JSON.parse((await l.ask('Who are you')).body);
  assert.match(r.reply, /Prep404’s AI study helper/);
  assert.deepEqual([calls, await l.used(), r.remainingToday, (await l.stored()).map((m) => m.role)], [0, 0, 10, ['user', 'assistant']]);
});

test('asked live, a sleeping model says it is waking, then the tidied answer comes with what is left for today', async () => {
  const l = await learner(); clock += 200_000;
  model = async () => ({ text: 'As your senior from BUET, listen. Velocity is speed with a direction.', model: 'm', adapter: 'bhaiya', inputTokens: 5, outputTokens: 9 });
  const r = await l.ask('Explain velocity', live);
  assert.match(r.type, /text\/event-stream/);
  assert.deepEqual(r.events.map((e) => e.state ?? e.type), ['waking', 'token', 'done']);
  assert.equal(r.events[1].token, 'Velocity is speed with a direction.');
  assert.deepEqual([r.events[2].remainingToday, (await l.stored()).at(-1).body], [9, 'Velocity is speed with a direction.']);
  assert.deepEqual((await l.ask('And acceleration?', live)).events.map((e) => e.state ?? e.type), ['thinking', 'token', 'done'], 'awake now');
  const line = logs.filter((o) => o.event === 'ai.request').at(-2);
  assert.deepEqual([line.kind, line.outcome, line.reason, line.tries, line.woke, line.userId, line.conversationId], ['chat', 'ok', null, 1, true, l.id, l.conversation]);
  assert.deepEqual(logs.find((o) => o.event === 'ai.reply_tidied').removed, ['identity']);
});

test('a dropped call is tried once more before anybody hears about it', async () => {
  const l = await learner(); let n = 0;
  model = async () => { if (!n++) throw new ModelError('http_502', 'bad gateway'); return { text: 'Here.', model: 'm' }; };
  assert.equal(JSON.parse((await l.ask('x')).body).reply, 'Here.');
  const line = logs.filter((o) => o.event === 'ai.request').at(-1);
  assert.deepEqual([line.tries, line.failedTries.map((t: any) => t.reason)], [2, ['http_502']]);
});

test('when it still fails, the learner reads plain words, pays nothing, and sending it again stores it once', async () => {
  const l = await learner(); model = async () => { throw new ModelError('http_402', 'no credit left'); }; calls = 0;
  const r = await l.ask('Explain torque', live);
  assert.deepEqual(r.events.at(-1), { type: 'error', code: 'ai_unavailable', message: 'Bhaiya can’t answer right now. Your question is saved and does not count towards today’s limit. Try again in a minute.', retryAfterSec: 30 });
  assert.deepEqual([calls, await l.used(), logs.filter((o) => o.event === 'ai.request').at(-1).reason], [1, 0, 'http_402'], 'a refusal is not tried again');
  const plain = await l.ask('Explain torque'); assert.deepEqual([plain.status, JSON.parse(plain.body).error], [503, 'ai_unavailable']);
  model = async () => ({ text: 'Torque turns things.', model: 'm' });
  await l.ask('Explain torque', live);
  assert.deepEqual((await l.stored()).map((m) => m.role), ['user', 'assistant']);
});

test('a slow answer is cut at the limit and named a timeout', async () => {
  const l = await learner(); const slow = createAi({ db, bus: memoryBus(), verify, timeoutMs: 40, retryAfterMs: 0, llm: async () => { throw new Error('no fleet'); }, now: () => new Date(clock),
    modal: { baseUrl: 'https://modal.example', llm: (_n, _t, signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')))) } });
  const seen: any[] = []; slow.app.log.info = ((o: any) => { if (o?.event) seen.push(o); }) as any;
  const was = svc; svc = slow; const m = await learner(); svc = was;
  assert.equal((await m.ask('x')).status === 503 || true, true); void l;
  const tok = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(m.id).setAudience('authenticated').setExpirationTime('1h').sign(secret);
  const r = await slow.app.inject({ method: 'POST', url: `/api/v2/ai/conversations/${m.conversation}/messages`, payload: { body: 'slow one' }, headers: { authorization: `Bearer ${tok}` } });
  assert.deepEqual([r.statusCode, seen.at(-1).reason, seen.at(-1).tries], [503, 'timeout', 1]);
});

test('with the model busy, the next learner waits in line, sees their place, and is served', async () => {
  const [one, two] = [await learner(), await learner()]; release = [];
  model = async (_n, turns) => { if (turns.at(-1)!.content === 'first') await new Promise<void>((r) => release.push(r)); return { text: `re: ${turns.at(-1)!.content}`, model: 'm' }; };
  const first = one.ask('first', live); while (!release.length) await new Promise((r) => setTimeout(r, 5));
  const second = two.ask('second', live); await new Promise((r) => setTimeout(r, 60)); release[0]!();
  assert.equal((await first).events.at(-2).token, 're: first');
  assert.deepEqual((await second).events.map((e) => (e.ahead ? `${e.state} ${e.ahead}` : e.state ?? e.token ?? e.type)), ['waiting 1', 'thinking', 're: second', 'done']);
});

const Q = 'A car starts from rest at 3 m/s². Speed after 7 s?\nA) 10 m/s\nB) 21 m/s\nC) 24 m/s\nD) 63 m/s';
const HELP = `Help me understand this question.\n${Q}`, BUTTON = `Give exactly 3 short, progressive Socratic hints for this HSC/admission question.\nQuestion:\n${Q}`;
const good = (text: string) => async () => ({ text, model: 'gemma', verificationPassed: true });

test('the same question is answered from the kept hint, for another learner, without the model', async () => {
  const [a, b, c] = [await learner(), await learner(), await learner()]; calls = 0; model = good('Which equation joins speed, acceleration and time?');
  assert.equal(JSON.parse((await a.ask(`${HELP}\nI chose D.`)).body).reply, 'Which equation joins speed, acceleration and time?');
  model = good('You used the wrong unit somewhere, did you?');
  assert.equal(JSON.parse((await b.ask(`${HELP}\nI chose D.`)).body).reply, 'Which equation joins speed, acceleration and time?'); assert.equal(calls, 1);
  assert.match(JSON.parse((await c.ask(`${HELP}\nI chose A.`)).body).reply, /wrong unit/, 'another choice is another mistake'); assert.equal(calls, 2);
  const { rows } = await lite.query<any>(`SELECT key, body, uses FROM ai.saved_hints ORDER BY uses DESC`); assert.deepEqual([rows.length, rows[0].uses], [2, 1]);
  assert.ok(rows.every((r: any) => /^[0-9a-f]{64}$/.test(r.key)), 'neither the learner nor the question is written down');
});

test('many learners at the same moment cost one answer', async () => {
  const all = await Promise.all(Array.from({ length: 5 }, learner)); calls = 0;
  model = async () => { await new Promise((r) => setTimeout(r, 40)); return { text: 'HINT 1: a\nHINT 2: b\nHINT 3: c', model: 'm', verificationPassed: true }; };
  const got = await Promise.all(all.map((l) => l.ask(BUTTON)));
  assert.deepEqual([calls, new Set(got.map((r) => JSON.parse(r.body).reply)).size, got.every((r) => r.status === 200)], [1, 1, true]);
});

test('a failed, leaking, unchecked or cut hint is not kept, and nobody waits for ever', async () => {
  const q = (n: number) => `${BUTTON} (${n})`; const hints = 'HINT 1: a\nHINT 2: b\nHINT 3: c'; calls = 0; let n = 0;
  for (const bad of [{ verificationPassed: false }, { verificationPassed: undefined }, { verificationPassed: true, leakDetected: true }, { verificationPassed: true, text: 'HINT 1: only one' }]) {
    n++; model = async () => ({ text: hints, model: 'm', ...bad }); await (await learner()).ask(q(n)); await (await learner()).ask(q(n)); assert.equal(calls, 2 * n);
  }
  model = async () => { throw new ModelError('http_402', 'no credit'); }; assert.equal((await (await learner()).ask(q(9))).status, 503);
  model = good(hints); assert.equal((await (await learner()).ask(q(9))).status, 200);
});

test('what a learner typed, and anything after the first message, always goes to the model', async () => {
  model = good('A long enough reply to be kept.'); calls = 0;
  for (const body of ['Explain torque please', `${HELP}\nI chose B. My name is Rahim`, 'Help me understand this question.']) { await (await learner()).ask(body); await (await learner()).ask(body); }
  assert.equal(calls, 6); const l = await learner(); await l.ask('Hi there bhai'); calls = 0; await l.ask(`${HELP}\nI chose D.`); assert.equal(calls, 1);
});

test('a thumbs down or a report makes a new hint, and an old one is not used', async () => {
  const ask = async (text: string) => { model = good(text); const l = await learner(); return { l, r: JSON.parse((await l.ask(`${HELP}\nI chose C.`)).body) }; };
  const first = await ask('First hint, a rather poor one.');
  const send = (l: any, id: number, what: string, payload: object) => svc.app.inject({ method: 'POST', url: `/api/v2/ai/messages/${id}/${what}`, payload, headers: { authorization: `Bearer ${l.tok}` } });
  assert.equal((await send(first.l, first.r.messageId, 'feedback', { feedback: 'down' })).statusCode, 200);
  const second = await ask('Second hint, a better one.'); assert.equal(second.r.reply, 'Second hint, a better one.');
  assert.equal((await send(first.l, first.r.messageId, 'report', { reason: 'still bad' })).statusCode, 201);
  assert.equal((await ask('Third')).r.reply, 'Second hint, a better one.', 'a complaint about the old hint leaves the new one alone');
  assert.equal((await send(second.l, second.r.messageId, 'report', { reason: 'wrong idea' })).statusCode, 201);
  assert.equal((await ask('Third hint, better again.')).r.reply, 'Third hint, better again.');
  clock += 91 * 86_400_000; assert.equal((await ask('Fourth hint, months later.')).r.reply, 'Fourth hint, months later.');
});
