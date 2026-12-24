// Every call our services make to somebody else (Supabase, the AI model, Firebase, each other) leaves a line: where to, how it ended,
// and how long the answer took to begin. Node announces these calls itself, so no caller has to remember to log.
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { LineLog } from './logs.ts';

/** Asked all the time, and somebody else already writes down the answer. */
const QUIET = /^\/(health|metrics|ready)$/;

export function logOutgoing(log: LineLog, now: () => number = () => performance.now()): () => void {
  const began = new WeakMap<object, number>();
  const created = (m: any) => { began.set(m.request, now()); };
  const ended = (m: any) => {
    const start = began.get(m.request); if (start === undefined) return; began.delete(m.request);       // one line per call
    const path = String(m.request.path ?? '').split('?')[0]!;                                          // what follows can be an email or a key
    if (QUIET.test(path)) return;
    let to = String(m.request.origin ?? ''); try { to = new URL(to).hostname; } catch { /* keep it as it is */ }
    const status: number | undefined = m.response?.statusCode; const method = String(m.request.method ?? 'GET');
    const line = { event: 'call', to, method, path, status, ms: Math.round(now() - start), ...(m.error ? { reason: m.error.code ?? m.error.name } : {}) };
    log[m.error || (status ?? 0) >= 500 ? 'error' : (status ?? 0) >= 400 ? 'warn' : 'info'](line, `${method} ${to}${path} ${status ?? 'no answer'}`);
  };
  const channels = [['undici:request:create', created], ['undici:request:headers', ended], ['undici:request:error', ended]] as const;
  for (const [name, fn] of channels) subscribe(name, fn);
  return () => { for (const [name, fn] of channels) unsubscribe(name, fn); };
}
