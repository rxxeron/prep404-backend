#!/usr/bin/env bash
# Sends one message to your phone through a Telegram bot:  bash deploy/lightsail/notify.sh "text"
# Needs ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID in .env; without them it only prints the text.
# Exits non-zero when a configured message could not be sent, so the caller can try again.
set -euo pipefail
text="${1:?usage: notify.sh <text>}"
echo "alert: $text"
[[ -n "${ALERT_TELEGRAM_BOT_TOKEN:-}" && -n "${ALERT_TELEGRAM_CHAT_ID:-}" ]] || { echo "phone alerts are not set up (see README, Phone alerts)"; exit 0; }
# the token goes in through stdin, so it never shows in the process list
printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$ALERT_TELEGRAM_BOT_TOKEN" |
  curl --proto '=https' --tlsv1.2 -fsS --max-time 20 --retry 2 -o /dev/null -K - \
    --data-urlencode "chat_id=${ALERT_TELEGRAM_CHAT_ID}" --data-urlencode "text=Prep404: ${text}"
