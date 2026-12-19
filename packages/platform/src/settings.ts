// Business settings: values staff change without a release (goal defaults, time estimates, reminder text, coupon
// limits, ...). identity.app_config is the one place they are edited (admin, audited); every change goes out as a
// config.changed event and each service keeps its own copy (<schema>.settings), so no service calls another to read
// one. Starting values are seeded once, in identity's migration, and copied to each service's table by its
// migration. This file holds only the shape and allowed range of each key, never a value.
import { z } from 'zod';
import type { Db, Queryable } from './db.ts';

const Text = z.object({ title: z.string().min(1).max(80), body: z.string().min(1).max(200) });

export const SettingDefs = {
  'learning.daily_goal_default_min': z.number().int().min(5).max(180),
  'learning.question_seconds_estimate': z.number().int().min(10).max(600),
  'learning.review_card_seconds': z.number().int().min(5).max(300),
  'learning.next_step_questions': z.number().int().min(3).max(50),
  'reminders.max_late_min': z.number().int().min(1).max(720),
  'reminders.goal_text': z.object({ bn: Text, en: Text }),
  'billing.coupon_max_percent': z.number().int().min(1).max(99),
  'billing.coupon_checks_per_min': z.number().int().min(1).max(100),
  'billing.min_payable_paisa': z.number().int().min(1).max(100_000),
  /** where learners send manual bKash / Nagad payments; shown on the pay site. Empty number = that wallet is off. */
  'billing.manual_accounts': z.object({
    bkashNumber: z.string().regex(/^(01[3-9]\d{8})?$/), bkashAccountType: z.enum(['personal', 'merchant', 'agent']),
    nagadNumber: z.string().regex(/^(01[3-9]\d{8})?$/), nagadAccountType: z.enum(['personal', 'merchant', 'agent']),
    instructions: z.string().max(500),
  }),
  'teaching.max_students_per_class': z.number().int().min(5).max(1000),
  'teaching.max_classes_per_teacher': z.number().int().min(1).max(200),
  'teaching.max_open_assignments': z.number().int().min(1).max(200),
  'billing.checkout_abandon_min': z.number().int().min(5).max(1440),
  /** minutes a manual bKash / Nagad checkout waits for the money; an SMS after that goes to finance, not straight through */
  'billing.manual_checkout_expiry_min': z.number().int().min(10).max(1440),
  /** a manual checkout asks for the price minus 1 to this many taka, different from other open checkouts, so the SMS amount pins it */
  'billing.manual_amount_offset_max_taka': z.number().int().min(1).max(50),
} as const;
export type SettingKey = keyof typeof SettingDefs;
export type SettingValue<K extends SettingKey> = z.infer<(typeof SettingDefs)[K]>;
export const isSettingKey = (k: string): k is SettingKey => k in SettingDefs;

/** identity → every service: a setting changed. `revision` orders changes to one key (late copies never win). */
export const ConfigChanged = z.object({ key: z.string(), value: z.unknown(), revision: z.number().int().positive() });
export const CONFIG_TOPIC = 'config.changed';

/** A service's view of its settings: read from its own table, cached for `ttlMs`, refreshed early when an event lands. */
export function settingsStore(db: Db, ttlMs = 30_000) {
  let cache: Map<string, unknown> | null = null; let at = 0;
  async function load() {
    const { rows } = await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM settings`);
    cache = new Map(rows.map((r) => [r.key, r.value])); at = Date.now();
  }
  return {
    async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
      if (!cache || Date.now() - at > ttlMs) await load();
      const v = cache!.get(key);
      // no silent fallback: a missing or invalid setting is a deployment error, and it should be loud
      if (v === undefined) throw new Error(`setting ${key} is not configured`);
      return SettingDefs[key].parse(v) as SettingValue<K>;
    },
    /** Apply a config.changed event (inside the consumer's transaction). Other keys are ignored. */
    async apply(q: Queryable, payload: unknown) {
      const c = ConfigChanged.parse(payload);
      if (!isSettingKey(c.key)) return;
      await q.query(`INSERT INTO settings (key, value, revision) VALUES ($1, $2, $3)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, revision = EXCLUDED.revision WHERE settings.revision < EXCLUDED.revision`,
        [c.key, JSON.stringify(c.value), c.revision]);
      cache = null;
    },
  };
}
