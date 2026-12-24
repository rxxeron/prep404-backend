// The log of everything that happens, as the rest of the code sees it. Services write lines to their output; the collector carries them
// to the store. Reading goes through LogStore, so the store (Loki today) can be swapped without touching a page or a rule.
export const LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
/** Our services, what stands around them, and the apps people use. */
export const LOG_SOURCES = ['identity', 'content', 'assessment', 'battle', 'progress', 'ai', 'billing', 'community', 'gateway', 'caddy', 'postgres', 'redis', 'pgweb', 'migrate', 'grafana', 'prometheus',
  'app', 'admin', 'staff', 'mentor', 'landing', 'pay'] as const;
export type LogSource = (typeof LOG_SOURCES)[number];
export const CLIENT_APPS = ['app', 'admin', 'staff', 'mentor', 'landing', 'pay'] as const;

export interface LogEntry { at: string; source: string; level: LogLevel; event: string | null; message: string; data: Record<string, unknown> }
export interface LogSearch {
  sources: readonly LogSource[]; levels: readonly LogLevel[]; events: readonly string[];
  /** Anywhere in the line, upper or lower case. */
  text?: string; userId?: string; requestId?: string;
  from: Date; to: Date; limit: number;
}
/** Newest first. Throws when the store does not answer: "nothing found" and "could not look" are different things. */
export interface LogStore { search(q: LogSearch): Promise<LogEntry[]> }

/** Writes one line the way our services do, for code that has no request or app at hand. */
export const lineLog = (service: string, write: (line: string) => void = (l) => { process.stdout.write(`${l}\n`); }) => {
  const at = (level: number) => (data: object | string, msg?: string) => {
    const { err, ...rest } = typeof data === 'string' ? { err: undefined } : data as any;
    write(JSON.stringify({ level, time: Date.now(), service, ...rest, ...(err ? { err: { type: err?.name, message: err?.message ?? String(err), stack: err?.stack } } : {}), msg: typeof data === 'string' ? data : msg }));
  };
  return { info: at(30), warn: at(40), error: at(50) };
};
export type LineLog = ReturnType<typeof lineLog>;
