// Work that takes longer than a request should wait. The first caller starts it; whoever wants the same thing joins it, and asks again
// until it is there. In this process on purpose: after a restart the next caller simply starts it once more.

export class Jobs<T> {
  private running = new Map<string, Promise<T>>();
  private failed = new Map<string, { until: number; error: unknown }>();
  /** `rememberMs`: for how long a failure is the answer, so that asking again doesn't start the same failing work at once. */
  constructor(private readonly now: () => number, private readonly rememberMs: (error: unknown) => number, private readonly max = 500) {}
  get size() { return this.running.size; }
  find(key: string): Promise<T> | undefined { return this.running.get(key); }
  failure(key: string): unknown {
    const f = this.failed.get(key);
    if (f && f.until <= this.now()) { this.failed.delete(key); return undefined; }
    return f?.error;
  }
  start(key: string, work: () => Promise<T>): Promise<T> {
    const job = work().catch((error) => {
      const ms = this.rememberMs(error);
      if (ms > 0) this.failed.set(key, { until: this.now() + ms, error });
      if (this.failed.size > this.max) this.failed.delete(this.failed.keys().next().value!);
      throw error;
    }).finally(() => this.running.delete(key));
    job.catch(() => {});                                     // nobody may be waiting any more
    this.running.set(key, job);
    return job;
  }
}

/** The result if it comes within `ms`, else undefined; the work goes on. */
export async function within<T>(job: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([job, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]); }
  finally { clearTimeout(timer); }
}
