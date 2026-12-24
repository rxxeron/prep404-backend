// The rules of the starting test: how many questions each subject gets, and how hard the next one is. No I/O.
import type { SettingValue } from '../../../packages/platform/src/settings.ts';
import type { Difficulty } from '../../../packages/platform/src/mastery.ts';

export type StartSettings = SettingValue<'learning.start_test'>;
export const LEVELS: readonly Difficulty[] = ['easy', 'medium', 'hard'];
export interface Part { subjectCode: string; questions: number }

export const settingsFor = (code: string, s: StartSettings): StartSettings => ({ ...s, ...s.perBlueprint[code] });

/** As many questions as fit in the time, shared out like the marks of the exam. Every subject gets enough to be judged, so an exam
 *  with many subjects can take a little longer. */
export function shareOut(sections: { subjectCode: string; count: number }[], s: StartSettings): Part[] {
  const total = Math.floor((s.minutes * 60) / s.secondsPerQuestion); const marks = sections.reduce((n, x) => n + x.count, 0);
  const parts = sections.map((x) => ({ subjectCode: x.subjectCode, questions: s.minPerSubject, wanted: (total * x.count) / marks }));
  for (let left = total - s.minPerSubject * parts.length; left > 0; left--) {
    const next = parts.filter((p) => p.questions < s.maxPerSubject).sort((a, b) => (b.wanted - b.questions) - (a.wanted - a.questions))[0];
    if (!next) break; next.questions++;
  }
  return parts.map(({ subjectCode, questions }) => ({ subjectCode, questions }));
}

/** What to ask next: subjects in the exam's order, each one starting with medium questions. After every full step the level goes up,
 *  goes down or stays, by the share of right answers in that step. */
export function nextAsk(plan: Part[], given: { subjectCode: string; right: boolean }[], s: StartSettings): { subjectCode: string; level: Difficulty } | null {
  for (const p of plan) {
    const mine = given.filter((g) => g.subjectCode === p.subjectCode);
    if (mine.length >= p.questions) continue;
    let level = 1;
    for (let i = 0; i + s.stepSize <= mine.length; i += s.stepSize) {
      const share = mine.slice(i, i + s.stepSize).filter((g) => g.right).length / s.stepSize;
      if (share >= s.harderFrom) level = Math.min(2, level + 1); else if (share <= s.easierTo) level = Math.max(0, level - 1);
    }
    return { subjectCode: p.subjectCode, level: LEVELS[level]! };
  }
  return null;
}
