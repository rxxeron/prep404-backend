// The switches in admin that turn a part of Prep404 off for learners. identity keeps the list of what is off in Redis
// (`features:off`), written with the change and again at its start; every service refuses here what that part would begin.
// What already runs is never cut: a learner in an exam can save and hand in, a payment on its way can be finished, and past
// results and conversations stay readable. Like the list of blocked accounts this fails open: without Redis nothing is off.
import { z } from 'zod';

export const FEATURES = ['exams', 'questionBank', 'aiBhaiya', 'battles', 'leaderboard', 'mistakeVault', 'studyPlan', 'mentorSupport', 'omrScanner', 'billingCheckout', 'registration', 'community'] as const;
export type Feature = (typeof FEATURES)[number];
/** The value of `features` in app_config: every part that is named, on or off. */
export const FeatureSwitches = z.object(Object.fromEntries(FEATURES.map((f) => [f, z.boolean().optional()])) as Record<Feature, z.ZodOptional<z.ZodBoolean>>).strict();
export const OFF_KEY = 'features:off';

const ID = '[^/]+';
/** `battles` and `registration` are not one address each: battle checks its messages, identity the first profile. */
const RULES: ReadonlyArray<[Feature, 'GET' | 'POST', string]> = [
  ['exams', 'POST', `exams/${ID}/attempts`], ['exams', 'POST', 'mocks'],
  ['questionBank', 'POST', 'practice/sessions'], ['questionBank', 'GET', 'questions'],
  ['aiBhaiya', 'POST', 'ai/conversations'], ['aiBhaiya', 'POST', `ai/conversations/${ID}/messages`], ['aiBhaiya', 'POST', 'ai/personalized-exam'], ['aiBhaiya', 'POST', 'ai/translations'],
  ['leaderboard', 'GET', 'leaderboard/overall'], ['leaderboard', 'GET', `exams/${ID}/leaderboard`], ['leaderboard', 'GET', 'me/league'],
  ['mistakeVault', 'GET', 'me/vault'], ['mistakeVault', 'GET', 'me/vault/summary'], ['mistakeVault', 'GET', 'me/review/due'],
  ['studyPlan', 'GET', 'me/plan'], ['studyPlan', 'POST', 'start-test'], ['studyPlan', 'POST', 'milestone-checks'],
  ['mentorSupport', 'POST', 'mentor/requests'], ['mentorSupport', 'POST', `mentor/requests/${ID}/reconnect`], ['mentorSupport', 'POST', `ai/conversations/${ID}/handover`],
  ['omrScanner', 'POST', 'omr-packs/generate'], ['omrScanner', 'GET', `omr-packs/(?!my-history)${ID}`],
  ['billingCheckout', 'POST', 'billing/checkout'], ['billingCheckout', 'POST', 'billing/coupons/check'], ['billingCheckout', 'POST', `billing/cohorts/${ID}/register`],
  ['community', 'GET', 'community/circles'], ['community', 'POST', `community/circles/${ID}/join`], ['community', 'POST', 'community/challenges'],
];
const COMPILED = RULES.map(([feature, method, path]) => ({ feature, method, path: new RegExp(`^/api/v2/${path}/?$`) }));
/** The part of Prep404 a request would begin, or null. */
export const featureOf = (method: string, url: string): Feature | null => {
  const path = url.split('?')[0]; return COMPILED.find((r) => r.method === method && r.path.test(path))?.feature ?? null;
};

const FRESH_MS = 5_000;
let read: (() => Promise<string | null>) | null = null; let off: ReadonlySet<string> = new Set(); let at = 0;
/** Where the list is read from: set once when a service starts. */
export function switchesFrom(source: typeof read) { read = source; off = new Set(); at = 0; }
export async function isOff(feature: Feature): Promise<boolean> {
  if (!read) return false;
  if (Date.now() - at > FRESH_MS) {
    at = Date.now();                                         // also after a failure: one try every few seconds, and the last answer until then
    try { const v = await read(); off = new Set(v ? (JSON.parse(v) as string[]) : []); } catch { /* what was known stays */ }
  }
  return off.has(feature);
}
export const offList = (value: unknown): Feature[] => { const v = (value ?? {}) as Record<string, unknown>; return FEATURES.filter((f) => v[f] === false); };
export const OFF_MESSAGE = 'this part of Prep404 is switched off for a short while; please try again later';
