#!/usr/bin/env bash
# Saathi E2E Webhook Simulator
# ============================
# POSTs realistic Meta Cloud webhook payloads at the local server, signed
# with the same HMAC the real Meta API uses. Use this to exercise the full
# loop (driver row creation -> language detection -> AI reply -> DB inserts)
# without touching Meta's UI or waiting for verification.
#
# Usage:
#   ./scripts/saathi-e2e.sh verify              # GET handshake
#   ./scripts/saathi-e2e.sh text "Hello" +91...
#   ./scripts/saathi-e2e.sh text "नमस्ते" +91...   # Hindi
#   ./scripts/saathi-e2e.sh text "ನಮಸ್ಕಾರ" +91... # Kannada
#   ./scripts/saathi-e2e.sh audio +91...         # Voice note (mediaId stub)
#   ./scripts/saathi-e2e.sh status +91...        # Delivery status
#   ./scripts/saathi-e2e.sh command "/export" +91...
#
# Reads from .env:
#   META_WHATSAPP_VERIFY_TOKEN, META_WHATSAPP_APP_SECRET,
#   META_WHATSAPP_PHONE_NUMBER_ID
#
# BASE_URL defaults to http://localhost:5000 (override via env BASE_URL=...)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f .env ]]; then
  echo "ERROR: .env not found in $ROOT_DIR" >&2
  exit 1
fi

# Load .env (only the keys we need)
get_env() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }

VERIFY_TOKEN="$(get_env META_WHATSAPP_VERIFY_TOKEN)"
APP_SECRET="$(get_env META_WHATSAPP_APP_SECRET)"
PHONE_NUMBER_ID="$(get_env META_WHATSAPP_PHONE_NUMBER_ID)"
BASE_URL="${BASE_URL:-http://localhost:5000}"
WEBHOOK_PATH="/api/webhooks/meta"

if [[ -z "$VERIFY_TOKEN" || -z "$APP_SECRET" || -z "$PHONE_NUMBER_ID" ]]; then
  echo "ERROR: missing META_WHATSAPP_* in .env" >&2
  exit 1
fi

cmd="${1:-help}"
shift || true

# ---------------------------------------------------------------
# Sign + POST helper
# ---------------------------------------------------------------
post_signed() {
  local payload="$1"
  local sig
  sig=$(printf '%s' "$payload" | openssl dgst -sha256 -hmac "$APP_SECRET" -hex | awk '{print $2}')
  echo "→ POST ${BASE_URL}${WEBHOOK_PATH}"
  echo "  X-Hub-Signature-256: sha256=${sig}"
  echo "  Body: $(echo "$payload" | head -c 200)..."
  echo ""
  curl -sS -X POST "${BASE_URL}${WEBHOOK_PATH}" \
    -H "Content-Type: application/json" \
    -H "X-Hub-Signature-256: sha256=${sig}" \
    --data-raw "$payload"
  echo ""
}

# Build a Meta-shaped inbound text payload
build_text_payload() {
  local from="$1" body="$2" wamid="$3"
  cat <<EOF
{"object":"whatsapp_business_account","entry":[{"id":"WABA_ID","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"$from","phone_number_id":"$PHONE_NUMBER_ID"},"contacts":[{"profile":{"name":"E2E Tester"},"wa_id":"$from"}],"messages":[{"from":"$from","id":"$wamid","timestamp":"$(date +%s)","text":{"body":$(printf '%s' "$body" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')},"type":"text"}]}}]}]}
EOF
}

build_audio_payload() {
  local from="$1" wamid="$2" mediaId="$3"
  cat <<EOF
{"object":"whatsapp_business_account","entry":[{"id":"WABA_ID","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"$from","phone_number_id":"$PHONE_NUMBER_ID"},"contacts":[{"profile":{"name":"E2E Tester"},"wa_id":"$from"}],"messages":[{"from":"$from","id":"$wamid","timestamp":"$(date +%s)","type":"audio","audio":{"id":"$mediaId","mime_type":"audio/ogg; codecs=opus"}}]}}]}]}
EOF
}

build_status_payload() {
  local from="$1" wamid="$2" status="$3"
  cat <<EOF
{"object":"whatsapp_business_account","entry":[{"id":"WABA_ID","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"$from","phone_number_id":"$PHONE_NUMBER_ID"},"statuses":[{"id":"$wamid","status":"$status","timestamp":"$(date +%s)","recipient_id":"$from"}]}}]}]}
EOF
}

# ---------------------------------------------------------------
# Commands
# ---------------------------------------------------------------
case "$cmd" in
  verify)
    challenge="e2e_$(date +%s)"
    echo "→ GET ${BASE_URL}${WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=***&hub.challenge=${challenge}"
    resp=$(curl -sS "${BASE_URL}${WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=${challenge}")
    if [[ "$resp" == "$challenge" ]]; then
      echo "✅ Handshake OK ($resp)"
    else
      echo "❌ Handshake FAILED — got: $resp"; exit 1
    fi
    ;;
  text)
    body="${1:-Hello bhai}"; from="${2:-919999999001}"
    wamid="wamid.E2E_$(date +%s%N)"
    post_signed "$(build_text_payload "$from" "$body" "$wamid")"
    ;;
  command)
    cmd_text="${1:-/export}"; from="${2:-919999999001}"
    wamid="wamid.E2E_$(date +%s%N)"
    post_signed "$(build_text_payload "$from" "$cmd_text" "$wamid")"
    ;;
  audio)
    from="${1:-919999999001}"
    wamid="wamid.E2E_$(date +%s%N)"
    mediaId="${2:-FAKE_MEDIA_$(date +%s)}"
    post_signed "$(build_audio_payload "$from" "$wamid" "$mediaId")"
    ;;
  status)
    from="${1:-919999999001}"; status="${2:-delivered}"; wamid="${3:-wamid.PREVIOUSLY_SENT}"
    post_signed "$(build_status_payload "$from" "$wamid" "$status")"
    ;;
  bad-sig)
    # Negative test — bad signature must be rejected
    from="${1:-919999999001}"; body="${2:-bad sig test}"
    wamid="wamid.E2E_$(date +%s%N)"
    payload=$(build_text_payload "$from" "$body" "$wamid")
    echo "→ POST with WRONG signature (should be dropped silently)"
    curl -sS -X POST "${BASE_URL}${WEBHOOK_PATH}" \
      -H "Content-Type: application/json" \
      -H "X-Hub-Signature-256: sha256=deadbeef" \
      --data-raw "$payload"
    echo ""
    ;;
  smoke)
    echo "=== 1. Verify handshake ==="
    "$0" verify
    echo ""
    echo "=== 2. English text from new driver ==="
    "$0" text "Hello Saathi, this is Ashish" "+919999999991"
    sleep 1
    echo ""
    echo "=== 3. Hindi text from new driver ==="
    "$0" text "नमस्ते भाई, आज 200km चला" "+919999999992"
    sleep 1
    echo ""
    echo "=== 4. Kannada text from new driver ==="
    "$0" text "ನಮಸ್ಕಾರ ಭಾಯಿ, ಇಂದು ಚೆನ್ನಾಗಿತ್ತು" "+919999999993"
    sleep 1
    echo ""
    echo "=== 5. Status callback ==="
    "$0" status "+919999999991" delivered
    sleep 1
    echo ""
    echo "=== 6. Bad signature (must be rejected) ==="
    "$0" bad-sig "+919999999991" "tampered"
    echo ""
    echo "✅ Smoke complete. Check server logs and DB:"
    echo "   psql \$DATABASE_URL -c \"SELECT id,phone_number,preferred_language,whatsapp_only,status FROM drivers WHERE phone_number LIKE '+91999999999%';\""
    echo "   psql \$DATABASE_URL -c \"SELECT role,type,LEFT(content,60),source,created_at FROM coach_messages ORDER BY created_at DESC LIMIT 12;\""
    ;;
  help|*)
    grep '^#' "$0" | head -30
    ;;
esac
