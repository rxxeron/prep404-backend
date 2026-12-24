// The plan: what to work on first for the exam a learner aims at. A milestone is a topic, and its place is how far the learner is
// below the target times how many marks the topic carries. It is worked out again after every graded test. No I/O.
import { estimate, levelOf, subjectEstimate, targetOf, weigh, type Difficulty, type Level, type PlanSettings } from '../../../packages/platform/src/mastery.ts';

export interface ExamMap { blueprintCode: string; name: string; institutionCode: string | null; sections: { subjectCode: string; count: number }[];
  topics: { topicId: number; subjectCode: string; marks: number; from: 'past_papers' | 'even' }[] }
export interface FirstAnswer { topicId: number; right: boolean; difficulty: Difficulty; at: Date }
export type State = 'to_do' | 'building' | 'to_prove' | 'on_target';
export interface Milestone { topicId: number; subjectCode: string; marks: number; marksShare: number; share: number; asked: number; right: number; state: State; subjectShare: number }
export interface Subject { subjectCode: string; marks: number; asked: number; right: number; share: number; level: Level }
const DAY = 86_400_000; const DHAKA = 6 * 3_600_000;
const two = (n: number) => Math.round(n * 100) / 100;

export function buildPlan(map: ExamMap, answers: FirstAnswer[], now: Date, s: PlanSettings): { target: number; subjects: Subject[]; milestones: Milestone[] } {
  const target = targetOf(map.blueprintCode, s); const total = map.sections.reduce((n, x) => n + x.count, 0);
  const subjectOf = new Map(map.topics.map((t) => [t.topicId, t.subjectCode])); const share = new Map<string, number>();
  const subjects = map.sections.map((x) => {
    const mine = answers.filter((a) => subjectOf.get(a.topicId) === x.subjectCode); const est = subjectEstimate(mine, now, s); share.set(x.subjectCode, est);
    return { subjectCode: x.subjectCode, marks: x.count, asked: mine.length, right: mine.filter((a) => a.right).length, share: two(est), level: levelOf(est, target, s) };
  });
  const order = map.topics.map((t) => {
    const mine = answers.filter((a) => a.topicId === t.topicId); const start = share.get(t.subjectCode) ?? 0.5;
    const est = estimate(weigh(mine, now, s), start, s.subjectStrength);
    // enough answers on enough days: one good evening does not prove a topic
    const days = new Set(mine.map((a) => Math.floor((a.at.getTime() + DHAKA) / DAY))).size; const proven = mine.length >= s.provenAnswers && days >= s.provenDays;
    const state: State = est >= target ? (proven ? 'on_target' : 'to_prove') : mine.length ? 'building' : 'to_do';
    return { gap: Math.max(0, target - est) * t.marks, m: { topicId: t.topicId, subjectCode: t.subjectCode, marks: t.marks, marksShare: t.marks / total, share: two(est), asked: mine.length,
      right: mine.filter((a) => a.right).length, state, subjectShare: two(start) } };
  });
  // most to win first; what is on target already comes last, by its marks
  order.sort((a, b) => b.gap - a.gap || Number(a.m.state === 'on_target') - Number(b.m.state === 'on_target') || b.m.marks - a.m.marks || a.m.topicId - b.m.topicId);
  return { target, subjects, milestones: order.map((o) => o.m) };
}

export interface Move { from: number; right: number; asked: number }
const pct = (n: number) => `${Math.round(n * 100)}%`;
/** One line that says why a milestone stands where it stands, in both languages. */
export function reasonFor(m: Milestone, place: number, target: number, s: PlanSettings, move?: Move): { en: string; bn: string } {
  const share = m.marksShare < 0.01 ? { en: 'under 1%', bn: '১%-এর কম' } : { en: `about ${pct(m.marksShare)}`, bn: `প্রায় ${pct(m.marksShare)}` };
  const marks = { en: `It carries ${share.en} of the marks`, bn: `পরীক্ষার ${share.bn} নম্বর এখান থেকে` };
  if (move && move.from !== place) return {
    en: `Moved ${place < move.from ? 'up' : 'down'} from ${move.from} to ${place}: ${move.right} of ${move.asked} right in your last test.`,
    bn: `${move.from} থেকে ${place} নম্বরে ${place < move.from ? 'উঠেছে' : 'নেমেছে'}: শেষ টেস্টে ${move.asked}টির মধ্যে ${move.right}টি ঠিক।` };
  switch (m.state) {
    case 'to_do': return { en: `${marks.en}. Not tested yet, and this subject is at ${pct(m.subjectShare)}.`, bn: `${marks.bn}। এখনো যাচাই হয়নি, আর এই বিষয়ে তুমি ${pct(m.subjectShare)}-এ আছ।` };
    case 'building': return { en: `${marks.en}, and you got ${m.right} of ${m.asked} right so far.`, bn: `${marks.bn}, আর এখন পর্যন্ত ${m.asked}টির মধ্যে ${m.right}টি ঠিক।` };
    case 'to_prove': { const left = Math.max(1, s.provenAnswers - m.asked);
      return { en: `You look ready here (${pct(m.share)}). ${left} more new ${left === 1 ? 'question' : 'questions'} will show it for sure.`, bn: `এখানে তুমি প্রায় তৈরি (${pct(m.share)})। আর ${left}টি নতুন প্রশ্নে নিশ্চিত হওয়া যাবে।` }; }
    case 'on_target': return { en: `On target: ${pct(m.share)}, and the goal is ${pct(target)}.`, bn: `লক্ষ্যে পৌঁছেছ: ${pct(m.share)}, লক্ষ্য ছিল ${pct(target)}।` };
  }
}
