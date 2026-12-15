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

## 5. Backups
- Lightsail console → instance → **Snapshots → Enable automatic snapshots** (whole disk, daily).
- Database dumps every night: `sudo crontab -e` and add
  `15 3 * * * bash /home/ubuntu/prep404-backend/deploy/lightsail/backup.sh`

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
