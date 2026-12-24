// An answer that is the same for everybody and slow to work out is worked out once, not once per visitor.
/** `freshMs`: how long an answer is given as it is. After that the old one is still given while a new one is made, so nobody waits;
 *  only one is made at a time. One that failed is not kept: the old answer stays until the next try. */
export function kept<T>(make: () => Promise<T>, freshMs: number, now: () => number = Date.now): () => Promise<T> {
  let have: { value: T; at: number } | null = null; let making: Promise<T> | null = null;
  const renew = () => making ??= make().then((value) => { have = { value, at: now() }; return value; }).finally(() => { making = null; });
  return async () => {
    if (!have) return renew();
    if (now() - have.at > freshMs) void renew().catch(() => {});
    return have.value;
  };
}
