// The lab-PC fleet, as listed in Postgres.
import type { Db } from '../../../../packages/platform/src/db.ts';
import type { Llm, SpareServers } from '../ports.ts';

export const fleetInPostgres = (db: Db, llm: Llm): SpareServers => ({
  list: async () => (await db.query<any>(`SELECT id, base_url FROM fleet_nodes WHERE is_active ORDER BY priority DESC, last_ok_at DESC NULLS LAST`)).rows
    .map((n) => ({ id: n.id as string, provider: 'fleet' as const, ask: (turns, signal, ctx) => llm({ id: n.id, baseUrl: n.base_url }, turns, signal, ctx) })),
  answered: (id) => db.query(`UPDATE fleet_nodes SET last_ok_at = now() WHERE id = $1`, [id]),
});
