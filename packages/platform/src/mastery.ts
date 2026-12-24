// How well somebody knows something, worked out from answers. No I/O: the starting test (assessment) and the plan (progress) use the
// same rule, so a level on the result page never disagrees with the plan.
import type { SettingValue } from './settings.ts';

export type PlanSettings = SettingValue<'learning.plan'>;
export type Difficulty = 'easy' | 'medium' | 'hard';
export interface Answer { right: boolean; difficulty: Difficulty; at: Date }
export type Level = 'far' | 'building' | 'close' | 'ready';

/** What the answers weigh. A right answer to a hard question says more than one to an easy question, and a wrong answer to an easy
 *  question says more than one to a hard question. With one weight for both, somebody who got the medium ones right and then failed
 *  the hard ones would come out like somebody who failed the medium ones and only managed the easy ones. Old answers fade. */
export function weigh(answers: Answer[], now: Date, s: PlanSettings) {
  const wrongWeight = { easy: s.weights.hard, medium: s.weights.medium, hard: s.weights.easy };
  let right = 0, wrong = 0;
  for (const a of answers) {
    const fade = 0.5 ** (Math.max(0, now.getTime() - a.at.getTime()) / 86_400_000 / s.halfLifeDays);
    if (a.right) right += s.weights[a.difficulty] * fade; else wrong += wrongWeight[a.difficulty] * fade;
  }
  return { right, wrong };
}
/** The share of new questions this person would get right. `start` is what we would think without any answer, and `strength` how many
 *  answers it takes to move away from that. */
export function estimate(w: { right: number; wrong: number }, start: number, strength: number): number {
  return (start * strength + w.right) / (strength + w.right + w.wrong);
}
export const subjectEstimate = (answers: Answer[], now: Date, s: PlanSettings) => estimate(weigh(answers, now, s), 0.5, s.startStrength);
export const targetOf = (blueprintCode: string, s: PlanSettings) => s.targetPerBlueprint[blueprintCode] ?? s.target;
export const levelOf = (share: number, target: number, s: PlanSettings): Level =>
  share >= target ? 'ready' : share >= Math.min(s.close, target) ? 'close' : share >= s.building ? 'building' : 'far';
/** An answer given faster than anybody can read the question is a guess, and "I don't know" is not knowing. */
export const isRight = (a: { chosen: number; correctOption: number; ms: number }, s: PlanSettings) => a.chosen === a.correctOption && a.ms >= s.tooFastMs;

// ---------- proof ----------
const lnGamma = (z: number): number => { const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  const t = z + 5.5; let sum = 1.000000000190015; g.forEach((c, i) => { sum += c / (z + 1 + i); }); return (z + 0.5) * Math.log(t) - t + Math.log((2.5066282746310005 * sum) / z); };
/** The chance that a share drawn from Beta(a, b) is below x (regularised incomplete beta, by continued fraction). */
function betaBelow(x: number, a: number, b: number): number {
  if (x <= 0) return 0; if (x >= 1) return 1; if (x > (a + 1) / (a + b + 2)) return 1 - betaBelow(1 - x, b, a);
  const tiny = 1e-30; const safe = (v: number) => (Math.abs(v) < tiny ? tiny : v); let c = 1, d = 1 / safe(1 - ((a + b) * x) / (a + 1)), h = d;
  for (let m = 1; m <= 300; m++) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m)); d = 1 / safe(1 + even * d); c = safe(1 + even / c); h *= d * c;
    const odd = (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1)); d = 1 / safe(1 + odd * d); c = safe(1 + odd / c); const step = d * c; h *= step; if (Math.abs(step - 1) < 1e-10) break;
  }
  return (Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x)) * h) / a;
}
/** "We are `confidence` sure that this person gets at least this share of new questions right." One lucky test cannot raise it much. */
export function provenShare(w: { right: number; wrong: number }, confidence: number): number {
  let low = 0, high = 1; for (let i = 0; i < 50; i++) { const mid = (low + high) / 2; if (betaBelow(mid, 1 + w.right, 1 + w.wrong) < 1 - confidence) low = mid; else high = mid; }
  return (low + high) / 2;
}
const DAY = 86_400_000; const DHAKA = 6 * 3_600_000;
/** Everything known about one topic, and what is still missing before it can be called proven. */
export function evidence(answers: Answer[], now: Date, target: number, s: PlanSettings) {
  const share = provenShare(weigh(answers, now, s), s.confidence); const days = new Set(answers.map((a) => Math.floor((a.at.getTime() + DHAKA) / DAY))).size;
  const harder = answers.filter((a) => a.difficulty !== 'easy').length; const recent = answers.filter((a) => now.getTime() - a.at.getTime() <= s.recentDays * DAY).length;
  const missing = [...(answers.length < s.provenAnswers ? ['answers' as const] : []), ...(days < s.provenDays ? ['days' as const] : []), ...(harder < s.provenHarder ? ['harder' as const] : []),
    ...(recent < s.provenRecent ? ['recent' as const] : []), ...(share < target ? ['share' as const] : [])];
  return { asked: answers.length, right: answers.filter((a) => a.right).length, days, harder, recent, share, proven: missing.length === 0, missing };
}
