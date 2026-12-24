// What state a milestone is in. Building until every topic is proven, Ready for its check, Done when the check is passed, and Needs review
// when a recheck or later answers show a topic has slipped. Done is never taken back: the date stays. No I/O here.
import { evidence, type PlanSettings } from '../../../packages/platform/src/mastery.ts';
import type { SettingValue } from '../../../packages/platform/src/settings.ts';
import type { FirstAnswer, Milestone as TopicPlace } from './plan.ts';

export type State = 'building' | 'ready' | 'done' | 'needs_review';
export interface Group { id: string; title: { en: string; bn: string }; topicIds: number[] }
export interface Saved { state: State; weakTopics: number[]; doneAt: Date | null; rechecks: number; recheckAt: Date | null }
type Checks = SettingValue<'learning.checks'>; const DAY = 86_400_000;

/** After any graded test: may only move between building and ready, or from done to needs review. */
export function afterTest(was: Saved | null, group: Group, answers: FirstAnswer[], now: Date, target: number, s: PlanSettings, c: Checks): Saved {
  const base = was ?? { state: 'building', weakTopics: [], doneAt: null, rechecks: 0, recheckAt: null }; const per = group.topicIds.map((t) => ({ t, e: evidence(answers.filter((a) => a.topicId === t), now, target, s), mine: answers.filter((a) => a.topicId === t) }));
  if (base.state === 'needs_review') return base;                                                    // only a passed check brings it back
  if (base.state === 'done') {
    // the plain share of the newest answers since it was done: a proven topic is only doubted for a reason
    const slipped = per.filter(({ mine }) => { const since = mine.filter((a) => a.at > base.doneAt!).sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 10); return since.length >= 5 && since.filter((a) => a.right).length / since.length < c.slip; }).map((x) => x.t);
    return slipped.length ? { ...base, state: 'needs_review', weakTopics: slipped, recheckAt: null } : base;
  }
  const open = per.filter((x) => !x.e.proven).map((x) => x.t); return { ...base, state: open.length ? 'building' : 'ready', weakTopics: open };
}
export function afterCheck(was: Saved | null, r: { mode: 'check' | 'test_out' | 'recheck' | 'recovery'; passed: boolean; weakTopics: number[]; at: Date }, c: Checks): Saved {
  const base = was ?? { state: 'building' as State, weakTopics: [], doneAt: null, rechecks: 0, recheckAt: null }; const next = (n: number, from: Date) => (c.recheckDays[n] === undefined ? null : new Date(from.getTime() + c.recheckDays[n]! * DAY));
  if (r.passed) {
    if (r.mode === 'recheck') { const n = base.rechecks + 1; return { ...base, state: 'done', weakTopics: [], rechecks: n, recheckAt: next(n, base.doneAt ?? r.at) }; }
    return { state: 'done', weakTopics: [], doneAt: base.doneAt ?? r.at, rechecks: 0, recheckAt: next(0, r.at) };
  }
  if (r.mode === 'recheck' || r.mode === 'recovery') return { ...base, state: 'needs_review', weakTopics: r.weakTopics.length ? r.weakTopics : base.weakTopics, recheckAt: null };
  return { ...base, state: 'building', weakTopics: r.weakTopics };
}
/** Needs review and due rechecks first, then by what can be won, done ones last. */
export function inOrder(groups: (Group & { saved: Saved })[], places: TopicPlace[], target: number, now: Date) {
  const gap = (g: Group) => g.topicIds.reduce((n, t) => { const p = places.find((x) => x.topicId === t); return n + (p ? Math.max(0, target - p.share) * p.marks : 0); }, 0);
  const rank = (g: { saved: Saved }) => (g.saved.state === 'needs_review' ? 0 : g.saved.state === 'done' ? (g.saved.recheckAt && g.saved.recheckAt <= now ? 1 : 4) : g.saved.state === 'ready' ? 2 : 3);
  return groups.map((g, i) => ({ g, i, r: rank(g), gap: gap(g) })).sort((a, b) => a.r - b.r || b.gap - a.gap || a.i - b.i).map((x) => x.g);
}
