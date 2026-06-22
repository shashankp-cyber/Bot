#!/usr/bin/env bash
# Simulate a 3-step onboarding conversation against the live webhook.
# Sends 3 inbound messages from a fake driver phone, signing each with
# the WABA App Secret, then queries the DB for resulting state.
#
# Usage:
#   BASE_URL=https://staging.chalak.app \
#   META_WHATSAPP_APP_SECRET=<from-DB> \
#   ./scripts/saathi-onboarding-test.sh +919999999099 hi "Ramesh" "auto bangalore"
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -z "${META_WHATSAPP_APP_SECRET:-}" && -f "$REPO_ROOT/.env" ]]; then
  ENV_TMP="$(mktemp)"; trap 'rm -f "$ENV_TMP"' EXIT
  grep -E '^META_WHATSAPP_' "$REPO_ROOT/.env" > "$ENV_TMP"
  set -a; source "$ENV_TMP"; set +a
fi

: "${META_WHATSAPP_APP_SECRET:?missing — pull from DB whatsapp_org_configs.webhook_secret}"
BASE_URL="${BASE_URL:-http://localhost:3001}"
PHONE="${1:-+919999999099}"
LANG="${2:-hi}"            # hi | kn | en
NAME_REPLY="${3:-Ramesh}"
PROFILE_REPLY="${4:-auto bangalore}"

case "$LANG" in
  hi) GREET="namaste";;
  kn) GREET="ನಮಸ್ಕಾರ";;
  *)  GREET="hi";;
esac

# Strip leading + for Meta's "from" field
FROM="${PHONE#+}"

post_msg() {
  local body="$1" wamid="$2"
  local payload
  payload=$(cat <<EOF
{"object":"whatsapp_business_account","entry":[{"id":"WABA_ID","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"+917204455926","phone_number_id":"1049854721552365"},"contacts":[{"profile":{"name":"Test Driver"},"wa_id":"$FROM"}],"messages":[{"from":"$FROM","id":"$wamid","timestamp":"$(date +%s)","type":"text","text":{"body":$(printf '%s' "$body" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')}}]}}]}]}
EOF
)
  local sig
  sig=$(printf '%s' "$payload" | openssl dgst -sha256 -hmac "$META_WHATSAPP_APP_SECRET" -binary | xxd -p -c 256)
  local resp
  resp=$(curl -sS -X POST "$BASE_URL/api/webhooks/meta" \
    -H "Content-Type: application/json" \
    -H "X-Hub-Signature-256: sha256=$sig" \
    --data-binary "$payload")
  echo "  → $resp"
}

echo "=== Onboarding sim for $PHONE ($LANG) ==="
echo
echo "Turn 1 — driver says: '$GREET'"
post_msg "$GREET" "wamid_t1_$(date +%s)"
sleep 12

echo
echo "Turn 2 — driver replies name: '$NAME_REPLY'"
post_msg "$NAME_REPLY" "wamid_t2_$(date +%s)"
sleep 12

echo
echo "Turn 3 — driver replies profile: '$PROFILE_REPLY'"
post_msg "$PROFILE_REPLY" "wamid_t3_$(date +%s)"
sleep 12

echo
echo "=== Done. Verify with: ==="
cat <<SQL
PGPASSWORD=bfnIJjvivCFkDFHcfyojfCLaNaszPYMg psql -h maglev.proxy.rlwy.net -p 27084 -U postgres -d railway -c "
SELECT id, name, phone_number, preferred_language, status, onboarding_complete
FROM drivers WHERE phone_number = '$PHONE';
SELECT category, content FROM driver_memory
  WHERE driver_id = (SELECT id FROM drivers WHERE phone_number = '$PHONE');
SELECT role, model, LEFT(content,80) FROM coach_messages
  WHERE driver_id = (SELECT id FROM drivers WHERE phone_number = '$PHONE')
  ORDER BY created_at;
"
SQL
