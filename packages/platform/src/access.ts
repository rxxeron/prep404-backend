// Which portals a person may enter and which tabs they get in each, chosen by a super admin in the admin panel.
// Each tab needs a module (StaffPermission), and the server enforces it. Several tabs share a module, so whatever changes something
// is also tied to the tabs that have the button for it: ACTION_TABS below. Most reading goes by the module alone.
import { z } from 'zod';
import type { StaffPermission, StaffRole } from './http.ts';

export const PORTAL_TABS = {
  admin: {
    overview: 'stats', analytics: 'stats', coverage: 'stats',
    authoring: 'questions', pool: 'questions', review: 'questions', ingestion: 'questions', questionSets: 'questions',
    universities: 'blueprints', exams: 'exams', telemetry: 'exams', notifications: 'exams', panda: 'exams', learners: 'learners',
    mentoring: 'support', support: 'support', reports: 'support', aiReports: 'support', battleReports: 'support', applications: 'support',
    billing: 'billing', audit: 'audit', logs: 'audit', aiWork: 'audit', health: 'audit', incidents: 'audit', settings: 'audit',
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

// ---------- which tabs may do what ----------
const WRITE_QUESTIONS = ['admin.authoring', 'admin.pool', 'admin.ingestion', 'admin.questionSets', 'staff.setter', 'staff.questionSets'];
const SETS = ['admin.questionSets', 'staff.questionSets']; const EXAMS = ['admin.exams', 'staff.exams'];
const UNIVERSITIES = ['admin.universities', 'staff.blueprints']; const PLANS = ['admin.billing', 'staff.cohorts']; const INCIDENTS = ['admin.incidents'];

/** Staff actions by the tabs that have a button for them, for people whose tabs were chosen one by one. It comes on top of the module:
 *  it can only narrow what someone may do. A test fails when a new action is missing here. */
export const ACTION_TABS: Record<string, readonly string[]> = Object.fromEntries(Object.entries({
  'POST questions/:id/review': ['admin.review'],
  'POST questions': WRITE_QUESTIONS, 'PUT questions/:id': WRITE_QUESTIONS, 'POST questions/republish': ['admin.review'],
  'POST ai/generate-blueprint-questions': WRITE_QUESTIONS, 'POST ai/generate-variants': WRITE_QUESTIONS, 'POST ai/crosscheck-question': [...WRITE_QUESTIONS, 'admin.review'],
  'POST passages': SETS, 'PUT question-sets/:code': SETS, 'POST question-sets/:code/exams': [...SETS, ...EXAMS],
  'POST curriculum/subjects': ['staff.curriculum'], 'POST curriculum/chapters': ['staff.curriculum'], 'POST curriculum/topics': ['staff.curriculum'],
  'PUT curriculum/subjects/:id': ['staff.curriculum'], 'PUT curriculum/chapters/:id': ['staff.curriculum'], 'PUT curriculum/topics/:id': ['staff.curriculum'],
  'POST exams': EXAMS, 'POST exams/check': EXAMS, 'PUT exams/:id': EXAMS, 'POST exams/:id/publish': EXAMS, 'POST exams/:id/reschedule': EXAMS, 'POST exams/:id/cancel': EXAMS,
  'PUT exam-categories/:slug': EXAMS, 'POST exam-schedules': EXAMS, 'PUT exam-schedules/:id': EXAMS, 'POST exam-schedules/:id/pause': EXAMS, 'POST exam-schedules/:id/generate': EXAMS,
  'POST exams/:id/incidents': INCIDENTS, 'POST exam-incidents/:id/status': INCIDENTS,
  'PUT blueprints/:code': UNIVERSITIES, 'PUT admission-exams/:code': UNIVERSITIES, 'DELETE admission-exams/:code': UNIVERSITIES,
  'PUT milestone-maps/:code': UNIVERSITIES, 'POST milestone-maps/:code/approve': UNIVERSITIES,
  'PUT catalog/institutions/:code': UNIVERSITIES, 'PUT catalog/institutions/:code/units/:unit': UNIVERSITIES, 'PUT catalog/institutions/:code/programs/:slug': UNIVERSITIES,
  'PUT catalog/institutions/:code/cycles': UNIVERSITIES, 'DELETE catalog/institutions/:code/cycles/:label': UNIVERSITIES,
  'POST notifications/broadcast': ['admin.notifications'], 'PUT panda/events/:id': ['admin.panda'], 'POST panda/gifts': ['admin.panda'],
  'POST question-reports/:questionId/resolve': ['admin.reports'], 'POST ai-response-reports/:id/review': ['admin.aiReports'], 'POST battle-reports/:id/review': ['admin.battleReports'],
  'POST support/cases': ['admin.support'], 'POST support/cases/:id/status': ['admin.support'], 'POST ai/mentor-assist': ['admin.mentoring'],
  'PATCH educators/:userId/:role': ['admin.applications'], 'POST educators/:userId/:role/decide': ['admin.applications'],
  'POST learners/:userId/status': ['admin.learners'], 'POST learners/resolve': PLANS,
  'PUT billing/plans/:code': PLANS, 'PUT billing/batches/:code': PLANS, 'PUT billing/cohorts/:code': PLANS,
  'POST billing/cohorts/:code/members': PLANS, 'POST billing/cohorts/:code/members/:userId/revoke': PLANS,
  'PUT app-config/:key': ['admin.settings'], 'POST community/circles': ['admin.settings'], 'POST observability/session': ['admin.health'],
  // reading that shows more than its module suggests
  'GET logs': ['admin.logs', 'admin.health'], 'GET audit-log': ['admin.audit'],
} satisfies Record<string, readonly string[]>).map(([action, list]) => [action.replace(' ', ' /api/v2/management/'), list]));

/** False when this person's tabs were chosen and none of them has this action. */
export function tabAllows(access: PortalAccess | undefined, method: string, route: string | undefined): boolean {
  const needed = access && ACTION_TABS[`${method} ${route}`]; if (!needed) return true;
  return needed.some((x) => { const [portal, tab] = x.split('.') as [Portal, string]; return !!access[portal]?.includes(tab); });
}
