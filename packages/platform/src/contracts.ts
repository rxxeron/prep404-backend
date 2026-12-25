// Event contracts between services. Producers validate before emit; consumers validate on receipt.
// Changing a field is a breaking change: add a new topic version (e.g. exam.published.v2) instead.
// Every question travels as an exact, immutable version (question_id + version): edits make a new version.
import { z } from 'zod';

const Option = z.object({ pos: z.number().int(), body: z.string() });
/** One approved question version, as content stores it. The same shape is embedded wherever a question travels. */
export const QuestionVersion = z.object({
  questionId: z.string().uuid(), version: z.number().int().min(1), topicId: z.number().int(), subjectCode: z.string(),
  difficulty: z.enum(['easy', 'medium', 'hard']), passageId: z.string().uuid().nullable(), stem: z.string(),
  options: z.array(Option).min(2).max(6), correctOption: z.number().int().min(1).max(6), explanation: z.string().nullable(),
  hints: z.array(z.string()).max(5),
  /** 2 = approved by someone else than its author, 1 = by its author alone. Left out for the import and for clean-ups. */
  trust: z.number().int().min(1).max(2).optional(),
});

export const ExamPublished = z.object({
  examId: z.string().uuid(), version: z.number().int(), slug: z.string(), title: z.string(),
  categorySlug: z.string(), institutionCode: z.string().nullable(), isRanked: z.boolean(), maxAttempts: z.number().int(),
  opensAt: z.string(), closesAt: z.string(), durationSec: z.number().int(),
  marksPerCorrect: z.number(), negativeMark: z.number(), shuffleOptions: z.boolean(),
  isPublic: z.boolean(),                                     // listed at /public/exams/:slug for share links
  /** the fixed paper: each item carries its full question version, so the paper never depends on event order */
  items: z.array(QuestionVersion.extend({ position: z.number().int().min(1) })).max(300),
  /** a dynamic exam has no fixed items; each learner gets a paper drawn from current versions by these sections */
  dynamic: z.object({ blueprintCode: z.string(), sections: z.array(z.object({ subjectCode: z.string(), count: z.number().int().min(1) })).min(1) }).nullable(),
}).refine((e) => (e.dynamic ? e.items.length === 0 : e.items.length >= 1), 'a fixed exam needs items; a dynamic one has none');
export const ExamCancelled = z.object({ examId: z.string().uuid(), reason: z.string(), version: z.number().int().default(0) });

export const AttemptGraded = z.object({
  attemptId: z.string().uuid(), examId: z.string().uuid(), userId: z.string().uuid(), isRanked: z.boolean(),
  score: z.number(), correct: z.number().int(), wrong: z.number().int(), skipped: z.number().int(),
  gradedAt: z.string(), durationMs: z.number().int(),
  items: z.array(z.object({ questionId: z.string().uuid(), version: z.number().int(), topicId: z.number().int(), chosen: z.number().int(), correctOption: z.number().int(), ms: z.number().int(),
    difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
    /** false: this learner had seen the question (or a copy of it) before, or had help with it */
    fresh: z.boolean().optional() })),
});

/** content → assessment, battle: a new approved version becomes the current one. */
export const QuestionApproved = QuestionVersion;
/** content → battle (formats) and assessment (dynamic papers): a named paper layout, e.g. DU KA unit. */
export const BlueprintPublished = z.object({
  code: z.string(), version: z.number().int(), name: z.string(), unitId: z.string().uuid().nullable(),
  institutionCode: z.string().nullable(), unitCode: z.string().nullable(),
  sections: z.array(z.object({ subjectCode: z.string(), count: z.number().int().min(1).max(100) })).min(1).max(12), isActive: z.boolean(),
});
/** content → assessment: how an admission test looks, for the "Real exam". `rule` null: staff removed it. */
export const ExamRuleSaved = z.object({
  code: z.string(), revision: z.number().int(),
  rule: z.object({ name: z.string(), institutionCode: z.string(), minutes: z.number().int().nullable(), negativeMark: z.number().nullable(), paperLanguage: z.enum(['en', 'any']),
    sections: z.array(z.object({ name: z.string(), kind: z.enum(['mcq', 'written', 'drawing', 'mixed']), subjects: z.array(z.string()), choose: z.number().int().optional(), questions: z.number().int().optional(),
      estimate: z.number().int().optional(), marks: z.number().optional(), minutes: z.number().int().optional(), words: z.number().int().optional(), reading: z.boolean().optional(), topicIds: z.array(z.number().int()).default([]) })).min(1) }).nullable(),
});
/** content → identity: the full unit list of one institution (sent on every catalog change), to check learner targets. */
export const CatalogChanged = z.object({
  institutionId: z.string().uuid(), institutionCode: z.string(), institutionKind: z.string(), isActive: z.boolean(),
  revision: z.number().int().default(0),
  units: z.array(z.object({ unitId: z.string().uuid(), unitCode: z.string(), isActive: z.boolean() })),
});
/** identity → progress (and anyone who cares): a new row in the consent ledger. Withdrawing analytics deletes stored events. */
export const ConsentChanged = z.object({ userId: z.string().uuid(), purpose: z.enum(['analytics', 'ai_training', 'marketing']),
  granted: z.boolean(), policyVersion: z.string(), at: z.string(),
  /** Ledger position (assigned in commit order): consumers keep the highest. `at` is for display and audit only. */
  revision: z.number().int().default(0) });
export const ProfileChanged = z.object({ userId: z.string().uuid(), displayName: z.string(), isGuest: z.boolean().default(false), locale: z.string().optional() });
/** identity → community: what may be shown about a person. `revision` grows with every change; an older one is ignored. */
export const CardChanged = z.object({ userId: z.string().uuid(), displayName: z.string(), avatarUrl: z.string().nullable(), university: z.string().nullable(), revision: z.number().int() });
export const QuestionWithdrawn = z.object({ questionId: z.string().uuid(), version: z.number().int() });
/** assessment → progress: an unranked practice session. Same item shape as attempt.graded. */
export const PracticeGraded = z.object({
  sessionId: z.string().uuid(), userId: z.string().uuid(), mode: z.enum(['topic', 'vault', 'mixed', 'paper', 'mock']),
  correct: z.number().int(), wrong: z.number().int(), skipped: z.number().int(), gradedAt: z.string(), durationMs: z.number().int(),
  /** `standsFor`: the missed question this new one was given for (practising mistakes) */
  items: z.array(AttemptGraded.shape.items.element.extend({ standsFor: z.string().uuid().optional() })),
});

/** assessment → progress: a finished starting test. It builds the learner's plan for this exam. */
export const StartTestGraded = z.object({
  testId: z.string().uuid(), userId: z.string().uuid(), blueprintCode: z.string(),
  correct: z.number().int(), wrong: z.number().int(), skipped: z.number().int(), gradedAt: z.string(), durationMs: z.number().int(),
  items: AttemptGraded.shape.items,
});
/** assessment → progress: how the marks of an exam are spread over its topics. Sent when that changes; the highest revision counts. */
export const ExamMapChanged = z.object({
  blueprintCode: z.string(), revision: z.number().int(), name: z.string(), institutionCode: z.string().nullable(), isActive: z.boolean(),
  sections: z.array(z.object({ subjectCode: z.string(), count: z.number().int() })),
  topics: z.array(z.object({ topicId: z.number().int(), subjectCode: z.string(), marks: z.number(), from: z.enum(['past_papers', 'even']) })),
});

/** content → assessment: a reading or cloze text. It is never changed. */
export const PassageSaved = z.object({ passageId: z.string().uuid(), title: z.string().nullable(), instructions: z.string().nullable(), body: z.string(), wordBox: z.array(z.string()) });
/** The milestones of an exam: groups of topics, no topic twice. */
export const Milestones = z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/i), title: z.object({ en: z.string().trim().min(2).max(120), bn: z.string().trim().min(2).max(120) }), topicIds: z.array(z.number().int().positive()).min(1).max(25) })).min(1).max(12)
  .refine((m) => new Set(m.map((x) => x.id)).size === m.length, 'two milestones have the same id').refine((m) => { const t = m.flatMap((x) => x.topicIds); return new Set(t).size === t.length; }, 'a topic stands in two milestones');
/** content → assessment, progress: staff approved this map for learners. */
export const MilestoneMapApproved = z.object({ blueprintCode: z.string(), version: z.number().int(), milestones: Milestones });
/** progress → assessment: where a learner stands with a milestone, so that the right check is made. */
export const MilestoneState = z.object({ userId: z.string().uuid(), blueprintCode: z.string(), milestoneId: z.string(), state: z.enum(['building', 'ready', 'done', 'needs_review']), weakTopics: z.array(z.number().int()), recheckAt: z.string().nullable(), at: z.string() });
/** assessment → progress: a finished check. */
export const MilestoneCheckGraded = z.object({ checkId: z.string().uuid(), userId: z.string().uuid(), blueprintCode: z.string(), milestoneId: z.string(), mode: z.enum(['check', 'test_out', 'recheck', 'recovery']), passed: z.boolean(), weakTopics: z.array(z.number().int()),
  correct: z.number().int(), wrong: z.number().int(), skipped: z.number().int(), gradedAt: z.string(), durationMs: z.number().int(), items: AttemptGraded.shape.items });
/** battle, ai → assessment: questions somebody was shown there. */
export const QuestionsShown = z.object({ userIds: z.array(z.string().uuid()).min(1), questionIds: z.array(z.string().uuid()).min(1), place: z.enum(['battle', 'chat']), at: z.string() });
/** assessment → battle: questions that only milestone checks may show, and ones that are free again. */
export const QuestionsHeld = z.object({ hold: z.array(z.string().uuid()), free: z.array(z.string().uuid()) });

export const UserRegistered = z.object({ userId: z.string().uuid(), displayName: z.string(), isGuest: z.boolean().default(false) });
export const UserDeleted = z.object({ userId: z.string().uuid() });
/** progress → assessment: the open wrong answers of one topic, once there are enough to look for a cause. */
export const MistakesGrouped = z.object({ userId: z.string().uuid(), topicId: z.number().int(), at: z.string(),
  items: z.array(z.object({ questionId: z.string().uuid(), version: z.number().int(), chosen: z.number().int().min(1).max(6) })).min(1).max(5) });
/** assessment → ai: the same with the questions written out. */
export const MistakesWritten = z.object({ userId: z.string().uuid(), topicId: z.number().int(), subjectCode: z.string(), at: z.string(),
  items: z.array(z.object({ questionId: z.string().uuid(), version: z.number().int(), stem: z.string(), options: z.array(z.string()), correct: z.number().int(), chosen: z.number().int() })).min(1).max(5) });
/** progress → ai: mistakes the learner has put right. */
export const MistakesClosed = z.object({ userId: z.string().uuid(), questionIds: z.array(z.string().uuid()), at: z.string() });

export const Topics = {
  examPublished: 'exam.published', examCancelled: 'exam.cancelled', attemptGraded: 'attempt.graded',
  userRegistered: 'user.registered', userDeleted: 'user.deleted',
  questionApproved: 'question.approved', questionWithdrawn: 'question.withdrawn', practiceGraded: 'practice.graded',
  blueprintPublished: 'blueprint.published', examRuleSaved: 'exam_rule.saved', profileChanged: 'user.profile_changed', cardChanged: 'user.card_changed', staffAudited: 'staff.audited',
  consentChanged: 'user.consent_changed', catalogChanged: 'catalog.changed',
  startTestGraded: 'start_test.graded', examMapChanged: 'exam_map.changed', questionsHeld: 'questions.held', questionsShown: 'questions.shown', passageSaved: 'passage.saved',
  milestoneMapApproved: 'milestone_map.approved', milestoneState: 'milestone.state', milestoneCheckGraded: 'milestone_check.graded',
  mistakesGrouped: 'mistakes.grouped', mistakesWritten: 'mistakes.written', mistakesClosed: 'mistakes.closed',
} as const;
/** Any service → identity.audit_log: one place to see every staff action. */
export const StaffAudited = z.object({ actorId: z.string().uuid(), action: z.string().max(80), targetType: z.string().max(40),
  targetId: z.string().max(200).nullable(), before: z.unknown().optional(), after: z.unknown().optional(), service: z.string(), at: z.string() });

export const BattleFinished = z.object({
  matchId: z.string().uuid(), formatCode: z.string().default('open'), finishedAt: z.string(),
  players: z.array(z.object({ userId: z.string().uuid(), placement: z.number().int(), score: z.number().int(),
    correct: z.number().int(), ratingAfter: z.number().int() })).min(2),
});
export const EntitlementChanged = z.object({
  userId: z.string().uuid(), features: z.array(z.string()), validUntil: z.string(),
  /** Each feature's own end time (a feature can end before validUntil). */
  coverage: z.record(z.string()).default({}),
  /** Per-learner counter, bumped under a row lock in billing: consumers keep the highest. */
  revision: z.number().int().default(0),
});
export const BattleTopics = { battleFinished: 'battle.finished', entitlementChanged: 'billing.entitlement_changed' } as const;
