// Official university subject marking distributions + 7-day no-repeat stem hashing.
import { createHash } from 'node:crypto';

export interface SubjectMarkWeight {
  subject: string;
  weightPercent: number;
  marksPerQuestion: number;
}

export interface UniversityBlueprint {
  code: string;
  name: string;
  negativeMark: number;
  subjects: SubjectMarkWeight[];
}

export const NO_REPEAT_WINDOW_DAYS = 7;

export const UNIVERSITY_BLUEPRINTS: Record<string, UniversityBlueprint> = {
  BUET: {
    code: 'BUET',
    name: 'BUET Engineering',
    negativeMark: 0.25,
    subjects: [
      { subject: 'Physics', weightPercent: 33, marksPerQuestion: 1 },
      { subject: 'Chemistry', weightPercent: 33, marksPerQuestion: 1 },
      { subject: 'Math', weightPercent: 34, marksPerQuestion: 1 },
    ],
  },
  DU_KA: {
    code: 'DU_KA',
    name: 'Dhaka University (Ka Unit)',
    negativeMark: 0.25,
    subjects: [
      { subject: 'Physics', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Chemistry', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Math', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Biology', weightPercent: 25, marksPerQuestion: 1 },
    ],
  },
  MEDICAL: {
    code: 'MEDICAL',
    name: 'MBBS / Medical Admission',
    negativeMark: 0.25,
    subjects: [
      { subject: 'Biology', weightPercent: 30, marksPerQuestion: 1 },
      { subject: 'Chemistry', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Physics', weightPercent: 20, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 15, marksPerQuestion: 1 },
      { subject: 'General Knowledge', weightPercent: 10, marksPerQuestion: 1 },
    ],
  },
  GST: {
    code: 'GST',
    name: 'GST Cluster (Science)',
    negativeMark: 0.25,
    subjects: [
      { subject: 'Physics', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Chemistry', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Math', weightPercent: 25, marksPerQuestion: 1 },
      { subject: 'Biology', weightPercent: 25, marksPerQuestion: 1 },
    ],
  },
  NSU: {
    code: 'NSU',
    name: 'North South University',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 45, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Analytical', weightPercent: 15, marksPerQuestion: 1 },
    ],
  },
  BRACU: {
    code: 'BRACU',
    name: 'BRAC University',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Physics', weightPercent: 20, marksPerQuestion: 1 },
    ],
  },
  EWU: {
    code: 'EWU',
    name: 'East West University',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Physics', weightPercent: 20, marksPerQuestion: 1 },
    ],
  },
  AUST: {
    code: 'AUST',
    name: 'Ahsanullah University of Science & Technology',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 35, marksPerQuestion: 1 },
      { subject: 'Physics', weightPercent: 35, marksPerQuestion: 1 },
      { subject: 'Chemistry', weightPercent: 20, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 10, marksPerQuestion: 1 },
    ],
  },
  AIUB: {
    code: 'AIUB',
    name: 'AIUB',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Analytical', weightPercent: 20, marksPerQuestion: 1 },
    ],
  },
  UIU: {
    code: 'UIU',
    name: 'United International University',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 45, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Analytical', weightPercent: 15, marksPerQuestion: 1 },
    ],
  },
  IUB: {
    code: 'IUB',
    name: 'Independent University Bangladesh',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 45, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 55, marksPerQuestion: 1 },
    ],
  },
  UAP: {
    code: 'UAP',
    name: 'University of Asia Pacific',
    negativeMark: 0,
    subjects: [
      { subject: 'Math', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'English', weightPercent: 40, marksPerQuestion: 1 },
      { subject: 'Physics', weightPercent: 20, marksPerQuestion: 1 },
    ],
  },
};

export function getUniversityBlueprint(code: string): UniversityBlueprint {
  const key = code.trim().toUpperCase();
  return UNIVERSITY_BLUEPRINTS[key] ?? UNIVERSITY_BLUEPRINTS.DU_KA;
}

export interface SubjectAllocation {
  subject: string;
  count: number;
  marksPerQuestion: number;
  weightPercent: number;
}

/** Largest-remainder integer allocation so subject counts match marking weights and sum to totalQuestions. */
export function allocateByMarkingDistribution(
  subjects: SubjectMarkWeight[],
  totalQuestions: number,
): SubjectAllocation[] {
  const totalWeight = subjects.reduce((acc, s) => acc + Math.max(0, s.weightPercent), 0) || 100;
  const raw = subjects.map((s) => {
    const exact = (Math.max(0, s.weightPercent) / totalWeight) * totalQuestions;
    return {
      subject: s.subject,
      marksPerQuestion: s.marksPerQuestion,
      weightPercent: s.weightPercent,
      floor: Math.floor(exact),
      rem: exact - Math.floor(exact),
    };
  });
  let remaining = totalQuestions - raw.reduce((acc, r) => acc + r.floor, 0);
  const byRem = [...raw].sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < remaining; i++) {
    byRem[i % byRem.length].floor += 1;
  }
  return raw
    .filter((r) => r.floor > 0)
    .map((r) => ({
      subject: r.subject,
      count: r.floor,
      marksPerQuestion: r.marksPerQuestion,
      weightPercent: r.weightPercent,
    }));
}

/** Normalized SHA-256 hash of a question stem for strict 7-day no-repeat deduplication. */
export function normalizeStemHash(stem: string): string {
  const normalized = stem
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
  return createHash('sha256').update(normalized).digest('hex');
}
