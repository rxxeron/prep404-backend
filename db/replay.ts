// Event replay: re-sends a service's published events so every consumer catches up after an incident.
//
// When to use: Redis lost data it had confirmed (a failover to a replica that was behind, a restore from an older
// snapshot), or a consumer group was deleted and recreated. The relay waits for the AOF write (WAITAOF) before it
// marks an event published, so a normal crash loses nothing; this is for losses below that line.
//
// What it does: clears published_at on outbox rows in the window, so the relay sends them again. Consumers keep an
// inbox of applied event ids (consumeOnce), so an event they already applied is skipped and replay is safe to run
// twice. Projections that keep "newest wins" markers (exam versions, ledger revisions) ignore older copies too.
// Events from archived (detached) months are not in the live outbox; replay those from the archive files.
//
// CLI:  tsx db/replay.ts --schema assessment --since 2027-03-01T10:00:00Z [--until 2027-03-01T12:00:00Z] [--topic attempt.graded] [--dry-run]
// DATABASE_URL must point at a role that can update <schema>.outbox (the service's own role or the owner).
import pg from 'pg';

const SCHEMAS = ['identity', 'content', 'assessment', 'battle', 'progress', 'billing', 'ai', 'community'];

export async function replay(q: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> },
  o: { schema: string; since: Date; until?: Date; topic?: string; dryRun?: boolean }) {
  if (!SCHEMAS.includes(o.schema)) throw new Error(`unknown schema ${o.schema}`);
  if (Number.isNaN(o.since.getTime()) || (o.until && Number.isNaN(o.until.getTime()))) throw new Error('bad --since/--until time');
  const where = `published_at IS NOT NULL AND created_at >= $1 AND ($2::timestamptz IS NULL OR created_at < $2) AND ($3::text IS NULL OR topic = $3)`;
  const args = [o.since, o.until ?? null, o.topic ?? null];
  if (o.dryRun) {
    const { rows } = await q.query(`SELECT topic, count(*)::int n FROM ${o.schema}.outbox WHERE ${where} GROUP BY topic ORDER BY topic`, args);
    return { replayed: 0, wouldReplay: rows };
  }
  const { rows } = await q.query(`UPDATE ${o.schema}.outbox SET published_at = NULL WHERE ${where} RETURNING topic`, args);
  const byTopic: Record<string, number> = {};
  for (const r of rows) byTopic[r.topic] = (byTopic[r.topic] ?? 0) + 1;
  return { replayed: rows.length, byTopic };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('replay.ts')) {
  const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const schema = arg('schema'), since = arg('since');
  if (!schema || !since) { console.error('usage: tsx db/replay.ts --schema <service> --since <iso time> [--until <iso>] [--topic <t>] [--dry-run]'); process.exit(2); }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const out = await replay(client, { schema, since: new Date(since), until: arg('until') ? new Date(arg('until')!) : undefined,
      topic: arg('topic'), dryRun: process.argv.includes('--dry-run') });
    console.log(JSON.stringify(out, null, 2));
  } finally { await client.end(); }
}
