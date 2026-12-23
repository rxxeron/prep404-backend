// The server's watcher and backup scripts, run for real with a stand-in `docker` and `curl`.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../deploy/lightsail/', import.meta.url));
const skip = process.platform === 'win32' ? 'needs Linux' : false;
const TOKEN = 'secret-bot-token', KEY = 'secret-bucket-key';

function server(t: TestContext, env = '') {
  const dir = mkdtempSync(join(tmpdir(), 'ops-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'deploy/lightsail'), { recursive: true }); mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'backups'));
  for (const f of ['notify.sh', 'watch.sh', 'backup.sh']) cpSync(join(scripts, f), join(dir, 'deploy/lightsail', f));
  writeFileSync(join(dir, '.env'), `POSTGRES_PASSWORD=x\nALERT_TELEGRAM_BOT_TOKEN=${TOKEN}\nALERT_TELEGRAM_CHAT_ID=42\n${env}`);
  const bin = (name: string, body: string) => { writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\necho "${name} $*" >> "$LOG"\n${body}`); chmodSync(join(dir, 'bin', name), 0o755); };
  bin('curl', 'cat > /dev/null; exit "${CURL_EXIT:-0}"');
  bin('df', 'echo h; echo "/dev/x 1 1 1 ${DISK:-40}% /"');
  bin('docker', `case "$*" in
    *" ps "*) printf '%s\\n' "\${PS:-identity running healthy}" "migrate exited";;
    *pg_dump*) printf 'dumpdata';;
    *pg_restore*) cat > /dev/null; exit "\${RESTORE_EXIT:-0}";;
    *head-object*) echo "\${REMOTE_SIZE:-8}";;
  esac`);
  const log = join(dir, 'log'); writeFileSync(log, '');
  const run = (script: string, extra: Record<string, string> = {}) => {
    writeFileSync(log, '');
    const r = spawnSync('bash', [join(dir, 'deploy/lightsail', script)], { encoding: 'utf8', env: { ...process.env, ...extra, LOG: log,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`, BACKUP_DIR: join(dir, 'backups'), STATE_FILE: join(dir, 'state/watch'), RECHECK_SECONDS: '0' } });
    const calls = readFileSync(log, 'utf8');
    assert.ok(!calls.includes(TOKEN) && !calls.includes(KEY), 'secrets stay out of the process list');
    return { code: r.status, out: r.stdout + r.stderr, calls, sent: calls.split('\n').filter((l) => l.startsWith('curl ')) };
  };
  return { dir, run, backups: () => readdirSync(join(dir, 'backups')), fresh: () => writeFileSync(join(dir, 'backups/a.dump'), 'x') };
}

test('watcher: one message when it breaks, one when it is fixed', { skip }, (t) => {
  const s = server(t); s.fresh();
  assert.equal(s.run('watch.sh').sent.length, 0, 'healthy: silent');
  const down = s.run('watch.sh', { PS: 'battle restarting', DISK: '91' });
  assert.equal(down.sent.length, 1); assert.match(down.sent[0], /battle is restarting; the disk is almost full/);
  assert.equal(s.run('watch.sh', { PS: 'battle restarting', DISK: '93' }).sent.length, 0, 'the same problem is not repeated');
  assert.match(s.run('watch.sh').sent[0], /all clear/);
});

test('watcher: a message that could not be sent is tried again', { skip }, (t) => {
  const s = server(t); s.fresh();
  assert.notEqual(s.run('watch.sh', { PS: 'ai exited', CURL_EXIT: '22' }).code, 0);
  assert.equal(s.run('watch.sh', { PS: 'ai exited' }).sent.length, 1);
});

test('watcher: a missing backup is reported', { skip }, (t) => {
  assert.match(server(t).run('watch.sh').sent[0], /no database backup/);
});

test('backup: kept on the server, and copied away when a bucket is set', { skip }, (t) => {
  const local = server(t); const a = local.run('backup.sh');
  assert.equal(a.code, 0, a.out); assert.match(a.out, /no off-server copy/); assert.equal(local.backups().length, 1);
  const off = server(t, `BACKUP_S3_BUCKET=b\nBACKUP_S3_ACCESS_KEY_ID=id\nBACKUP_S3_SECRET_ACCESS_KEY=${KEY}\nBACKUP_S3_ENDPOINT=https://s3.example\n`);
  const b = off.run('backup.sh');
  assert.equal(b.code, 0, b.out); assert.match(b.calls, /s3 cp .*s3:\/\/b\/database\/prep404-.*--endpoint-url https:\/\/s3\.example/);
  const short = off.run('backup.sh', { REMOTE_SIZE: '3' });
  assert.notEqual(short.code, 0); assert.match(short.sent[0], /backup failed while checking the copy/);
});

test('backup: a damaged dump is not kept and is reported', { skip }, (t) => {
  const s = server(t); const r = s.run('backup.sh', { RESTORE_EXIT: '1' });
  assert.notEqual(r.code, 0); assert.match(r.sent[0], /backup failed while checking the saved file/);
  assert.deepEqual(s.backups(), []); assert.ok(!existsSync(join(s.dir, 'backups/x.tmp')));
});
