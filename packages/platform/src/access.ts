// Which portals a person may enter and which tabs they get in each, chosen by a super admin in the admin panel.
// The server enforces modules (StaffPermission); each tab needs one. Tabs that need the same module share its server
// permission: hiding one of them is done by the portal, not here.
import { z } from 'zod';
import type { StaffPermission, StaffRole } from './http.ts';

export const PORTAL_TABS = {
  admin: {
    overview: 'stats', analytics: 'stats', coverage: 'stats',
    authoring: 'questions', pool: 'questions', review: 'questions', ingestion: 'questions', questionSets: 'questions',
    universities: 'blueprints', exams: 'exams', telemetry: 'exams', notifications: 'exams', panda: 'exams', learners: 'learners',
    mentoring: 'support', support: 'support', reports: 'support', aiReports: 'support', battleReports: 'support', applications: 'support',
    billing: 'billing', audit: 'audit', logs: 'audit', health: 'audit', incidents: 'audit', settings: 'audit',
  },
  staff: {
    classes: 'classrooms', setter: 'questions', curriculum: 'questions', blueprints: 'blueprints', questionSets: 'questions', exams: 'exams', cohorts: 'billing', stats: 'stats',
  },
  /** The mentor queue's own check reads these directly (community), so they need no module. */
  mentor: { open: null, mine: null, answered: null, closed: null, all: null },
} as const satisfies Record<string, Record<string, StaffPermission | null>>;

export type Portal = keyof typeof PORTAL_TABS;
export const PORTALS = Object.keys(PORTAL_TABS) as Portal[];
export type PortalAccess = Partial<Record<Portal, string[]>>;

const tabs = (portal: Portal) => z.array(z.string().refine((t) => Object.hasOwn(PORTAL_TABS[portal], t), `not a tab of the ${portal} portal`))
  .transform((l) => [...new Set(l)]).optional();
export const PortalAccessIn = z.object({ admin: tabs('admin'), staff: tabs('staff'), mentor: tabs('mentor') }).strict()
  .transform((a) => normalizeAccess(a)!)
  .refine((a) => PORTALS.some((p) => a[p]), 'choose at least one tab in at least one portal');

/** Known tabs only; a portal with no tab left is dropped. Null = no choice stored: the role decides, as before. */
export function normalizeAccess(raw: unknown): PortalAccess | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: PortalAccess = {};
  for (const p of PORTALS) {
    const list = (raw as Record<string, unknown>)[p];
    const kept = Object.keys(PORTAL_TABS[p]).filter((t) => Array.isArray(list) && list.includes(t));
    if (kept.length) out[p] = kept;
  }
  return out;
}

export function accessPermissions(a: PortalAccess): StaffPermission[] {
  const out = new Set<StaffPermission>();
  for (const p of PORTALS) for (const t of a[p] ?? []) {
    const perm = (PORTAL_TABS[p] as Record<string, StaffPermission | null>)[t];
    if (perm) out.add(perm);
  }
  return [...out];
}

/** A sign-in still carries one role. Payment decisions check it directly, so only the admin Billing tab gives `finance`;
 *  everything else is decided by the modules, and `analyst` adds nothing to them. */
export const accessRole = (a: PortalAccess): StaffRole => (a.admin?.includes('billing') ? 'finance' : 'analyst');

export const canTeach = (a: PortalAccess) => !!a.staff?.includes('classes');
/** Mentoring happens in the mentor portal, or in the admin panel's Mentoring tab. */
export const canMentor = (a: PortalAccess) => !!a.mentor?.length || !!a.admin?.includes('mentoring');
export const firstPortal = (a: PortalAccess | null): Portal => (a && PORTALS.find((p) => a[p])) || 'admin';
