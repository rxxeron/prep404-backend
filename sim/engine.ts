// Minimal deterministic discrete-event simulation engine with generator processes.
// A process yields commands; the engine resumes it when the command completes.

export type Cmd =
  | { t: 'delay'; ms: number }
  | { t: 'acquire'; pool: Pool; timeoutMs: number }   // resumes with true (got it) | false (timed out)
  | { t: 'release'; pool: Pool }
  | { t: 'query'; db: Database; ms: number }          // runs on the DB server (processor sharing approximation)
  | { t: 'cpu'; node: Node; ms: number };             // single-threaded event loop of a service instance

export type Proc = Generator<Cmd, any, any>;

class Heap<T> {
  private a: { k: number; s: number; v: T }[] = [];
  private seq = 0;
  get size() { return this.a.length; }
  push(k: number, v: T) {
    const a = this.a; a.push({ k, s: this.seq++, v });
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (this.lt(a[i], a[p])) { [a[i], a[p]] = [a[p], a[i]]; i = p; } else break; }
  }
  pop(): { k: number; v: T } {
    const a = this.a; const top = a[0]; const last = a.pop()!;
    if (a.length) { a[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && this.lt(a[l], a[m])) m = l;
        if (r < a.length && this.lt(a[r], a[m])) m = r;
        if (m === i) break; [a[i], a[m]] = [a[m], a[i]]; i = m; } }
    return top;
  }
  private lt(x: { k: number; s: number }, y: { k: number; s: number }) { return x.k < y.k || (x.k === y.k && x.s < y.s); }
}

export class Sim {
  now = 0;
  private q = new Heap<() => void>();
  at(ms: number, fn: () => void) { this.q.push(Math.max(ms, this.now), fn); }
  after(ms: number, fn: () => void) { this.at(this.now + ms, fn); }
  run(until = Infinity) { while (this.q.size) { const e = this.q.pop(); if (e.k > until) break; this.now = e.k; e.v(); } }

  spawn(p: Proc, onDone?: (v: any) => void) { this.step(p, undefined, onDone); }

  private step(p: Proc, input: any, onDone?: (v: any) => void) {
    const r = p.next(input);
    if (r.done) { onDone?.(r.value); return; }
    const c = r.value; const resume = (v?: any) => this.step(p, v, onDone);
    switch (c.t) {
      case 'delay': this.after(c.ms, resume); break;
      case 'acquire': c.pool.acquire(this, c.timeoutMs, resume); break;
      case 'release': c.pool.release(this); this.after(0, resume); break;
      case 'query': c.db.exec(this, c.ms, resume); break;
      case 'cpu': c.node.exec(this, c.ms, resume); break;
    }
  }
}

export class Pool {
  inUse = 0; maxWaitMs = 0; timeouts = 0; up = true;
  private waiters: { since: number; cb: (ok: boolean) => void; done: boolean }[] = [];
  constructor(public name: string, public size: number) {}
  acquire(sim: Sim, timeoutMs: number, cb: (ok: boolean) => void) {
    if (!this.up) { sim.after(timeoutMs, () => { this.timeouts++; cb(false); }); return; }
    if (this.inUse < this.size) { this.inUse++; sim.after(0, () => cb(true)); return; }
    const w = { since: sim.now, cb, done: false }; this.waiters.push(w);
    sim.after(timeoutMs, () => { if (!w.done) { w.done = true; this.timeouts++; cb(false); } });
  }
  release(sim: Sim) {
    while (this.waiters.length) {
      const w = this.waiters.shift()!; if (w.done) continue;
      w.done = true; this.maxWaitMs = Math.max(this.maxWaitMs, sim.now - w.since);
      sim.after(0, () => w.cb(true)); return;
    }
    this.inUse--;
  }
}

export class Database {
  active = 0; peakActive = 0; up = true; queries = 0;
  constructor(public cores: number, public maxConnections: number, public rttMs = 1) {}
  exec(sim: Sim, ms: number, cb: (ok: boolean) => void) {
    if (!this.up) { sim.after(5, () => cb(false)); return; }
    this.active++; this.queries++; this.peakActive = Math.max(this.peakActive, this.active);
    const slow = Math.max(1, this.active / this.cores);          // processor-sharing approximation
    sim.after(this.rttMs + ms * slow, () => { this.active--; cb(this.up); });
  }
}

export class Node {
  private busyUntil = 0; up = true;
  constructor(public name: string) {}
  exec(sim: Sim, ms: number, cb: (ok: boolean) => void) {
    const start = Math.max(sim.now, this.busyUntil); this.busyUntil = start + ms;
    sim.at(this.busyUntil, () => cb(this.up));
  }
}

// Deterministic RNG (mulberry32) and helpers
export function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    next,
    uniform: (a: number, b: number) => a + (b - a) * next(),
    lognormal: (median: number, sigma = 0.5) => {
      const u = Math.max(next(), 1e-12), v = next();
      return median * Math.exp(sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
    },
  };
}

export function pct(xs: number[], p: number) {
  if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}
