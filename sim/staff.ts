// Staff for the local docker stack, provisioned the way production does it: a staff_members row (identity), the
// staff:<id> entry every service checks a staff token against, and the version claim in the token. A token that
// only claims a role is refused (see staffChecked in packages/platform/src/http.ts).
import { execFileSync } from 'node:child_process';

const DOCKER = '/usr/bin/docker';
const psql = (q: string) => execFileSync(DOCKER, ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'prep404', '-tAq', '-v', 'ON_ERROR_STOP=1'], { input: q, encoding: 'utf8' }).trim();
const redis = (...args: string[]) => execFileSync(DOCKER, ['compose', 'exec', '-T', 'redis', 'redis-cli', ...args], { encoding: 'utf8' }).trim();

/** Makes `userId` an active staff member with `role`; returns the token version to put in the token's claim. */
export function provisionStaff(userId: string, role: string): number {
  if (!/^[0-9a-f-]{36}$/i.test(userId) || !/^[a-z_]+$/.test(role)) throw new Error('bad staff fixture');
  const v = Number(psql(`INSERT INTO identity.users (id) VALUES ('${userId}') ON CONFLICT DO NOTHING;
    INSERT INTO identity.staff_members (user_id, role, is_active) VALUES ('${userId}', '${role}', true)
      ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true RETURNING token_version`).split('\n').at(-1));
  redis('SET', `staff:${userId}`, JSON.stringify({ v, active: true }));
  return v;
}

/** app_metadata for a token: learners get none; staff get the role and the version provisionStaff returned. */
export const staffMetadata = (userId: string, role?: string) =>
  role ? { prep404_staff_role: role, prep404_staff_version: provisionStaff(userId, role) } : {};
