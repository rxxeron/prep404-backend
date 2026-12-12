// Prep404 load + failure model. Compares:
//   A "sync"  – current style: autosave to Postgres, submit calls progress over HTTP inside the DB transaction.
//   B "v2"    – proposed: autosave to Redis, submit = one local tx + outbox, progress consumes events async.
import { Sim, Pool, Database, Node, rng, pct, type Proc } from './engine.ts';

export type Arch = 'A-sync' | 'B-v2' | 'C-v2.1';
export type Fault = 'none' | 'progress-down' | 'db-failover' | 'redis-down';

export interface Scenario {
  arch: Arch; fault: Fault; users: number; seed: number; arrival?: 'spread' | 'autosubmit';
  assessment: { instances: number; pool: number }; progress: { instances: number; pool: number };
  dbCores: number; dbMaxConn: number; otherConns: number;
}

export interface Result {
  scenario: string; arch: Arch; fault: Fault; users: number;
  committed: number; lost: number; duplicates: number;
  firstTryOk: number; p50: number; p95: number; p99: number; max: number;
  autosaveP99: number; peakDbActive: number; connBudget: number; maxPoolWaitMs: number;
  maxEventLagS: number; drainedAtS: number; dbQueries: number; resultP99: number;
}

const DEADLINE = 12 * 60_000;            // simulate last 12 min of a 60 min exam; deadline at t=12m
const CLIENT_TIMEOUT = 10_000;
const ACQUIRE_TIMEOUT = 5_000;
const HTTP_TIMEOUT = 5_000;
const BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];

export function runScenario(sc: Scenario): Result {
  const sim = new Sim(); const r = rng(sc.seed);
  const db = new Database(sc.dbCores, sc.dbMaxConn);
  const mk = (name: string, n: number, pool: number) => Array.from({ length: n }, (_, i) => ({
    node: new Node(`${name}-${i}`), pool: new Pool(`${name}-${i}`, pool) }));
  const asmt = mk('assessment', sc.assessment.instances, sc.assessment.pool);
  const prog = mk('progress', sc.progress.instances, sc.progress.pool);
  let redisUp = true; let progressUp = true;
  let rr = 0; const pick = <T>(xs: T[]) => xs[(rr++) % xs.length];

  // ---- fault injection (all centred on the deadline peak) ----
  if (sc.fault === 'progress-down') {
    sim.at(DEADLINE - 90_000, () => { progressUp = false; prog.forEach(p => { p.node.up = false; p.pool.up = false; }); });
    sim.at(DEADLINE + 210_000, () => { progressUp = true; prog.forEach(p => { p.node.up = true; p.pool.up = true; }); });
  }
  if (sc.fault === 'db-failover') { sim.at(DEADLINE - 30_000, () => { db.up = false; }); sim.at(DEADLINE, () => { db.up = true; }); }
  if (sc.fault === 'redis-down') { sim.at(DEADLINE - 300_000, () => { redisUp = false; }); }

  // ---- server state ----
  const graded = new Map<number, number>();      // userId -> commit count
  const outbox: { at: number }[] = [];             // B only: committed-but-unconsumed events
  let maxLag = 0; let lastConsumed = 0;

  function* tx(inst: { pool: Pool }, queries: number[]): Generator<any, boolean, any> {
    const got = yield { t: 'acquire', pool: inst.pool, timeoutMs: ACQUIRE_TIMEOUT };
    if (!got) return false;
    for (const q of queries) { const ok = yield { t: 'query', db, ms: q }; if (!ok) { yield { t: 'release', pool: inst.pool }; return false; } }
    yield { t: 'release', pool: inst.pool }; return true;
  }

  // progress work for one graded attempt: streak, xp ledger + stats, mastery upserts, vault, inbox
  const progressQueries = () => [r.lognormal(1.5), r.lognormal(2), r.lognormal(2), r.lognormal(6), r.lognormal(3), r.lognormal(1.5), r.lognormal(1.5)];

  // A: synchronous HTTP call from assessment to progress (called while assessment still holds its tx).
  function* progressHttp(): Generator<any, boolean, any> {
    if (!progressUp) { yield { t: 'delay', ms: HTTP_TIMEOUT }; return false; }
    const p = pick(prog); yield { t: 'cpu', node: p.node, ms: r.lognormal(1.5) };
    return yield* tx(p, progressQueries());
  }

  // Server-side submit handler. Returns 'ok' | 'fail'. Commit may happen even when client already timed out.
  function* submitHandler(uid: number): Generator<any, string, any> {
    const a = pick(asmt);
    yield { t: 'cpu', node: a.node, ms: r.lognormal(1) };                     // auth + parse
    if (sc.arch === 'C-v2.1' && redisUp) {
      // accept-then-grade: SET attempt:<id>:final NX + XADD grade queue (AOF always, ack after WAITAOF), ack 202
      yield { t: 'delay', ms: r.lognormal(0.8) };
      if (!queued.has(uid)) { queued.add(uid); gradeQueue.push({ uid, at: sim.now }); }
      return 'ok';
    }
    if (sc.arch === 'C-v2.1') return (yield* gradeTx(a, uid)) ? 'ok' : 'fail';  // Redis down: synchronous compact path
    const got = yield { t: 'acquire', pool: a.pool, timeoutMs: ACQUIRE_TIMEOUT };
    if (!got) return 'fail';
    const release = { t: 'release', pool: a.pool } as const;
    // idempotency / FOR UPDATE: already graded → return stored result
    if (!(yield { t: 'query', db, ms: r.lognormal(1.5) })) { yield release; return 'fail'; }
    if (graded.has(uid)) { yield release; return 'ok'; }
    yield { t: 'cpu', node: a.node, ms: r.lognormal(2.5) };                   // grade 100 answers in memory
    const body = [r.lognormal(8, 0.6), r.lognormal(2)];                        // multi-row answers insert, attempt update
    for (const q of body) if (!(yield { t: 'query', db, ms: q })) { yield release; return 'fail'; }
    if (sc.arch === 'A-sync') {
      const ok = yield* progressHttp();                                        // connection held during the call
      if (!ok) { yield release; return 'fail'; }                               // rollback
    } else {
      if (!(yield { t: 'query', db, ms: r.lognormal(1) })) { yield release; return 'fail'; } // outbox insert
    }
    if (!(yield { t: 'query', db, ms: r.lognormal(2) })) { yield release; return 'fail'; } // COMMIT
    graded.set(uid, (graded.get(uid) ?? 0) + 1);
    if (sc.arch !== 'A-sync') outbox.push({ at: sim.now });
    yield release;
    if (redisUp) yield { t: 'delay', ms: 0.6 };                                 // ZADD NX leaderboard
    return 'ok';
  }

  // ---- C: compact grading transaction (one attempts row holds answers as smallint[] + timings) ----
  const queued = new Set<number>(); const gradeQueue: { uid: number; at: number }[] = [];
  const gradedAt = new Map<number, number>(); const submittedAt = new Map<number, number>();
  function* gradeTx(a: (typeof asmt)[number], uid: number): Generator<any, boolean, any> {
    if (!(yield { t: 'acquire', pool: a.pool, timeoutMs: ACQUIRE_TIMEOUT })) return false;
    const rel = { t: 'release', pool: a.pool } as const;
    if (!(yield { t: 'query', db, ms: r.lognormal(1.5) })) { yield rel; return false; }   // SELECT ... FOR UPDATE
    if (!graded.has(uid)) {
      yield { t: 'cpu', node: a.node, ms: r.lognormal(2.5) };
      for (const q of [r.lognormal(2.5), r.lognormal(1), r.lognormal(1.5)])               // UPDATE attempt, outbox, COMMIT
        if (!(yield { t: 'query', db, ms: q })) { yield rel; return false; }
      graded.set(uid, (graded.get(uid) ?? 0) + 1); gradedAt.set(uid, sim.now); outbox.push({ at: sim.now });
    }
    yield rel; return true;
  }
  if (sc.arch === 'C-v2.1') asmt.forEach(a => { for (let w = 0; w < a.pool.size; w++) {
    const loop = (): void => {
      const job = gradeQueue.shift(); if (!job) { sim.after(20, loop); return; }
      sim.spawn(gradeTx(a, job.uid), (ok: boolean) => { if (!ok) { gradeQueue.push(job); sim.after(500, loop); } else sim.after(0, loop); });
    }; sim.after(20, loop);
  } });

  // ---- clients ----
  const lat: number[] = []; const autosaveLat: number[] = [];
  let lost = 0, firstTryOk = 0;
  for (let uid = 0; uid < sc.users; uid++) {
    // submit time: 60% in final 60 s, 40% spread over the previous 10 min
    // spread: 60% in final 60 s. autosubmit: 50% are auto-submitted by the client timer within ±1.5 s of the deadline.
    const x = r.next();
    const submitAt = sc.arrival === 'autosubmit'
      ? (x < 0.5 ? DEADLINE + r.uniform(-1500, 1500) : x < 0.8 ? DEADLINE - r.uniform(1500, 60_000) : DEADLINE - r.uniform(60_000, 660_000))
      : (x < 0.6 ? DEADLINE - r.uniform(0, 60_000) : DEADLINE - r.uniform(60_000, 660_000));
    // autosave every ~20 s until submission
    for (let t = r.uniform(0, 20_000); t < submitAt; t += r.uniform(15_000, 25_000)) {
      sim.at(t, () => sim.spawn((function* (): Proc {
        const s = sim.now; const a = pick(asmt);
        yield { t: 'cpu', node: a.node, ms: r.lognormal(0.4) };
        if (sc.arch !== 'A-sync' && redisUp) yield { t: 'delay', ms: r.lognormal(0.5) };  // HSET attempt:<id>:answers
        else yield* tx(a, [r.lognormal(2)]);                                              // UPDATE ... answers jsonb
        autosaveLat.push(sim.now - s);
      })()));
    }
    sim.at(submitAt, () => {
      const start = sim.now; let attempt = 0; submittedAt.set(uid, start);
      const tryOnce = () => {
        let settled = false; const mine = attempt;
        sim.after(CLIENT_TIMEOUT, () => { if (!settled) { settled = true; retry(); } });
        sim.spawn(submitHandler(uid), (res: string) => {
          if (settled) return; settled = true;
          if (res === 'ok') { lat.push(sim.now - start); if (mine === 0) firstTryOk++; } else retry();
        });
      };
      const retry = () => { if (attempt >= BACKOFF.length) { lost++; return; }
        sim.after(BACKOFF[attempt++] * r.uniform(0.8, 1.2), tryOnce); };
      tryOnce();
    });
  }

  // ---- B: outbox relay + progress consumers ----
  let drainedAt = 0;
  if (sc.arch !== 'A-sync') {
    const consume = (p: (typeof prog)[number]) => {
      const loop = (): void => {
        if (!progressUp || !outbox.length) { sim.after(100, loop); return; }
        const batch = outbox.splice(0, 50);
        sim.spawn((function* (): Proc {
          for (const e of batch) {
            const ok = yield* tx(p, progressQueries());
            if (!ok) { outbox.unshift(e); continue; }                            // redelivered later
            maxLag = Math.max(maxLag, sim.now - e.at); lastConsumed = sim.now;
          }
        })(), () => sim.after(0, loop));
      };
      sim.after(100, loop);
    };
    prog.forEach(p => { for (let w = 0; w < p.pool.size; w++) consume(p); });
  }

  sim.run(DEADLINE + 30 * 60_000);
  drainedAt = sc.arch !== 'A-sync' ? (outbox.length ? Infinity : lastConsumed) : 0;

  const committed = graded.size;
  if (sc.arch === 'C-v2.1') lost = sc.users - committed;   // acked but never graded counts as lost
  const resultLat = [...submittedAt].map(([u, s]) => (gradedAt.get(u) ?? s) - s);
  const duplicates = [...graded.values()].filter(c => c > 1).length;
  const conns = sc.assessment.instances * sc.assessment.pool + sc.progress.instances * sc.progress.pool + sc.otherConns;
  return {
    scenario: `${sc.arch} / ${sc.fault}${sc.arrival === 'autosubmit' ? ' / autosubmit' : ''} / ${sc.users / 1000}k`, arch: sc.arch, fault: sc.fault, users: sc.users,
    committed, lost, duplicates, firstTryOk,
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: pct(lat, 100),
    autosaveP99: pct(autosaveLat, 99), peakDbActive: db.peakActive, connBudget: conns,
    maxPoolWaitMs: Math.max(...asmt.map(a => a.pool.maxWaitMs)),
    resultP99: sc.arch === 'C-v2.1' ? pct(resultLat, 99) : pct(lat, 99), maxEventLagS: maxLag / 1000, drainedAtS: drainedAt ? (drainedAt - DEADLINE) / 1000 : 0, dbQueries: db.queries,
  };
}

// ---- Battle model: 2,000 concurrent duels, 10 rounds, both players answer each 15 s round ----
export function runBattle(mode: 'per-answer-db' | 'redis-then-once', duels: number, seed: number) {
  const sim = new Sim(); const r = rng(seed); const db = new Database(8, 120);
  const nodes = Array.from({ length: 2 }, (_, i) => ({ node: new Node(`battle-${i}`), pool: new Pool(`battle-${i}`, 4) }));
  const ack: number[] = []; let failed = 0;
  function* write(p: { pool: Pool }, qs: number[]): Generator<any, boolean, any> {
    if (!(yield { t: 'acquire', pool: p.pool, timeoutMs: 2000 })) return false;
    for (const q of qs) yield { t: 'query', db, ms: q };
    yield { t: 'release', pool: p.pool }; return true;
  }
  for (let d = 0; d < duels; d++) {
    const n = nodes[d % nodes.length]; const start = r.uniform(0, 15_000);
    for (let round = 0; round < 10; round++) for (let pl = 0; pl < 2; pl++) {
      sim.at(start + round * 15_000 + r.uniform(1500, 14_000), () => sim.spawn((function* (): Proc {
        const s = sim.now; yield { t: 'cpu', node: n.node, ms: r.lognormal(0.3) };
        if (mode === 'per-answer-db') { if (!(yield* write(n, [r.lognormal(2), r.lognormal(1.5)]))) failed++; }
        else yield { t: 'delay', ms: r.lognormal(0.5) };                           // HSET round state
        ack.push(sim.now - s);
      })()));
    }
    if (mode === 'redis-then-once') sim.at(start + 150_000 + 500, () => sim.spawn((function* (): Proc {
      if (!(yield* write(n, [r.lognormal(2), r.lognormal(2), r.lognormal(1), r.lognormal(2)]))) failed++;
    })()));
  }
  sim.run();
  return { mode, duels, ackP50: pct(ack, 50), ackP99: pct(ack, 99), failed, dbQueries: db.queries, peakDbActive: db.peakActive };
}
