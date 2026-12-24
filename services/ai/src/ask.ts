// Asking the model a question: the waiting line, waking a sleeping server, the time limit, one more try, the spare servers. It talks to
// the outside only through ports.ts, so it runs in a test without a network or a database.
import { Line, ModelError, canRetry, reasonOf } from './harness.ts';
import type { ChatTurn, Completion, Journal, LlmContext, ModelServer, SpareServers } from './ports.ts';

const WAKE_EVERY_MS = 60_000;
const AWAKE_FOR_MS = 110_000;                               // the model server sleeps after 120 idle seconds
/** What the learner sees while they wait. `ahead`: people before them in the line. */
export type Progress = { state: 'waiting'; ahead: number } | { state: 'waking' } | { state: 'thinking' };
/** Who asks and what for (staff see it in the log), and how long they are willing to wait. */
export interface Asked { kind: string; userId?: string; conversationId?: string; limitMs?: number; onState?: (p: Progress) => void }
export type Answer = Completion & { provider: 'modal' | 'fleet'; nodeId: string; latencyMs: number };

export function asking(deps: { main?: ModelServer; spare: SpareServers; journal: Journal; now: () => Date; limitMs?: number; retryAfterMs?: number; places?: number }) {
  const { main, spare, journal, now } = deps;
  const line = new Line(deps.places ?? 2);
  let wokenAt = 0; let awakeAt = 0;                         // last asked to wake; last known to have answered
  const asleep = () => !!main?.wake && now().getTime() - awakeAt >= AWAKE_FOR_MS;

  /** Opening a chat wakes the model while the learner types: it takes about a minute. */
  function wake() {
    if (!main?.wake || now().getTime() - wokenAt < WAKE_EVERY_MS) return;
    wokenAt = now().getTime();
    main.wake().then(() => { awakeAt = now().getTime(); }).catch((err) => journal.warn({ event: 'ai.warm_failed', err: err?.message ?? String(err) }, 'model warm-up failed'));
  }

  /** The main server first (twice, if the first try fails quickly), then the spare ones, best first. Every question leaves one
   *  `ai.request` line in the journal with the time it took and, if nobody answered, why. Throws ModelError with that reason. */
  async function ask(turns: ChatTurn[], ctx: LlmContext | undefined, asked: Asked): Promise<Answer> {
    const began = Date.now(); const persona = ctx?.persona ?? 'tutor';
    const failed: { provider: string; nodeId: string; reason: string; ms: number }[] = [];
    const leave = await line.enter((ahead) => asked.onState?.({ state: 'waiting', ahead }));
    const queueMs = Date.now() - began; const woke = asleep();
    asked.onState?.({ state: woke ? 'waking' : 'thinking' });
    const attempt = async (server: ModelServer, limitMs: number): Promise<Answer | null> => {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), limitMs); const at = Date.now();
      try {
        const out = await server.ask(turns, ctl.signal, ctx);
        if (!out.text.trim()) throw new ModelError('empty', 'empty completion');
        return { ...out, provider: server.provider, nodeId: server.id, latencyMs: Date.now() - at };
      } catch (err: any) {
        const reason = reasonOf(err, ctl.signal.aborted); failed.push({ provider: server.provider, nodeId: server.id, reason, ms: Date.now() - at });
        journal.warn({ event: 'ai.provider_error', provider: server.provider, nodeId: server.id, persona, latencyMs: Date.now() - at, reason, err: err?.message ?? String(err) }, 'the model did not answer');
        return null;
      } finally { clearTimeout(t); }
    };
    const write = (out: Answer | null) => journal.info({ event: 'ai.request', kind: asked.kind, persona, userId: asked.userId, conversationId: asked.conversationId,
      outcome: out ? 'ok' : 'error', reason: out ? null : failed.at(-1)?.reason ?? 'no_server', tries: failed.length + (out ? 1 : 0), failedTries: failed,
      provider: out?.provider, nodeId: out?.nodeId, model: out?.model, adapter: out?.adapter, queueMs, woke, latencyMs: out?.latencyMs, totalMs: Date.now() - began,
      inputTokens: out?.inputTokens, outputTokens: out?.outputTokens }, out ? 'ai answered' : 'ai gave no answer');
    try {
      if (main) {
        const until = Date.now() + (asked.limitMs ?? deps.limitMs ?? 60_000);
        for (let i = 0; i < 2; i++) {
          const out = await attempt(main, until - Date.now());
          if (out) { awakeAt = now().getTime(); write(out); return out; }
          const pause = deps.retryAfterMs ?? 1_500;
          if (!canRetry(failed.at(-1)!.reason) || until - Date.now() < pause + 5_000) break;
          await new Promise((r) => setTimeout(r, pause));
        }
      }
      for (const server of await spare.list()) {
        const out = await attempt(server, deps.limitMs ?? 60_000);
        if (out) { await spare.answered(server.id); write(out); return out; }
      }
      write(null);
      throw new ModelError(failed.at(-1)?.reason ?? 'no_server', 'no model server answered');
    } finally { leave(); }
  }

  return { ask, wake, asleep };
}
