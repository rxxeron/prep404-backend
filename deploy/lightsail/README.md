# Running the v2 backend on AWS Lightsail

One server runs everything: the 8 services, Postgres 18, Redis 8, the nginx gateway, and Caddy for HTTPS.
Measured idle memory is about 620 MB, so the **2 GB plan (~$12/month)** is enough to start; $100 of credit covers ~8 months.

## 1. Create the server (you, in the AWS console)
1. Lightsail → **Create instance** → Linux/Unix → **OS Only → Ubuntu 24.04 LTS**.
2. Plan: **2 GB RAM** (dual-stack). Region: **Mumbai (ap-south-1)**, the closest to Bangladesh.
3. After it starts: **Networking** tab →
   - **Create static IP** and attach it (free while attached).
   - IPv4 firewall: keep **SSH 22**, add **HTTP 80** and **HTTPS 443**. Nothing else.
4. Billing: set a **budget alert at $80** (AWS Billing → Budgets) so the credit never surprises you.

## 2. Point a domain at it
At your DNS provider add an **A record**, e.g. `api.yourdomain.com → <static IP>`. Caddy needs this to get the
HTTPS certificate.

## 3. Get the code onto the server
Use the **browser SSH** button in Lightsail (no key file needed). On the server:
```bash
ssh-keygen -t ed25519 -N "" -f ~/.ssh/github_deploy && cat ~/.ssh/github_deploy.pub
```
Add that public key on GitHub → repo **Settings → Deploy keys** (read-only, leave "write" unticked). Then:
```bash
printf 'Host github.com\n  IdentityFile ~/.ssh/github_deploy\n' >> ~/.ssh/config
git clone git@github.com:rxxeron/prep404-backend.git && cd prep404-backend
```

## 4. Set up and start
```bash
sudo bash deploy/lightsail/setup.sh api.yourdomain.com   # Docker, swap, auto security updates, .env with fresh secrets
sudo nano .env                                            # fill the SUPABASE_* lines
sudo bash deploy/lightsail/deploy.sh                      # build + start
curl https://api.yourdomain.com/health
```
**Back up `.env`** (e.g. in your password manager). Its `PII_KEYS` encrypt emails and phone numbers; without them that
data cannot be read again.

## What a deploy does
`deploy.sh` builds the new version, brings the database up to date while the old version still answers, and then replaces one
service at a time (`replace.sh`): the new container starts next to the old one, and the old one stops only when the new one
answers. If a new version never answers, the old one stays and the deploy fails. So:
- **A migration must not break the version that is running.** Add first, remove in a later deploy.
- The battle service is the exception. Duels live in its memory, so there is only one, and it is away for a few seconds.
- At the end the log shows how much memory the server and each container use.
`deploy/test/no-gap.sh` checks all of this with real containers. CI runs it for every change to `deploy/`, the compose files or
the Dockerfile.

## The log of everything
Nothing of it goes to Postgres. Every container prints lines; `logs` (Fluent Bit) carries them to `loki`, which keeps them for 30 days
on this server's disk. Both are reachable only from our own containers.

| What happened | Line |
| --- | --- |
| A request to a service | `request`: what, by whom, status, milliseconds |
| A call from a service to somebody else (Supabase, the AI model, Firebase) | `call` |
| A question to the AI tutor | `ai.request` |
| A staff action, and any other event in the system | `audit`, `domain` |
| A request that failed at the gateway or took over a second | `gateway` |
| An error or a failed request in the app or a portal | `client.*`, filed under that app |
| A service starts, stops or crashes; a duel opens or closes | `start`, `stop`, `crash`, `battle.open`, `battle.close` |
| A query over half a second, an error of the database | text of Postgres, without the values |

Read them on the Logs page of the admin panel (admins only; each look is in the audit log) or in Grafana (data source Loki). Internet
addresses and everything behind a `?` in an address are removed before a line is kept. The audit log in Postgres stays the record of who changed what.
`deploy/test/logs.sh` follows real lines all the way in CI.

## 5. Backups
- Lightsail console → instance → **Snapshots → Enable automatic snapshots** (whole disk, daily).
- Database dumps run every night at 03:15 UTC and stay on the server for 14 days. `deploy.sh` installs this
  (`/etc/cron.d/prep404`); if root's own crontab already runs `backup.sh`, that line stays in charge.
- **Copy off the server.** Without this, losing the server loses the dumps too. Make a **private** bucket in any
  S3-compatible storage (Cloudflare R2, Amazon S3 and so on; not Supabase), and a key that can only read and write objects
  in that bucket. Add to `.env` with `sudo nano .env`:
  ```
  BACKUP_S3_BUCKET=
  BACKUP_S3_ACCESS_KEY_ID=
  BACKUP_S3_SECRET_ACCESS_KEY=
  BACKUP_S3_ENDPOINT=      # R2: https://<account id>.r2.cloudflarestorage.com   Amazon S3: leave empty
  BACKUP_S3_REGION=        # Amazon S3: e.g. ap-southeast-2   R2: leave empty
  ```
  Try it with `sudo bash deploy/lightsail/backup.sh`; it ends with "copied to s3://...". The script never deletes from the
  bucket, so add a lifecycle rule there (for example, delete after 90 days). Dumps hold learners' names and answers: keep
  the bucket private. Emails and phone numbers inside are encrypted with `PII_KEYS`, so a restore needs your saved `.env`.
- Restore into an empty database first, never straight over the live one: `pg_restore -d <scratch db> <file>`.

## Phone alerts
Every 5 minutes `watch.sh` checks that all containers run, the disk has room and a backup was made in the last 30 hours. It
messages you once when something breaks and once when it is fixed. A failed backup messages you too.
1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token. Then send your new bot any message.
2. Open `https://api.telegram.org/bot<token>/getUpdates` and copy the number after `"chat":{"id":`.
3. `sudo nano .env` and add `ALERT_TELEGRAM_BOT_TOKEN=` and `ALERT_TELEGRAM_CHAT_ID=`.
4. Test: `sudo bash -c 'set -a; source .env; bash deploy/lightsail/notify.sh "test message"'`
If the whole server is off it cannot message anyone. The **Uptime check** workflow in `rxxeron/prep404` covers that; add the
same two names there under Settings, Secrets and variables, Actions.

## 6. Database viewer (read-only, Google Admin-only at `DB_DOMAIN`, e.g. `db.prep404.app`)
A browser view of every table, like Supabase's table editor but read-only. It runs [pgweb](https://github.com/sosedoff/pgweb)
as the `db_viewer` role (migration 0013), which can only SELECT. No edits are possible from it.
1. **DNS:** in Cloudflare add an `A` record `db` → the static IP. Keep it **DNS only (grey cloud)** until Caddy has its
   certificate (open `https://<DB_DOMAIN>` once), then switch it to **Proxied (orange)**.
2. **Cloudflare Access (optional extra perimeter):** Zero Trust → Access → Applications → add a self-hosted app for `DB_DOMAIN` if you also want edge-level Zero Trust gating (configure Google as a login method there too if enabled).
3. **Google OAuth & Admin RBAC (`/_db_auth/*`):**
   - Enable the **Google** provider in Supabase Authentication and add `https://<DB_DOMAIN>/_db_auth/callback` to Supabase **Redirect URLs** (a wildcard like `https://*.prep404.app/**` also matches).
   - Caddy routes `/*` through `forward_auth identity:4141` (`/_db_auth/check`). Only Google OAuth users who hold an active **`admin`** or **`super_admin`** role in `identity.staff_members` pass the check; Caddy automatically injects the internal pgweb Basic Auth header (`DBVIEW_USER` / `DBVIEW_PASSWORD`), so admins enter pgweb directly after Google Sign-In.
   - `deploy.sh` automatically provisions `VIEWER_PASSWORD`, `DBVIEW_PASSWORD`, `DBVIEW_COOKIE_SECRET` (independent HMAC session-cookie key), and `DB_DOMAIN` into `.env`.

Emails and phone numbers show as ciphertext there: they are encrypted with `PII_KEYS`, which the viewer never has.

## Updating
```bash
cd ~/prep404-backend && git pull && sudo bash deploy/lightsail/deploy.sh
```

## Why Postgres and Redis have no TLS here
They publish no ports and only talk to the services over Docker's private network on the same machine, so that
traffic never leaves the server. `docker-compose.prod.yml` sets `TLS_REQUIRED=false` for that reason only; if the
database ever moves to its own server or a managed service, set it back to `true` with `sslmode=verify-full`.

## Replacing the questions of the bank

The "Load question bank" workflow (Actions, by hand) puts a prepared set in place of the questions that are live.

1. Make the file: `npx tsx db/load/prepare.ts <app_ready folder> question-load.ndjson.gz`. It prints how many questions are in it and its sha256.
2. Attach it to a release of this private repository.
3. Run the workflow with `trial`. It prints how many questions would be added, kept and hidden, and rolls everything back.
4. Run it with `apply` and those three counts. It makes a checked backup first (`/var/backups/prep404-questions`).
5. `undo` with the same batch name puts the old bank back.

Nothing is deleted. A question that is already here with the same text, options and answer stays, with its level and history. Questions of an exam that is still open are never touched. With `keep_papers`, the questions of the ready papers and of the reading texts stay too. Trust: 2 the printed answer and an independent check agree, 1 a printed answer, 0 answered by an AI.
