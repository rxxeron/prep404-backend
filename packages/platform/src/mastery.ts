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
