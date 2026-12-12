// FSRS (Free Spaced Repetition Scheduler, v4.5 default parameters): when to show a review card again.
// A card has stability S (days until recall falls to 90%) and difficulty D (1..10). Each review with a rating moves
// both, and the next review is due when predicted recall reaches the target retention (90%, so interval = S days).
// Reference: https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm

const W = [0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234, 1.616, 0.1544, 1.0824, 1.9813, 0.0953, 0.2975, 2.2042, 0.2407, 2.9466];
const DECAY = -0.5, FACTOR = 19 / 81;
const DAY_MS = 86_400_000;
const MAX_INTERVAL_DAYS = 365;
/** A forgotten card comes back the same day, after this long. */
export const RELEARN_MS = 10 * 60_000;

export const Ratings = ['forgot', 'hard', 'good', 'easy'] as const;
export type Rating = (typeof Ratings)[number];
const grade = (r: Rating) => Ratings.indexOf(r) + 1;          // FSRS grades: 1 again, 2 hard, 3 good, 4 easy

export interface Card { stability: number; difficulty: number; reps: number; lapses: number; lastReview: Date; dueAt: Date }

const clampD = (d: number) => Math.min(10, Math.max(1, d));
const initD = (g: number) => clampD(W[4] - Math.exp(W[5] * (g - 1)) + 1);
const retrievability = (elapsedDays: number, s: number) => Math.pow(1 + (FACTOR * elapsedDays) / s, DECAY);
const intervalDays = (s: number) => Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.round(s)));   // 90% retention: interval = S

/** A new card, as if its first review had rating `r` at `at` (a mistake in an exam counts as 'forgot'). */
export function newCard(r: Rating, at: Date): Card {
  const g = grade(r); const s = W[g - 1];
  return { stability: s, difficulty: initD(g), reps: 1, lapses: g === 1 ? 1 : 0, lastReview: at,
    dueAt: new Date(at.getTime() + (g === 1 ? DAY_MS : intervalDays(s) * DAY_MS)) };   // a fresh mistake: back tomorrow
}

/** The card after a review with rating `r` at `at`. */
export function review(c: Card, r: Rating, at: Date): Card {
  const g = grade(r);
  const elapsed = Math.max(0, (at.getTime() - c.lastReview.getTime()) / DAY_MS);
  const R = retrievability(elapsed, c.stability);
  const d = clampD(W[7] * initD(4) + (1 - W[7]) * (c.difficulty - W[6] * (g - 3)));     // with mean reversion
  let s: number;
  if (g === 1) {
    s = Math.min(c.stability, W[11] * Math.pow(c.difficulty, -W[12]) * (Math.pow(c.stability + 1, W[13]) - 1) * Math.exp(W[14] * (1 - R)));
  } else {
    const bonus = g === 2 ? W[15] : g === 4 ? W[16] : 1;
    s = c.stability * (1 + Math.exp(W[8]) * (11 - c.difficulty) * Math.pow(c.stability, -W[9]) * (Math.exp(W[10] * (1 - R)) - 1) * bonus);
  }
  s = Math.max(0.1, s);
  const dueAt = new Date(at.getTime() + (g === 1 ? RELEARN_MS : intervalDays(s) * DAY_MS));
  return { stability: s, difficulty: d, reps: c.reps + 1, lapses: c.lapses + (g === 1 ? 1 : 0), lastReview: at, dueAt };
}

/** What each rating would schedule, for the buttons ("Again in 2 days"): whole days, 0 = later today. */
export function preview(c: Card, at: Date): Record<Rating, number> {
  return Object.fromEntries(Ratings.map((r) => {
    const n = review(c, r, at); return [r, Math.round((n.dueAt.getTime() - at.getTime()) / DAY_MS)];
  })) as Record<Rating, number>;
}
