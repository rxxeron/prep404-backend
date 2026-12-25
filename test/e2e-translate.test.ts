// A question in the other language: made once by the model, checked, kept for everybody; never during a ranked exam.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { examHandedIn, examStarted } from '../packages/platform/src/exam-running.ts';
import { createAi } from '../services/ai/src/app.ts';
import { lengthLimit, partsToTranslate, readTranslation, translationKey, translationTurns } from '../services/ai/src/translate.ts';
import { featureOf } from '../packages/platform/src/switches.ts';

const ball = { stem: 'A ball is thrown up at 19.6 m/s with $g = 9.8$. How high does it go?', options: ['9.8 m', '19.6 m', 'It never stops', 'None of these'] };
const good = '[1] একটি বল 19.6 m/s বেগে উপরে ছোড়া হলো, $g = 9.8$। এটি কত উপরে উঠবে?\n[2] এটি কখনো থামে না\n[3] কোনোটিই নয়';
const read = (reply: string) => readTranslation(reply, ball, partsToTranslate(ball, 'bn'), 'bn');

test('only words are sent; numbers and formulas stay', () => {
  assert.deepEqual(partsToTranslate(ball, 'bn').map((p) => p.at), [0, 3, 4]);
  assert.deepEqual(partsToTranslate({ stem: 'কোনটি লবণ?', options: ['NaCl', '$H_2O$', 'চিনি', '12'] }, 'en').map((p) => p.at), [0, 3]);
  assert.deepEqual(partsToTranslate({ stem: 'Which is a salt?', options: ['NaCl', 'H2SO4', 'Sugar', '12 kg'] }, 'bn').map((p) => p.at), [0, 3]);
  // what to do stands in the same message as the text: as a rule in front of it the model overlooked it and solved the question
  assert.match(translationTurns(partsToTranslate(ball, 'bn'), 'bn')[1]!.content, /^Translate every numbered part into Bangla[\s\S]*\n\n\[1\] A ball[\s\S]*\n\[2\] It never stops\n\[3\] None of these$/);
  // a formula stored without its marks has no words either
  assert.deepEqual(partsToTranslate({ stem: '\\int \\frac{dx}{x} = ?', options: ['\\ln x + c', 'কোনোটিই নয়'] }, 'bn'), []);
  assert.notEqual(translationKey(ball, 'bn'), translationKey(ball, 'en'));
});

test('a translation that changes the question is not used', () => {
  assert.deepEqual(read(good), { stem: good.split('\n')[0]!.slice(4), options: ['9.8 m', '19.6 m', 'এটি কখনো থামে না', 'কোনোটিই নয়'] });
  assert.ok(!('problem' in read(good.replace('19.6 m/s', '১৯.৬ m/s'))), 'Bangla digits are the same number');
  const problem = (r: string) => (read(r) as any).problem;
  assert.equal(problem(good.replace('19.6', '16.9')), 'the numbers changed'); assert.equal(problem(good.replace('$g = 9.8$', '$g = 10$')), 'a formula changed');
  assert.equal(problem(good.split('\n').slice(0, 2).join('\n')), 'parts are missing'); assert.equal(problem(good.replace('কোনোটিই নয়', 'এটি কখনো থামে না')), 'two options became the same');
  assert.equal(problem(`[1] ${ball.stem}\n[2] It never stops\n[3] None`), 'it is in the wrong language'); assert.equal(problem(good + ' '.repeat(3) + 'ব্যাখ্যা '.repeat(20)), 'it says more than the question');
  assert.equal(problem('Sure! Here it is.'), 'parts are missing');
});

test('what the model writes around the translation is left out', () => {
  const clean = read(good);
  assert.deepEqual(read(`Sure, here it is:\n\n${good}\n\nব্যাখ্যা: $v^2 = u^2 - 2gh$, তাই উত্তর 19.6 m।`), clean);
  assert.deepEqual(read(good.replace('[1]', '**[১]**') + '\n[1] again\n[7] more'), clean);
  assert.deepEqual(read(good.replace('$g = 9.8$', '\\(g = 9.8\\)')), clean, 'the other marks for a formula');
  // the length limit ended it in the middle of the last option
  assert.equal((readTranslation(good.slice(0, -4), ball, partsToTranslate(ball, 'bn'), 'bn', true) as any).problem, 'the answer was cut off');
  assert.deepEqual(readTranslation(`${good}\n\nব্যাখ্যা: ধরি`, ball, partsToTranslate(ball, 'bn'), 'bn', true), clean, 'the cut is in what is left out');
});

test('a number may become a word, but only the same one', () => {
  const q = { stem: 'Two balls are thrown from 3 roofs', options: ['One of them'] }; const tried = (r: string) => readTranslation(r, q, partsToTranslate(q, 'bn'), 'bn') as any;
  assert.equal(tried('[1] ৩টি ছাদ থেকে ২টি বল ছোড়া হলো\n[2] তাদের ১টি').stem, '৩টি ছাদ থেকে ২টি বল ছোড়া হলো');
  assert.equal(tried('[1] তিনটি ছাদ থেকে দুটি বল ছোড়া হলো\n[2] তাদের একটি').problem, undefined);
  assert.equal(tried('[1] ৪টি ছাদ থেকে দুটি বল ছোড়া হলো\n[2] তাদের একটি').problem, 'the numbers changed');
});

test('a long formula is not sent, and comes back in its place', () => {
  const long = '$\\begin{vmatrix} 1 & 2 \\\\ 3 & 4 \\end{vmatrix}$'; const q = { stem: `Find ${long} and $x$`, options: ['It is zero', `Same as ${long}`] };
  const parts = partsToTranslate(q, 'bn'); assert.deepEqual(parts.map((p) => p.text), ['Find $E_{101}$ and $x$', 'It is zero', 'Same as $E_{102}$']);
  assert.deepEqual(readTranslation('[1] $E_{101}$ ও $x$ নির্ণয় কর\n[2] এটি শূন্য\n[3] এটি $E_{102}$', q, parts, 'bn'), { stem: `${long} ও $x$ নির্ণয় কর`, options: ['এটি শূন্য', `এটি ${long}`] });
  assert.equal((readTranslation('[1] $E_{102}$ ও $x$ নির্ণয় কর\n[2] এটি শূন্য\n[3] এটি $E_{101}$', q, parts, 'bn') as any).problem, 'a formula changed');
  assert.ok(lengthLimit(parts) < 140); assert.equal(lengthLimit([{ at: 0, text: 'x'.repeat(2_500), held: [] }]), 600);
});

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string) => new SignJWT({ app_metadata: {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('2h').sign(secret);
let lite: PGlite, ai: any; const kv = memoryKv(); let replies: string[] = []; let asked = 0; let hold: Promise<void> | null = null; let with_: any[] = [];
const translate = async (id: string, body: unknown = { to: 'bn', ...ball }) => {
  const r = await ai.app.inject({ method: 'POST', url: '/api/v2/ai/translations', payload: body, headers: { authorization: `Bearer ${await token(id)}` } });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const used = async (id: string) => (await lite.query<any>(`SELECT translations, requests FROM ai.usage_daily WHERE user_id = $1`, [id])).rows[0];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  await lite.exec(`INSERT INTO ai.fleet_nodes (id, base_url, priority) VALUES ('lab1', 'https://lab1.example', 100)`);
  ai = createAi({ db: pgliteDb(lite, 'ai'), bus: memoryBus(), verify, kv, retryAfterMs: 1, translateWaitMs: 400, llm: async (_n: any, _t: any, _s: any, ctx: any) => { asked++; with_.push(ctx); if (hold) await hold; const text = replies.shift() ?? good; if (text === 'down') throw new Error('gone'); return { text, model: 'm' }; } });
});

test('the first learner waits for the model, the next one gets the kept translation', async () => {
  const [a, b] = [randomUUID(), randomUUID()]; const first = await translate(a);
  assert.deepEqual([first.status, first.body.to, first.body.options[3], first.body.options[0]], [200, 'bn', 'কোনোটিই নয়', '9.8 m']);
  assert.deepEqual((await translate(b)).body, first.body); assert.equal(asked, 1);
  assert.deepEqual(await used(a), { translations: 1, requests: 0 }, 'apart from the messages to the tutor'); assert.equal(await used(b), undefined);
  // a corrected question is another text
  await translate(b, { to: 'bn', ...ball, options: ['9.8 m', '19.7 m', 'It never stops', 'None of these'] }); assert.equal(asked, 2);
});

test('a bad answer is tried once more, then refused, and nothing is counted', async () => {
  const id = randomUUID(); const other = { to: 'bn', stem: 'What is force?', options: ['Mass times acceleration', '5'] };
  replies = ['no idea', '[1] বল কী?\n[2] ভর গুণ ত্বরণ']; with_ = []; assert.equal((await translate(id, other)).body.stem, 'বল কী?');
  assert.deepEqual(with_.map((c) => c.model), [undefined, 'bhaiya'], 'another version of the model gets the second try'); assert.ok(with_[0].maxTokens < 140);
  replies = ['no idea', 'still none']; const no = await translate(id, { ...other, stem: 'What is work?' });
  assert.deepEqual([no.status, no.body.error], [422, 'not_translated']); assert.equal((await used(id)).translations, 1);
  // asking again does not start the same work again
  const before = asked; assert.equal((await translate(randomUUID(), { ...other, stem: 'What is work?' })).status, 422); assert.equal(asked, before);
});

test('a slow model: the learner hears that it is being made, and asks again', async () => {
  let go = () => {}; hold = new Promise((r) => { go = r; }); const before = asked; const id = randomUUID(); const q = { to: 'bn', stem: 'What is power?', options: ['Work per second'] };
  replies = ['[1] ক্ষমতা কী?\n[2] প্রতি সেকেন্ডে কাজ']; const first = await translate(id, q);
  assert.deepEqual([first.status, first.body], [202, { status: 'working', retryAfterMs: 4_000 }]);
  assert.equal((await translate(id, q)).status, 202); assert.equal((await used(id)).translations, 1, 'asking again costs nothing');
  go(); hold = null; assert.equal((await translate(id, q)).body.stem, 'ক্ষমতা কী?'); assert.equal(asked, before + 1);
});

test('one at a time, and a full line says so at once', async () => {
  let go = () => {}; hold = new Promise((r) => { go = r; }); const before = asked; const id = randomUUID(); const ask = (n: number) => translate(id, { to: 'bn', stem: `What is heat number ${n}?`, options: ['5'] });
  const all = await Promise.all([20, 21, 22, 23, 24, 25].map(ask)); assert.ok(all.every((r) => r.status === 202)); assert.equal(asked, before + 1, 'the model has one of them');
  const full = await ask(26); assert.deepEqual([full.status, full.body.error], [503, 'ai_busy']); assert.equal((await used(id)).translations, 6);
  replies = [20, 21, 22, 23, 24, 25].map((n) => `[1] তাপ নম্বর ${n} কী?`); go(); hold = null;
  await new Promise((r) => setTimeout(r, 300)); assert.equal((await ask(25)).body.stem, 'তাপ নম্বর 25 কী?');
});

test('no answer at all: said plainly, not counted, and tried again later', async () => {
  const id = randomUUID(); const q = { to: 'bn', stem: 'What is light?', options: ['A wave'] }; replies = ['down', 'down'];
  const no = await translate(id, q); assert.deepEqual([no.status, no.body.error], [503, 'ai_unavailable']); assert.doesNotMatch(no.body.message, /question is saved/);
  assert.equal((await used(id)).translations, 0); replies = [];
});

test('the switch for the AI helper stops it too', () => { assert.equal(featureOf('POST', '/api/v2/ai/translations'), 'aiBhaiya'); });

test('two learners at the same moment share one answer', async () => {
  let go = () => {}; hold = new Promise((r) => { go = r; }); const before = asked; const q = { to: 'bn', stem: 'What is energy?', options: ['Work done', '1 J'] };
  replies = ['[1] শক্তি কী?\n[2] কৃত কাজ']; const both = [translate(randomUUID(), q), translate(randomUUID(), q)];
  await new Promise((r) => setTimeout(r, 200)); go(); hold = null;
  assert.deepEqual((await Promise.all(both)).map((r) => r.body.stem), ['শক্তি কী?', 'শক্তি কী?']); assert.equal(asked, before + 1);
});

test('nothing to translate costs nothing, and there is a daily limit', async () => {
  const id = randomUUID(); const before = asked;
  assert.deepEqual((await translate(id, { to: 'bn', stem: '$2 + 2 = ?$', options: ['4', '5'] })).body, { to: 'bn', stem: '$2 + 2 = ?$', options: ['4', '5'] }); assert.equal(asked, before);
  await lite.query(`INSERT INTO ai.usage_daily (user_id, day, translations) VALUES ($1, (now() AT TIME ZONE 'Asia/Dhaka')::date, 40)`, [id]);
  assert.deepEqual([(await translate(id, { to: 'bn', stem: 'What is mass?', options: ['Matter'] })).status, (await translate(id)).status], [429, 200]);
});

test('no translation while a ranked exam runs, not even a kept one', async () => {
  const id = randomUUID(); await examStarted(kv, id, 'a1', new Date(Date.now() + 600_000));
  assert.deepEqual([(await translate(id)).status, (await translate(id)).body.error], [409, 'exam_running']);
  await examHandedIn(kv, id, 'a1'); assert.equal((await translate(id)).status, 200);
});
