import type { Db } from '../../../packages/platform/src/db.ts';

const DEFAULT_PLANS = [
  {
    code: 'free_starter',
    name: 'Free Starter',
    description: 'Core daily live practice, Mistake Vault essentials, and public admission catalogs.',
    batchCode: 'HSC_2027',
    pricePaisa: 0,
    periodDays: 365,
    features: ['daily_live_mock'],
    benefitNotes: '1 daily live model test and core study roadmap',
  },
  {
    code: 'pro_monthly',
    name: 'Prep404 Pro Monthly',
    description: 'Full question bank, unlimited model tests, AI tutor hints, and FSRS Mistake Vault.',
    batchCode: 'PRIVATE_UNI_27',
    pricePaisa: 49900,
    periodDays: 30,
    features: ['ai_tutor', 'unlimited_mocks', 'omr_packs', 'mistake_vault'],
    benefitNotes: '30 days unlimited access across all 8 private universities',
  },
  {
    code: 'pro_season',
    name: 'Prep404 Pro Season Pass',
    description: 'Complete Spring 2027 admission season pass with 40% savings over monthly billing.',
    batchCode: 'PRIVATE_UNI_27',
    pricePaisa: 149900,
    periodDays: 180,
    features: ['ai_tutor', 'unlimited_mocks', 'omr_packs', 'mistake_vault'],
    benefitNotes: 'Full 6-month Spring 2027 season coverage',
  },
  {
    code: 'varsity_elite_monthly',
    name: 'Varsity Elite Monthly',
    description: 'Everything in Pro plus 1-on-1 mentor doubt sessions and university-specific sprint packs.',
    batchCode: 'PRIVATE_UNI_27',
    pricePaisa: 99900,
    periodDays: 30,
    features: ['ai_tutor', 'unlimited_mocks', 'omr_packs', 'mistake_vault', 'mentor_priority'],
    benefitNotes: 'Priority mentor review + full mock suite for 30 days',
  },
  {
    code: 'varsity_elite_season',
    name: 'Varsity Elite Season Pass',
    description: 'All-inclusive Spring 2027 admission pass with priority mentors, printable OMRs, and unlimited AI.',
    batchCode: 'PRIVATE_UNI_27',
    pricePaisa: 249900,
    periodDays: 180,
    features: ['ai_tutor', 'unlimited_mocks', 'omr_packs', 'mistake_vault', 'mentor_priority'],
    benefitNotes: 'All Spring 2027 admission perks included',
  },
];

const DEFAULT_COHORTS = [
  {
    code: 'spring-2027-open-access',
    name: 'Spring 2027 Open Prep Cohort',
    description: 'Free cohort unlocking extra Daily Live & Private University mock trials for Spring 2027 candidates.',
    batchCode: 'PRIVATE_UNI_27',
    planCode: 'free_starter',
    features: ['daily_live_mock', 'mistake_vault'],
    regOpens: '2026-12-01T00:00:00Z',
    regCloses: '2027-04-30T23:59:59Z',
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '2027-06-30T23:59:59Z',
    allowFreeSelfEnroll: true,
    autoGrantOnPlan: false,
  },
  {
    code: 'private-uni-bootcamp-2027',
    name: 'Private University Admission Bootcamp 2027',
    description: 'Full-access Spring 2027 cohort for NSU, BRACU, EWU, AIUB, IUB, AUST, UIU & UAP candidates.',
    batchCode: 'PRIVATE_UNI_27',
    planCode: 'pro_season',
    features: ['ai_tutor', 'unlimited_mocks', 'omr_packs', 'mistake_vault'],
    regOpens: '2026-12-01T00:00:00Z',
    regCloses: '2027-04-30T23:59:59Z',
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '2027-06-30T23:59:59Z',
    allowFreeSelfEnroll: false,
    autoGrantOnPlan: true,
  },
];

export async function seedBillingIfEmpty(db: Db, log?: { info: (obj: unknown, msg: string) => void; error: (obj: unknown, msg: string) => void }) {
  try {
    const { rows: [{ n }] } = await db.query<any>(`SELECT count(*)::int n FROM plans`);
    if (n > 0) return;

    for (const p of DEFAULT_PLANS) {
      await db.query(
        `INSERT INTO plans (code, name, description, batch_code, price_paisa, period_days, features, benefit_notes, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, true)
         ON CONFLICT (code) DO NOTHING`,
        [p.code, p.name, p.description, p.batchCode, p.pricePaisa, p.periodDays, p.features, p.benefitNotes],
      );
    }

    for (const c of DEFAULT_COHORTS) {
      await db.query(
        `INSERT INTO cohorts (
           code, name, description, batch_code, plan_code, features,
           registration_opens_at, registration_closes_at, starts_at, ends_at,
           allow_free_self_enroll, auto_grant_on_plan, is_active
         ) VALUES ($1,$2,$3,$4,$5,$6::text[],$7,$8,$9,$10,$11,$12,true)
         ON CONFLICT (code) DO NOTHING`,
        [c.code, c.name, c.description, c.batchCode, c.planCode, c.features,
          c.regOpens, c.regCloses, c.startsAt, c.endsAt, c.allowFreeSelfEnroll, c.autoGrantOnPlan],
      );
    }
    log?.info({ plans: DEFAULT_PLANS.length, cohorts: DEFAULT_COHORTS.length }, 'billing seed complete');
  } catch (err) {
    log?.error({ err }, 'billing seed failed');
  }
}
