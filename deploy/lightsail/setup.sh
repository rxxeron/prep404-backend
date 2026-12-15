#!/usr/bin/env bash
# One-time server setup for Ubuntu 24.04 on AWS Lightsail. Run ON THE SERVER from the prep404-core-v2 folder:
#   sudo bash deploy/lightsail/setup.sh your-api-domain.com
# Safe to re-run: it never overwrites an existing .env (that would make encrypted data unreadable).
set -euo pipefail
DOMAIN="${1:?usage: sudo bash deploy/lightsail/setup.sh <api-domain>}"
cd "$(dirname "$0")/../.."

echo "== Docker"
if ! command -v docker >/dev/null; then
  apt-get update -q && apt-get install -yq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl --proto '=https' --tlsv1.2 -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -q && apt-get install -yq docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi

echo "== 2 GB swap (headroom for builds and spikes on a 2 GB plan)"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== Automatic security updates"
apt-get install -yq unattended-upgrades >/dev/null

echo "== Secrets (.env, readable only by root)"
if [[ -f .env ]]; then
  echo ".env already exists: kept as is"
else
  b64() { openssl rand -base64 32; }
  hex() { openssl rand -hex 24; }
  umask 077
  cat > .env <<ENV
# Made by setup.sh on $(date -u +%F). BACK THIS FILE UP somewhere safe (password manager).
# Losing PII_KEYS / PII_LOOKUP_KEY means stored emails and phone numbers can never be decrypted.
DOMAIN=$DOMAIN
DB_DOMAIN=db.${DOMAIN#*.}
POSTGRES_PASSWORD=$(hex)
SVC_PASSWORD=$(hex)
VIEWER_PASSWORD=$(hex)
# login for the database viewer at db.$DOMAIN (user: admin)
DBVIEW_PASSWORD=$(hex)
DBVIEW_COOKIE_SECRET=$(hex)
PII_KEYS=k1:$(b64)
PII_LOOKUP_KEY=$(b64)
BILLING_WEBHOOK_SECRET_BKASH=$(hex)
# Fill these from the Supabase dashboard (Project Settings → API / JWT):
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
SUPABASE_JWKS_URL=
SUPABASE_ISSUER=
SUPABASE_JWT_SECRET=
ENV
  echo "created .env: now fill in the SUPABASE_* lines, then run deploy/lightsail/deploy.sh"
fi
