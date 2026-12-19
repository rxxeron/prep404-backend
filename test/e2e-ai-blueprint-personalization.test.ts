// E2E tests for university marking-distribution generation, 7-day no-repeat, Mistake Vault personalization, cross-check, mentor assist & handover tickets.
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

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) =>
  new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setAudience('authenticated')
    .setExpirationTime('1h')
    .sign(secret);

let clock = Date.parse('2026-12-19T10:00:00Z');
let lite: PGlite;
let db: Db;
let ai: ReturnType<typeof createAi>;
const learnerId = randomUUID();
const staffId = randomUUID();
let learnerTok: string;
let staffTok: string;

let repeatMode = false;
let genCounter = 0;

const modalMock: Llm = async (_node, turns, _signal, ctx) => {
  const prompt = turns.at(-1)?.content ?? '';
  if (prompt.includes('independent QA cross-checker')) {
    const isWrongKeyCase = prompt.includes('WRONG_KEY_CASE');
    return {
      text: JSON.stringify({
        derivedIndex: isWrongKeyCase ? 2 : 1,
        confidence: 0.96,
        issues: isWrongKeyCase ? ['Claimed option does not match F=ma calculation'] : [],
        suggestedFix: isWrongKeyCase ? 'Change correct option to C (6 N)' : '',
      }),
      model: 'prep404-gemma4-e4b',
    };
  }
  if (prompt.includes('cross-checking a human mentor reply')) {
    return {
      text: JSON.stringify({ approved: true, issues: [], improvedReply: 'Verified: F = ma = 6 N.' }),
      model: 'prep404-gemma4-e4b',
    };
  }
  if (prompt.includes('assisting a human Prep404 mentor')) {
    return { text: 'Start by resolving the force vector along the incline using $F_x = mg\\sin\\theta$.', model: 'prep404-gemma4-e4b' };
  }

  // Blueprint or personalized MCQ generation
  const subj = ctx?.subject ?? 'Physics';
  genCounter += 1;
  const stem = repeatMode
    ? `Repeated ${subj} admission question stem about conservation of momentum`
    : `Fresh ${subj} admission question #${genCounter} for university test`;
  return {
    text: JSON.stringify({
      questions: [
        {
          stem,
          topic: subj === 'Chemistry' ? 'Hydrocarbons & Isomerism' : 'Newtonian Mechanics',
          options: [
            { body: 'Option A', isCorrect: false },
            { body: 'Option B', isCorrect: true },
            { body: 'Option C', isCorrect: false },
            { body: 'Option D', isCorrect: false },
          ],
          explanation: 'Step-by-step derivation.',
        },
        {
          stem: `Backup fresh ${subj} question #${genCounter + 1000}`,
          topic: subj,
          options: [
            { body: 'Option A', isCorrect: true },
            { body: 'Option B', isCorrect: false },
            { body: 'Option C', isCorrect: false },
            { body: 'Option D', isCorrect: false },
          ],
          explanation: 'Derived cleanly.',
        },
      ],
    }),
    model: 'prep404-gemma4-e4b',
  };
};

async function call(method: string, url: string, auth?: string, body?: unknown) {
  const r = await ai.app.inject({
    method,
    url,
    payload: body as any,
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
  });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  db = pgliteDb(lite, 'ai');
  ai = createAi({
    db,
    bus: memoryBus(),
    verify,
    llm: modalMock,
    modal: { baseUrl: 'https://modal.example', llm: modalMock },
    now: () => new Date(clock),
  });
  [learnerTok, staffTok] = await Promise.all([token(learnerId), token(staffId, 'content_lead')]);
});

test('blueprints: exposes university subject marking distributions and enforces 7-day no-repeat', async () => {
  const bps = await call('GET', '/api/v2/ai/blueprints');
  assert.equal(bps.status, 200);
  assert.equal(bps.body.noRepeatWindowDays, 7);
  const nsu = bps.body.blueprints.find((b: any) => b.code === 'NSU');
  assert.equal(nsu.negativeMark, 0);

  // Day 0: generate BUET questions distributed across Physics, Chemistry, Math
  repeatMode = true;
  const g1 = await call('POST', '/api/v2/management/ai/generate-blueprint-questions', staffTok, {
    universityCode: 'BUET',
    totalQuestions: 3,
  });
  assert.equal(g1.status, 200);
  assert.equal(g1.body.universityCode, 'BUET');
  assert.equal(g1.body.negativeMark, 0.25);
  assert.equal(g1.body.questions.length, 3);
  assert.equal(g1.body.skippedRepeats, 0);

  // Day 3: within 7 days -> repeated stem is skipped and backup fresh question is picked
  clock += 3 * 86_400_000;
  const g2 = await call('POST', '/api/v2/management/ai/generate-blueprint-questions', staffTok, {
    universityCode: 'BUET',
    totalQuestions: 3,
  });
  assert.equal(g2.status, 200);
  assert.equal(g2.body.skippedRepeats, 3, 'all 3 repeated stems blocked within 7 days');
  assert.ok(g2.body.questions.every((q: any) => q.stem.startsWith('Backup fresh')));

  // Day 11 (> 7 days after Day 0) -> original stem is eligible again
  clock += 8 * 86_400_000;
  const g3 = await call('POST', '/api/v2/management/ai/generate-blueprint-questions', staffTok, {
    universityCode: 'BUET',
    totalQuestions: 3,
  });
  assert.equal(g3.status, 200);
  assert.equal(g3.body.skippedRepeats, 0, 'allowed again after 7-day cooldown');
  repeatMode = false;
});

test('personalization: learns from Mistake Vault, diagnoses prerequisites, and enforces per-learner 7-day no-repeat', async () => {
  // Record two mistakes for the learner
  const m1 = await call('POST', '/api/v2/ai/mistakes/record', learnerTok, {
    universityCode: 'BUET',
    subjectName: 'Chemistry',
    topicName: 'Benzene Electrophilic Substitution',
    stem: 'Repeated Chemistry admission question stem about conservation of momentum',
    isWrong: true,
  });
  assert.equal(m1.status, 201);
  const m2 = await call('POST', '/api/v2/ai/mistakes/record', learnerTok, {
    universityCode: 'BUET',
    subjectName: 'Physics',
    topicName: 'Orbital Velocity & Escape Velocity',
    isWrong: true,
  });
  assert.equal(m2.status, 201);

  // Personalized exam should include prerequisite gaps and skip the stem seen above
  repeatMode = true;
  const pe = await call('POST', '/api/v2/ai/personalized-exam', learnerTok, {
    universityCode: 'BUET',
    totalQuestions: 3,
  });
  repeatMode = false;
  assert.equal(pe.status, 200);
  assert.ok(pe.body.aiActionPlan.prerequisiteGaps.length >= 2);
  assert.ok(pe.body.aiActionPlan.recommendation.includes('Revise foundational topic'));
  assert.ok(pe.body.skippedRepeats >= 1, 'previously seen Chemistry stem blocked within 7 days');
  assert.ok(pe.body.questions.some((q: any) => q.personalizedFromMistakes === true));
});

test('crosscheck, mentor assist & 1-tap handover ticket', async () => {
  const okCheck = await call('POST', '/api/v2/management/ai/crosscheck-question', staffTok, {
    stem: 'A 2 kg mass accelerates at 3 m/s^2. What is F?',
    options: ['4 N', '6 N', '8 N', '10 N'],
    claimedCorrectIndex: 1,
    subjectName: 'Physics',
  });
  assert.equal(okCheck.status, 200);
  assert.equal(okCheck.body.status, 'pass');
  assert.equal(okCheck.body.agreement, true);

  const conflictCheck = await call('POST', '/api/v2/management/ai/crosscheck-question', staffTok, {
    stem: 'WRONG_KEY_CASE: A 2 kg mass accelerates at 3 m/s^2.',
    options: ['4 N', '8 N', '6 N', '10 N'],
    claimedCorrectIndex: 0,
    subjectName: 'Physics',
  });
  assert.equal(conflictCheck.status, 200);
  assert.equal(conflictCheck.body.status, 'conflict');
  assert.equal(conflictCheck.body.agreement, false);
  assert.equal(conflictCheck.body.aiDerivedIndex, 2);

  const draft = await call('POST', '/api/v2/management/ai/mentor-assist', staffTok, {
    mode: 'draft',
    learnerQuestion: 'How do I resolve force on an inclined plane?',
    subjectName: 'Physics',
  });
  assert.equal(draft.status, 200);
  assert.ok(draft.body.suggestedReply.includes('mg'));

  const ver = await call('POST', '/api/v2/management/ai/mentor-assist', staffTok, {
    mode: 'verify',
    learnerQuestion: 'Find F for m=2, a=3',
    mentorDraftReply: 'Use F = ma = 6 N',
  });
  assert.equal(ver.status, 200);
  assert.equal(ver.body.approved, true);

  const conv = await call('POST', '/api/v2/ai/conversations', learnerTok, { persona: 'tutor' });
  const ho = await call('POST', `/api/v2/ai/conversations/${conv.body.conversationId}/handover`, learnerTok, {
    reason: 'explicit_human_request',
    priority: 'high',
    note: 'Need a human mentor to explain organic mechanism',
  });
  assert.equal(ho.status, 201);
  assert.equal(ho.body.status, 'open');
  assert.equal(ho.body.targetRoute, '/mentors');
});
