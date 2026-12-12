// Server-authoritative battle engine. Live state is in memory on the node that owns the match
// (validated in sim: per-answer state off Postgres, one write per finished match).
import { randomInt, randomUUID } from 'node:crypto';

export interface Question { questionId: string; version: number; stem: string; options: { pos: number; body: string }[]; correctOption: number }
export type Send = (msg: Record<string, unknown>) => void;
export type Schedule = (ms: number, fn: () => void) => () => void;
export interface FinishedMatch {
  matchId: string; mode: 'queue' | 'room'; roomPin: string | null; formatCode: string | null; startedAt: Date; finishedAt: Date; questions: { questionId: string; version: number }[];
  players: { userId: string; score: number; correct: number; answers: number[]; answerMs: number[] }[];
}

export const ROUND_MS = 15_000, REVEAL_MS = 3_000, ROUNDS = 10;
export const roundPoints = (correct: boolean, ms: number) => (correct ? 100 + Math.floor((50 * Math.max(0, ROUND_MS - ms)) / ROUND_MS) : 0);

interface Player { userId: string; send: Send; score: number; correct: number; answers: number[]; answerMs: number[] }
interface Match {
  id: string; mode: 'queue' | 'room'; pin: string | null; hostId: string | null; capacity: number; format: string | null;
  players: Map<string, Player>; questions: Question[]; round: number; roundStartedAt: number;
  state: 'lobby' | 'starting' | 'round' | 'reveal' | 'done'; startedAt: Date; cancel?: () => void;
}

export class BattleEngine {
  private queues = new Map<string, { userId: string; send: Send }[]>();     // one queue per format ('' = general)
  private matches = new Map<string, Match>();
  private byUser = new Map<string, string>();
  private rooms = new Map<string, string>();

  constructor(private deps: {
    pickQuestions: (n: number, format: string | null) => Promise<Question[]>;
    onFinished: (m: FinishedMatch) => Promise<void>;
    schedule: Schedule; now: () => number;
    /** Questions that an exam has reserved since the match picked them: their key is not revealed. */
    reservedNow?: (questionIds: string[]) => Promise<Set<string>>;
  }) {}

  /** Set before a planned shutdown: running matches finish, new ones are refused. */
  draining = false;
  get activeMatches() { return this.matches.size; }
  private busy(userId: string) { return this.byUser.has(userId) || this.inAnyQueue(userId); }

  private inAnyQueue(userId: string) { for (const q of this.queues.values()) if (q.some((x) => x.userId === userId)) return true; return false; }

  /** Players are only matched with others who picked the same format (v1: same university and program). */
  async joinQueue(userId: string, send: Send, format: string | null = null) {
    if (this.draining) return send({ type: 'ERROR', code: 'shutting_down' });
    if (this.busy(userId)) return send({ type: 'ERROR', code: 'already_playing' });
    const key = format ?? ''; const queue = this.queues.get(key) ?? []; this.queues.set(key, queue);
    const other = queue.shift();
    if (!other) { queue.push({ userId, send }); return send({ type: 'QUEUED', format }); }
    const m = this.newMatch('queue', null, null, 2, format);
    for (const p of [other, { userId, send }]) this.addPlayer(m, p.userId, p.send);
    await this.start(m);
  }

  createRoom(userId: string, send: Send, capacity: number, format: string | null = null) {
    if (this.draining) return send({ type: 'ERROR', code: 'shutting_down' });
    if (this.busy(userId)) return send({ type: 'ERROR', code: 'already_playing' });     // a queued player can't also hold a room
    let pin: string; do { pin = String(randomInt(100000, 1000000)); } while (this.rooms.has(pin));
    const m = this.newMatch('room', pin, userId, Math.min(8, Math.max(2, capacity)), format);
    this.rooms.set(pin, m.id); this.addPlayer(m, userId, send);
    send({ type: 'ROOM_CREATED', pin, capacity: m.capacity, format });
  }

  joinRoom(userId: string, send: Send, pin: string) {
    const m = this.matches.get(this.rooms.get(pin) ?? '');
    if (!m || m.state !== 'lobby') return send({ type: 'ERROR', code: 'room_not_found' });
    if (m.players.size >= m.capacity) return send({ type: 'ERROR', code: 'room_full' });
    if (this.busy(userId)) return send({ type: 'ERROR', code: 'already_playing' });
    this.addPlayer(m, userId, send);
    this.broadcast(m, { type: 'ROOM_UPDATE', players: [...m.players.keys()], hostId: m.hostId });
  }

  async startRoom(userId: string) {
    const m = this.matches.get(this.byUser.get(userId) ?? '');
    if (!m || m.mode !== 'room' || m.hostId !== userId || m.state !== 'lobby') return;
    if (m.players.size < 2) return m.players.get(userId)?.send({ type: 'ERROR', code: 'need_two_players' });
    await this.start(m);
  }

  answer(userId: string, round: number, option: number) {
    const m = this.matches.get(this.byUser.get(userId) ?? ''); const p = m?.players.get(userId);
    if (!m || !p || m.state !== 'round' || round !== m.round || p.answers[round] !== 0) return;   // late, duplicate or wrong round
    const ms = this.deps.now() - m.roundStartedAt; if (ms > ROUND_MS) return;
    p.answers[round] = Math.max(1, Math.min(6, option | 0)); p.answerMs[round] = ms;
    p.send({ type: 'ANSWER_ACK', round });
    this.broadcast(m, { type: 'OPPONENT_ANSWERED', userId, round }, userId);
    if ([...m.players.values()].every((x) => x.answers[round] !== 0)) { m.cancel?.(); this.endRound(m); }
  }

  /** Socket closed. Only the socket that registered the player can remove it (`send` identifies it), so an old
   *  socket closing never removes the player's new one. In the lobby the player leaves (a leaving host hands the room
   *  to the next player); mid-match they stay and score 0 for the rest. */
  leave(userId: string, send?: Send) {
    for (const [k, q] of this.queues) this.queues.set(k, q.filter((x) => x.userId !== userId || (send && x.send !== send)));
    const m = this.matches.get(this.byUser.get(userId) ?? ''); if (!m) return;
    const p = m.players.get(userId); if (!p || (send && p.send !== send)) return;
    if (m.state === 'lobby') { m.players.delete(userId); this.byUser.delete(userId);
      if (!m.players.size) { this.matches.delete(m.id); if (m.pin) this.rooms.delete(m.pin); return; }
      if (m.hostId === userId) m.hostId = m.players.keys().next().value!;
      this.broadcast(m, { type: 'ROOM_UPDATE', players: [...m.players.keys()], hostId: m.hostId }); return; }
    p.send = () => {};
  }

  private newMatch(mode: 'queue' | 'room', pin: string | null, hostId: string | null, capacity: number, format: string | null): Match {
    const m: Match = { id: randomUUID(), mode, pin, hostId, capacity, format, players: new Map(), questions: [], round: -1, roundStartedAt: 0, state: 'lobby', startedAt: new Date(this.deps.now()) };
    this.matches.set(m.id, m); return m;
  }
  private addPlayer(m: Match, userId: string, send: Send) {
    m.players.set(userId, { userId, send, score: 0, correct: 0, answers: [], answerMs: [] }); this.byUser.set(userId, m.id);
  }
  private broadcast(m: Match, msg: Record<string, unknown>, except?: string) { for (const p of m.players.values()) if (p.userId !== except) p.send(msg); }

  private async start(m: Match) {
    m.state = 'starting';                         // claimed before the await: a second START or a late JOIN is refused
    try { m.questions = await this.deps.pickQuestions(ROUNDS, m.format); }
    catch { this.broadcast(m, { type: 'ERROR', code: 'match_not_started' }); return this.dispose(m); }   // frees every player
    if (m.questions.length < ROUNDS) { this.broadcast(m, { type: 'ERROR', code: 'not_enough_questions' }); return this.dispose(m); }
    for (const p of m.players.values()) { p.answers = Array(ROUNDS).fill(0); p.answerMs = Array(ROUNDS).fill(0); }
    m.startedAt = new Date(this.deps.now());
    this.broadcast(m, { type: 'MATCH_FOUND', matchId: m.id, players: [...m.players.keys()], rounds: ROUNDS, format: m.format });
    this.startRound(m, 0);
  }
  private startRound(m: Match, r: number) {
    m.round = r; m.state = 'round'; m.roundStartedAt = this.deps.now();
    const q = m.questions[r];
    // the key is never in ROUND_START; it is only revealed in ROUND_RESULT
    this.broadcast(m, { type: 'ROUND_START', round: r, durationMs: ROUND_MS, question: { stem: q.stem, options: q.options } });
    m.cancel = this.deps.schedule(ROUND_MS, () => this.endRound(m));
  }
  private endRound(m: Match) {
    if (m.state !== 'round') return;
    m.state = 'reveal'; const r = m.round; const q = m.questions[r];
    for (const p of m.players.values()) { const ok = p.answers[r] === q.correctOption; if (ok) p.correct++; p.score += roundPoints(ok, p.answerMs[r]); }
    const scores = Object.fromEntries([...m.players.values()].map((p) => [p.userId, p.score]));
    const reveal = (hide: boolean) => {
      if (m.state !== 'reveal' || m.round !== r) return;
      this.broadcast(m, { type: 'ROUND_RESULT', round: r, correctOption: hide ? null : q.correctOption, scores });
      m.cancel = this.deps.schedule(REVEAL_MS, () => (r + 1 < ROUNDS ? this.startRound(m, r + 1) : void this.finish(m)));
    };
    // an exam may have reserved the question since the match began: then the key stays hidden (fails closed)
    if (!this.deps.reservedNow) return reveal(false);
    this.deps.reservedNow([q.questionId]).then((s) => reveal(s.has(q.questionId)), () => reveal(true));
  }
  private async finish(m: Match) {
    m.state = 'done';
    const players = [...m.players.values()].map(({ userId, score, correct, answers, answerMs }) => ({ userId, score, correct, answers, answerMs }));
    try {
      await this.deps.onFinished({ matchId: m.id, mode: m.mode, roomPin: m.pin, formatCode: m.format, startedAt: m.startedAt, finishedAt: new Date(this.deps.now()),
        questions: m.questions.map((q) => ({ questionId: q.questionId, version: q.version })), players });
      this.broadcast(m, { type: 'MATCH_END', matchId: m.id, standings: players.sort((a, b) => b.score - a.score).map((p) => ({ userId: p.userId, score: p.score })) });
    } catch (e) { if (process.env.BATTLE_DEBUG) console.error(e); this.broadcast(m, { type: 'ERROR', code: 'match_not_saved' }); }
    this.dispose(m);
  }
  private dispose(m: Match) { for (const u of m.players.keys()) this.byUser.delete(u); this.matches.delete(m.id); if (m.pin) this.rooms.delete(m.pin); }
}

/** Pairwise Elo (K=32) — works for 1v1 and for 3–8 player rooms. Placement ties share the result. */
export function elo(players: { userId: string; score: number; rating: number }[]) {
  const K = 32 / Math.max(1, players.length - 1);
  return players.map((a) => {
    let delta = 0;
    for (const b of players) if (a !== b) {
      const expected = 1 / (1 + 10 ** ((b.rating - a.rating) / 400));
      const actual = a.score > b.score ? 1 : a.score === b.score ? 0.5 : 0;
      delta += K * (actual - expected);
    }
    return { userId: a.userId, ratingAfter: Math.round(a.rating + delta) };
  });
}
