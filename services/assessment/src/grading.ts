// Pure grading: no I/O, so it is trivially testable and identical in the worker and the sync fallback.
export interface PaperKey { examId: string; version: number; marksPerCorrect: number; negativeMark: number;
  items: { questionId: string; version: number; topicId: number; correctOption: number; difficulty?: 'easy' | 'medium' | 'hard' }[] }

export function grade(key: PaperKey, answers: number[], answerMs: number[]) {
  if (answers.length !== key.items.length || answerMs.length !== key.items.length)
    throw new Error(`answer vector length ${answers.length} does not match paper (${key.items.length})`);
  let correct = 0, wrong = 0, skipped = 0;
  const items = key.items.map((it, i) => {
    const chosen = answers[i] | 0;
    if (chosen === 0) skipped++; else if (chosen === it.correctOption) correct++; else wrong++;
    return { questionId: it.questionId, version: it.version, topicId: it.topicId, chosen, correctOption: it.correctOption, ms: Math.max(0, answerMs[i] | 0),
      ...(it.difficulty ? { difficulty: it.difficulty } : {}) };
  });
  // round to 2 dp in integer arithmetic to avoid float drift (0.25 negative marking)
  const score = Math.round(correct * key.marksPerCorrect * 100 - wrong * key.negativeMark * 100) / 100;
  return { correct, wrong, skipped, score, items };
}
