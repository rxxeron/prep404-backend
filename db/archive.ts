// Audit archive: moves closed months of the logs out of the live database into files that can be kept for years.
//
//   export  → one NDJSON file per table and month, rows in key order, gzip-compressed, then encrypted with
//             AES-256-GCM (the archive key; its id is recorded so keys can rotate)
//   record  → public.archive_manifest: row count, sha256 of the file, where it is, the chain's last hash
//   verify  → the file is read back: its sha256 and row count must match the manifest and the database
//   detach  → only then is the month's partition detached from the live table (the detached table is kept;
//             dropping it is a separate, deliberate step: --drop)
//
// Money tables (billing) and other unpartitioned history are never removed: they are archived as copies
// (mode 'copy'), so the file is an extra, write-once record next to the live rows.
// Files go to a local folder; uploading them to write-once storage (S3 Object Lock / R2 bucket lock) is done
// by the operator's storage tooling and is not part of this script.
//
// CLI:  tsx db/archive.ts archive --before 2027-01 --dir ./archive [--drop]
//       tsx db/archive.ts restore --table identity.audit_log --month 2026-01 --dir ./archive
//       tsx db/archive.ts verify-chains
// DATABASE_URL must point at an owner role (detach needs it).
// ARCHIVE_KEYS: comma-separated id:base64 pairs, 32-byte keys, e.g. "2027a:Base64Key...". The first one encrypts;
// all of them can decrypt. Keep them in the secret store, never next to the files.
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import type { Queryable } from '../packages/platform/src/db.ts';

export interface ArchiveTable { table: string; timeCol: string; orderBy: string; mode: 'detach' | 'copy'; chained?: boolean }
/** Order matters: a table whose rows point at another's is archived first (attempt_papers before attempts). */
export const ARCHIVE_TABLES: ArchiveTable[] = [
  { table: 'identity.audit_log', timeCol: 'at', orderBy: 'chain_pos', mode: 'detach', chained: true },
  { table: 'assessment.attempt_papers', timeCol: 'started_at', orderBy: 'attempt_id, position', mode: 'detach' },
  { table: 'assessment.attempts', timeCol: 'started_at', orderBy: 'id', mode: 'detach' },
  { table: 'progress.notification_events', timeCol: 'at', orderBy: 'id', mode: 'detach' },
  ...['identity', 'content', 'assessment', 'battle', 'progress', 'billing', 'ai', 'community']
    .map((s) => ({ table: `${s}.outbox`, timeCol: 'created_at', orderBy: 'id', mode: 'detach' as const })),
  // kept forever in the database; the archive is an extra copy for auditors
  { table: 'billing.payments', timeCol: 'created_at', orderBy: 'id', mode: 'copy' },
  { table: 'billing.payment_events', timeCol: 'at', orderBy: 'chain_pos', mode: 'copy', chained: true },
  { table: 'billing.subscriptions', timeCol: 'starts_at', orderBy: 'id', mode: 'copy' },
  { table: 'billing.webhook_events', timeCol: 'received_at', orderBy: 'provider, provider_event_id', mode: 'copy' },
  { table: 'billing.sms_inbox', timeCol: 'received_at', orderBy: 'seq', mode: 'copy' },
  { table: 'identity.consents', timeCol: 'at', orderBy: 'chain_pos', mode: 'copy', chained: true },
  { table: 'progress.xp_ledger', timeCol: 'at', orderBy: 'id', mode: 'copy' },
];
// Not archived on purpose: progress.learner_events (deleted when analytics consent is withdrawn), and the inboxes
// (dedupe keys, pruned after 14 days).

// ---------- file format: "P404ARC1" | 12-byte IV | AES-256-GCM(gzip(ndjson)) | 16-byte tag ----------
export interface ArchiveKey { id: string; key: Buffer }
export type Keyring = ArchiveKey[];
export function parseKeyring(env = process.env.ARCHIVE_KEYS ?? ''): Keyring {
  return env.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [id, b64] = x.split(':'); const key = Buffer.from(b64 ?? '', 'base64');
    if (!id || key.length !== 32) throw new Error(`archive key ${id || '?'} must be 32 bytes, base64`);
    return { id, key };
  });
}
const MAGIC = Buffer.from('P404ARC1');
/** The header (with the key id) is authenticated too, so a file cannot be relabelled to another key or table. */
function seal(plain: Buffer, k: ArchiveKey, label: string) {
  const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', k.key, iv);
  c.setAAD(Buffer.from(`${k.id}|${label}`));
  return Buffer.concat([MAGIC, iv, c.update(gzipSync(plain, { level: 9 })), c.final(), c.getAuthTag()]);
}
function open(file: Buffer, k: ArchiveKey, label: string) {
  if (!file.subarray(0, 8).equals(MAGIC)) throw new Error('not a Prep404 archive file');
  const d = createDecipheriv('aes-256-gcm', k.key, file.subarray(8, 20));
  d.setAAD(Buffer.from(`${k.id}|${label}`)); d.setAuthTag(file.subarray(file.length - 16));
  try { return gunzipSync(Buffer.concat([d.update(file.subarray(20, file.length - 16)), d.final()])); }
  catch { throw new Error('archive file failed decryption: wrong key or altered file'); }
}
const encode = (plain: Buffer, keys: Keyring | undefined, label: string) =>
  keys?.length ? { bytes: seal(plain, keys[0], label), compression: 'gzip', encryption: 'aes-256-gcm', keyId: keys[0].id }
               : { bytes: gzipSync(plain, { level: 9 }), compression: 'gzip', encryption: 'none', keyId: null };
function decode(bytes: Buffer, m: { encryption: string; compression: string; key_id: string | null }, keys: Keyring | undefined, label: string) {
  if (m.encryption === 'none') return m.compression === 'gzip' ? gunzipSync(bytes) : bytes;
  const k = keys?.find((x) => x.id === m.key_id);
  if (!k) throw new Error(`archive key ${m.key_id} is not in ARCHIVE_KEYS`);
  return open(bytes, k, label);
}

const ident = (t: string) => t.split('.').map((p) => `"${p.replace(/"/g, '""')}"`).join('.');
const monthStr = (d: Date) => d.toISOString().slice(0, 7);
const partitionOf = (table: string, month: string) => `${table}_${month.replace('-', '_')}`;
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();

/** Rows of one month as NDJSON, in key order; times as UTC text so the file is the same wherever it is written. */
/** Rows of one month. Detach mode reads the (already detached) partition itself, so the file and the removed data
 *  match by construction; copy mode reads the month from the live table. Times are written in UTC. */
async function exportRows(q: Queryable, t: ArchiveTable, month: string, from?: string) {
  await q.query(`SET LOCAL TimeZone = 'UTC'`);
  const { rows } = from
    ? await q.query<{ j: string }>(`SELECT row_to_json(x)::text j FROM ${ident(from)} x ORDER BY ${t.orderBy}`)
    : await q.query<{ j: string }>(`SELECT row_to_json(x)::text j FROM ${ident(t.table)} x
        WHERE ${t.timeCol} >= $1::timestamptz AND ${t.timeCol} < ($1::timestamptz + interval '1 month') ORDER BY ${t.orderBy}`, [`${month}-01T00:00:00Z`]);
  const body = rows.map((r) => r.j).join('\n') + (rows.length ? '\n' : '');
  let lastHash: Buffer | null = null, lastPos: number | null = null;
  if (t.chained && rows.length) { const last = JSON.parse(rows.at(-1)!.j);
    lastHash = Buffer.from(String(last.row_hash).replace(/^\\x/, ''), 'hex'); lastPos = Number(last.chain_pos); }
  return { body, count: rows.length, lastHash, lastPos };
}

/** Why a detached month may not leave the live database yet; null when it may. Runs inside the detach transaction. */
async function liveWork(q: Queryable, t: ArchiveTable, partition: string): Promise<string | null> {
  const [, table] = t.table.split('.');
  if (table === 'outbox') {
    const { rows: [r] } = await q.query<any>(`SELECT count(*)::int n FROM ${ident(partition)} WHERE published_at IS NULL`);
    if (r.n) return `${r.n} events in that month are not published yet; run the relay until they are`;
  }
  if (t.table === 'assessment.attempts') {
    const { rows: [r] } = await q.query<any>(`SELECT count(*)::int n FROM ${ident(partition)} WHERE status IN ('in_progress', 'submitted')`);
    if (r.n) return `${r.n} attempts in that month are not graded yet`;
  }
  if (t.table === 'assessment.attempt_papers') {
    const { rows: [r] } = await q.query<any>(`SELECT count(*)::int n FROM ${ident(partition)} p JOIN assessment.attempts a ON a.id = p.attempt_id
      WHERE a.status IN ('in_progress', 'submitted')`);
    if (r.n) return `${r.n} papers belong to attempts that are not graded yet`;
  }
  if (t.chained) {
    // a transaction that began before midnight can be chained after the next month's first rows; removing the month
    // would then cut the live chain in two, so wait until the chain positions separate cleanly
    const { rows: [r] } = await q.query<any>(`SELECT (SELECT max(chain_pos) FROM ${ident(partition)}) AS mine,
      (SELECT min(chain_pos) FROM ${ident(t.table)}) AS rest`);
    if (r.mine !== null && r.rest !== null && Number(r.mine) > Number(r.rest)) return 'its chain positions interleave with the next month; try again after the grace period';
  }
  return null;
}

export interface ArchiveResult { table: string; month: string; rows: number; sha256: string; location: string; detached: boolean; dropped: boolean; skipped?: string }

/** Archive one table's month. Refuses the current month and anything newer. Safe to re-run: an archived month is skipped. */
/** graceDays: a month is archived only this long after it ends, so transactions that started in it have finished. */
export async function archiveMonth(q: Queryable, t: ArchiveTable, month: string, dir: string, opts: { drop?: boolean; now?: Date; keys?: Keyring; graceDays?: number } = {}): Promise<ArchiveResult> {
  const now = opts.now ?? new Date();
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`month must be YYYY-MM, got ${month}`);
  if (month >= monthStr(now)) throw new Error(`${month} is not closed yet; only past months can be archived`);
  const [schema, table] = t.table.split('.');
  const base = { table: t.table, month, rows: 0, sha256: '', location: '', detached: false, dropped: false };
  const { rows: [done] } = await q.query<any>(`SELECT verified_at, detached_at FROM public.archive_manifest WHERE schema_name = $1 AND table_name = $2 AND month = $3::date`,
    [schema, table, `${month}-01`]);
  if (done?.verified_at && (t.mode === 'copy' || done.detached_at)) return { ...base, skipped: 'already archived' };

  const end = new Date(`${month}-01T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1);
  if (now.getTime() < end.getTime() + (opts.graceDays ?? 7) * 86_400_000)
    return { ...base, skipped: `waiting ${opts.graceDays ?? 7} days after the month ends` };
  const partition = partitionOf(t.table, month);
  const label = `${t.table}|${month}`;
  const folder = resolve(dir, schema, table); mkdirSync(folder, { recursive: true });

  // One transaction: detach first (it waits for writers and then blocks them), so the export, the checks and the
  // removal all see the same frozen rows. Any failure rolls back and leaves the partition attached.
  await q.query('BEGIN');
  try {
    if (t.mode === 'detach') {
      const { rows: [p] } = await q.query(`SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`, [schema, partition.split('.')[1]]);
      if (!p) { await q.query('ROLLBACK'); return { ...base, skipped: 'no partition for that month' }; }
      await q.query(`ALTER TABLE ${ident(t.table)} DETACH PARTITION ${ident(partition)}`);
      const busy = await liveWork(q, t, partition);
      if (busy) { await q.query('ROLLBACK'); return { ...base, skipped: busy }; }
    }

    // 1. export
    const out = await exportRows(q, t, month, t.mode === 'detach' ? partition : undefined);
    const enc = encode(Buffer.from(out.body), opts.keys, label);
    const file = join(folder, `${month}.ndjson.gz${enc.encryption === 'none' ? '' : '.enc'}`);
    writeFileSync(file, enc.bytes, { flag: 'w' });
    const hash = sha256(enc.bytes);                    // hash of the stored file: checkable without the key
    const location = pathToFileURL(file).href;

    // 2. verify: the file decrypts back to exactly what was exported, and the source still holds as many rows
    const back = readFileSync(file);
    const plain = decode(back, { encryption: enc.encryption, compression: enc.compression, key_id: enc.keyId }, opts.keys, label);
    const lines = plain.length ? plain.toString('utf8').trimEnd().split('\n').length : 0;
    const { rows: [n] } = t.mode === 'detach'
      ? await q.query<any>(`SELECT count(*)::bigint n FROM ${ident(partition)}`)
      : await q.query<any>(`SELECT count(*)::bigint n FROM ${ident(t.table)} WHERE ${t.timeCol} >= $1::timestamptz AND ${t.timeCol} < ($1::timestamptz + interval '1 month')`, [`${month}-01T00:00:00Z`]);
    if (!sha256(back).equals(hash) || !plain.equals(Buffer.from(out.body)) || lines !== out.count || Number(n.n) !== out.count)
      throw new Error(`verification failed for ${t.table} ${month}: nothing was detached`);

    // 3. record, verified (and detached) in the same commit
    await q.query(`INSERT INTO public.archive_manifest (schema_name, table_name, month, row_count, sha256, location, mode, last_hash, last_pos, compression, encryption, key_id, verified_at, detached_at)
      VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), $13) ON CONFLICT (schema_name, table_name, month) DO UPDATE SET row_count = EXCLUDED.row_count,
        sha256 = EXCLUDED.sha256, location = EXCLUDED.location, last_hash = EXCLUDED.last_hash, last_pos = EXCLUDED.last_pos, compression = EXCLUDED.compression,
        encryption = EXCLUDED.encryption, key_id = EXCLUDED.key_id, exported_at = now(), verified_at = now(), detached_at = EXCLUDED.detached_at`,
      [schema, table, `${month}-01`, out.count, hash, location, t.mode, out.lastHash, out.lastPos, enc.compression, enc.encryption, enc.keyId,
        t.mode === 'detach' ? new Date() : null]);
    await q.query('COMMIT');

    // 4. dropping the detached table is opt-in, and only after the commit above
    let dropped = false;
    if (t.mode === 'detach' && opts.drop) { await q.query(`DROP TABLE ${ident(partition)}`); dropped = true; }
    return { ...base, rows: out.count, sha256: hash.toString('hex'), location, detached: t.mode === 'detach', dropped };
  } catch (e) {
    await q.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

/** Load an archived month into restore.<schema>_<table>_<yyyy_mm>, for auditors. The file must match its manifest hash. */
export async function restoreMonth(q: Queryable, tableName: string, month: string, dir?: string, keys?: Keyring) {
  const [schema, table] = tableName.split('.');
  const { rows: [m] } = await q.query<any>(`SELECT row_count, sha256, location, compression, encryption, key_id FROM public.archive_manifest WHERE schema_name = $1 AND table_name = $2 AND month = $3::date`,
    [schema, table, `${month}-01`]);
  if (!m) throw new Error(`no archive of ${tableName} for ${month}`);
  const name = fileURLToPath(m.location).split(/[\\/]/).pop()!;
  const file = dir ? join(resolve(dir, schema, table), name) : fileURLToPath(m.location);
  if (!existsSync(file)) throw new Error(`archive file is missing: ${file}`);
  const stored = readFileSync(file);
  if (!sha256(stored).equals(Buffer.from(m.sha256))) throw new Error(`archive file does not match its manifest hash: ${file}`);
  const body = decode(stored, m, keys, `${tableName}|${month}`);
  const target = `restore.${schema}_${table}_${month.replace('-', '_')}`;
  await q.query(`CREATE SCHEMA IF NOT EXISTS restore`);
  await q.query(`DROP TABLE IF EXISTS ${ident(target)}`);
  await q.query(`CREATE TABLE ${ident(target)} (LIKE ${ident(tableName)} INCLUDING DEFAULTS)`);
  const rows = body.length ? body.toString('utf8').trimEnd().split('\n') : [];
  for (let i = 0; i < rows.length; i += 500)
    await q.query(`INSERT INTO ${ident(target)} SELECT (jsonb_populate_record(NULL::${ident(target)}, r)).* FROM jsonb_array_elements($1::jsonb) r`,
      [`[${rows.slice(i, i + 500).join(',')}]`]);
  if (rows.length !== Number(m.row_count)) throw new Error(`restored ${rows.length} rows, manifest says ${m.row_count}`);
  return { table: target, rows: rows.length };
}

/** Re-computes every hash chain. A chain whose oldest months were archived must link to the archive's last hash. */
export async function verifyChains(q: Queryable) {
  const out: { table: string; checked: number; ok: boolean; problem?: string }[] = [];
  for (const t of ARCHIVE_TABLES.filter((x) => x.chained)) {
    const { rows: [r] } = await q.query<any>(`SELECT checked, first_bad, first_prev FROM public.verify_chain($1, 'chain_pos')`, [t.table]);
    const [schema, table] = t.table.split('.');
    const { rows: [last] } = await q.query<any>(`SELECT last_hash FROM public.archive_manifest WHERE schema_name = $1 AND table_name = $2 AND mode = 'detach'
      AND last_hash IS NOT NULL ORDER BY month DESC LIMIT 1`, [schema, table]);
    const genesis = Buffer.from([0]);
    const prevOk = !r.first_prev || Buffer.from(r.first_prev).equals(last ? Buffer.from(last.last_hash) : genesis);
    out.push({ table: t.table, checked: Number(r.checked), ok: !r.first_bad && prevOk,
      problem: r.first_bad ? `row ${r.first_bad} was changed or removed` : prevOk ? undefined : 'the oldest row does not link to the archive or the start' });
  }
  return out;
}

// ---------- CLI ----------
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2); const cmd = args[0];
  const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
  const { default: pg } = await import('pg');
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(2); }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); await client.connect();
  const q: Queryable = { query: (s, p) => client.query(s, p as any[]) as any };
  const keys = parseKeyring();
  if (cmd === 'archive' && !keys.length && !args.includes('--no-encrypt'))
    throw new Error('ARCHIVE_KEYS is not set: archives hold payments and personal data and are encrypted (use --no-encrypt only for local tests)');
  try {
    if (cmd === 'archive') {
      const before = opt('before'); const dir = opt('dir') ?? './archive';
      if (!before) throw new Error('--before YYYY-MM is required (months before it are archived)');
      const { rows: months } = await q.query<{ m: string }>(`SELECT DISTINCT to_char(month, 'YYYY-MM') m FROM (
        SELECT generate_series(date_trunc('month', now()) - interval '36 months', $1::date - interval '1 month', interval '1 month')::date month) x ORDER BY 1`, [`${before}-01`]);
      for (const t of ARCHIVE_TABLES) for (const { m } of months) {
        const r = await archiveMonth(q, t, m, dir, { drop: args.includes('--drop'), keys });
        if (!r.skipped) console.log(`${r.table} ${r.month}: ${r.rows} rows, sha256 ${r.sha256.slice(0, 16)}…${r.detached ? ', detached' : ''}${r.dropped ? ', dropped' : ''}`);
      }
    } else if (cmd === 'restore') {
      console.log(await restoreMonth(q, opt('table')!, opt('month')!, opt('dir'), keys));
    } else if (cmd === 'verify-chains') {
      const r = await verifyChains(q); console.table(r); if (r.some((x) => !x.ok)) process.exitCode = 1;
    } else { console.error('usage: archive --before YYYY-MM [--dir D] [--drop] | restore --table s.t --month YYYY-MM [--dir D] | verify-chains'); process.exitCode = 2; }
  } finally { await client.end(); }
}
