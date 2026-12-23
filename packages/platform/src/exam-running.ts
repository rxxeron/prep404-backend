// A learner's ranked exams in progress, shared through Redis: the tutor rests until they are handed in.
import type { KV } from './kv.ts';

type Store = Pick<KV, 'hset' | 'hgetall'>;
const KEEP_SEC = 12 * 3600;                                 // longer than any exam
const key = (userId: string) => `exam:running:${userId}`;

export const examStarted = (kv: Store, userId: string, attemptId: string, deadline: Date) => kv.hset(key(userId), { [attemptId]: deadline.toISOString() }, KEEP_SEC);
export const examHandedIn = (kv: Store, userId: string, attemptId: string) => kv.hset(key(userId), { [attemptId]: '' }, KEEP_SEC);
export async function examRunning(kv: Store, userId: string, now: Date) {
  return Object.values(await kv.hgetall(key(userId))).some((until) => until !== '' && new Date(until) > now);
}
