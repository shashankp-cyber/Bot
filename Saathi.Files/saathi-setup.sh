#!/usr/bin/env bash
# ============================================================
# Saathi (Chalak-sathi) — Meta WhatsApp Cloud API setup script
# ============================================================
# One-time bootstrap for the +91 72044 55926 number on Meta Cloud API.
#
# What this does:
#   1. /register the phone number with Cloud API + sets the 2-step PIN
#   2. (optional) sends a test text message to a number you specify
#   3. (optional) lists message templates currently approved for the WABA
#
# Re-running /register on an already-registered number is safe — Meta returns
# success={true} idempotently as long as the PIN matches the existing one.
#
# Usage:
#   ./scripts/saathi-setup.sh register
#   ./scripts/saathi-setup.sh test-send 919999999999
#   ./scripts/saathi-setup.sh list-templates
#   ./scripts/saathi-setup.sh phone-info
# ============================================================
set -euo pipefail

# Resolve repo root and load .env (which is gitignored and holds real creds).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ ! -f "$REPO_ROOT/.env" ]]; then
  echo "ERROR: $REPO_ROOT/.env not found" >&2
  exit 1
fi

# Export only the META_* and SAATHI_* keys so we don't pollute the shell with
# everything else from .env. Use a temp file (more portable than process subst).
ENV_TMP="$(mktemp)"
trap 'rm -f "$ENV_TMP"' EXIT
grep -E '^(META_WHATSAPP_|SAATHI_)' "$REPO_ROOT/.env" > "$ENV_TMP"
set -a
# shellcheck disable=SC1090
source "$ENV_TMP"
set +a

: "${META_WHATSAPP_GRAPH_VERSION:?missing in .env}"
: "${META_WHATSAPP_PHONE_NUMBER_ID:?missing in .env}"
: "${META_WHATSAPP_WABA_ID:?missing in .env}"
: "${META_WHATSAPP_SYSTEM_USER_TOKEN:?missing in .env}"

GRAPH="https://graph.facebook.com/${META_WHATSAPP_GRAPH_VERSION}"
AUTH="Authorization: Bearer ${META_WHATSAPP_SYSTEM_USER_TOKEN}"

cmd="${1:-help}"

case "$cmd" in
  register)
    : "${META_WHATSAPP_TWO_STEP_PIN:?missing in .env — pick a 6-digit PIN}"
    echo "→ Registering ${META_WHATSAPP_PHONE_NUMBER_ID} with Cloud API..."
    curl -sS -X POST "${GRAPH}/${META_WHATSAPP_PHONE_NUMBER_ID}/register" \
      -H "$AUTH" \
      -H "Content-Type: application/json" \
      -d "{\"messaging_product\":\"whatsapp\",\"pin\":\"${META_WHATSAPP_TWO_STEP_PIN}\"}" \
      | tee /tmp/saathi-register.json
    echo
    echo "Expected: {\"success\": true}"
    ;;

  test-send)
    to="${2:-}"
    if [[ -z "$to" ]]; then
      echo "Usage: $0 test-send <E164-no-plus>   e.g. 919999999999" >&2
      exit 1
    fi
    echo "→ Sending free-form text to $to ..."
    # Free-form text only works inside the 24h customer-service window.
    # For a brand-new number with no inbound traffic, this will fail with
    # error code 131047 ("re-engagement"). In that case use a template instead.
    curl -sS -X POST "${GRAPH}/${META_WHATSAPP_PHONE_NUMBER_ID}/messages" \
      -H "$AUTH" \
      -H "Content-Type: application/json" \
      -d "{\"messaging_product\":\"whatsapp\",\"to\":\"${to}\",\"type\":\"text\",\"text\":{\"body\":\"Namaste! Saathi here — test ping. Reply anything to open the 24h window.\"}}" \
      | tee /tmp/saathi-test-send.json
    echo
    ;;

  test-template)
    # Use this for the very first message to a new contact. `hello_world` is
    # Meta's pre-approved demo template, available on every WABA.
    to="${2:-}"
    if [[ -z "$to" ]]; then
      echo "Usage: $0 test-template <E164-no-plus>" >&2
      exit 1
    fi
    echo "→ Sending hello_world template to $to ..."
    curl -sS -X POST "${GRAPH}/${META_WHATSAPP_PHONE_NUMBER_ID}/messages" \
      -H "$AUTH" \
      -H "Content-Type: application/json" \
      -d "{\"messaging_product\":\"whatsapp\",\"to\":\"${to}\",\"type\":\"template\",\"template\":{\"name\":\"hello_world\",\"language\":{\"code\":\"en_US\"}}}" \
      | tee /tmp/saathi-test-template.json
    echo
    ;;

  list-templates)
    echo "→ Listing message templates for WABA ${META_WHATSAPP_WABA_ID} ..."
    curl -sS "${GRAPH}/${META_WHATSAPP_WABA_ID}/message_templates?fields=name,status,language,category&limit=50" \
      -H "$AUTH" | tee /tmp/saathi-templates.json
    echo
    ;;

  submit-templates)
    # Submit ALL templates from scripts/saathi-templates.json to Meta for approval.
    # Idempotent-ish: Meta will reject duplicates with error 100/2388023, which we
    # log and skip. Use update-template to modify an existing one.
    SPEC="${2:-scripts/saathi-templates.json}"
    if [ ! -f "$SPEC" ]; then
      echo "Spec file not found: $SPEC" >&2; exit 1
    fi
    if ! command -v jq >/dev/null; then
      echo "jq is required (brew install jq)" >&2; exit 1
    fi
    echo "→ Submitting templates from $SPEC to WABA ${META_WHATSAPP_WABA_ID}"
    count=$(jq 'length' "$SPEC")
    for i in $(seq 0 $((count - 1))); do
      tpl=$(jq ".[$i]" "$SPEC")
      name=$(echo "$tpl" | jq -r '.name')
      lang=$(echo "$tpl" | jq -r '.language')
      echo
      echo "  [$((i+1))/$count] $name ($lang) ..."
      resp=$(curl -sS -X POST "${GRAPH}/${META_WHATSAPP_WABA_ID}/message_templates" \
        -H "$AUTH" \
        -H "Content-Type: application/json" \
        -d "$tpl")
      echo "    $resp"
    done
    echo
    echo "Done. Run '$0 list-templates' in 1-3 hours to see approval status."
    ;;

  delete-template)
    # Delete a template by name (deletes ALL languages of that name).
    name="$2"
    if [ -z "$name" ]; then
      echo "Usage: $0 delete-template <name>" >&2; exit 1
    fi
    echo "→ Deleting template '$name' from WABA ${META_WHATSAPP_WABA_ID} ..."
    curl -sS -X DELETE "${GRAPH}/${META_WHATSAPP_WABA_ID}/message_templates?name=${name}" \
      -H "$AUTH" | tee /tmp/saathi-delete-template.json
    echo
    ;;

  phone-info)
    echo "→ Phone number metadata ..."
    curl -sS "${GRAPH}/${META_WHATSAPP_PHONE_NUMBER_ID}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,name_status,messaging_limit_tier,platform_type" \
      -H "$AUTH" | tee /tmp/saathi-phone.json
    echo
    ;;

  set-webhook)
    # Configure App-level webhook callback URL + verify token + fields via Graph API
    # (so you don't have to hunt through the Meta UI). Uses an app access token
    # of the form {APP_ID}|{APP_SECRET}.
    : "${META_WHATSAPP_APP_ID:?missing in .env}"
    : "${META_WHATSAPP_APP_SECRET:?missing in .env}"
    : "${META_WHATSAPP_VERIFY_TOKEN:?missing in .env}"
    CALLBACK_URL="${2:-https://staging.chalak.app/api/webhooks/meta}"
    APP_ACCESS_TOKEN="${META_WHATSAPP_APP_ID}|${META_WHATSAPP_APP_SECRET}"
    echo "→ Setting webhook callback URL on App ${META_WHATSAPP_APP_ID}"
    echo "  callback_url = ${CALLBACK_URL}"
    curl -sS -X POST "${GRAPH}/${META_WHATSAPP_APP_ID}/subscriptions" \
      -d "object=whatsapp_business_account" \
      -d "callback_url=${CALLBACK_URL}" \
      --data-urlencode "verify_token=${META_WHATSAPP_VERIFY_TOKEN}" \
      -d "fields=messages,message_template_status_update,message_template_quality_update,phone_number_quality_update,account_alerts,account_update,security" \
      -d "include_values=true" \
      -d "access_token=${APP_ACCESS_TOKEN}" \
      | tee /tmp/saathi-set-webhook.json
    echo
    echo "Expected: {\"success\": true}"
    ;;

  show-webhook)
    : "${META_WHATSAPP_APP_ID:?missing in .env}"
    : "${META_WHATSAPP_APP_SECRET:?missing in .env}"
    APP_ACCESS_TOKEN="${META_WHATSAPP_APP_ID}|${META_WHATSAPP_APP_SECRET}"
    echo "→ Current webhook subscriptions for App ${META_WHATSAPP_APP_ID} ..."
    curl -sS "${GRAPH}/${META_WHATSAPP_APP_ID}/subscriptions?access_token=${APP_ACCESS_TOKEN}" \
      | tee /tmp/saathi-show-webhook.json
    echo
    ;;

  subscribe-app)
    # Subscribes our App to receive webhooks from this WABA. Required once after
    # webhook URL is configured; without it, no inbound events fire for this WABA.
    echo "→ Subscribing app to WABA ${META_WHATSAPP_WABA_ID} ..."
    curl -sS -X POST "${GRAPH}/${META_WHATSAPP_WABA_ID}/subscribed_apps" \
      -H "$AUTH" | tee /tmp/saathi-subscribe.json
    echo
    ;;

  help|*)
    cat <<USAGE
Saathi setup helper (Meta Cloud API)

Commands:
  register                       Register phone with Cloud API + set 2-step PIN
  test-send <E164>               Send free-form text (only works in 24h window)
  test-template <E164>           Send hello_world template (works cold)
  list-templates                 List templates approved for the WABA
  submit-templates [spec.json]   Submit all templates from spec to WABA for approval
  delete-template <name>         Delete a template (all languages) by name
  phone-info                     Show phone-number metadata + name_status
  set-webhook [URL]              Set App webhook callback URL + verify token (no UI!)
  show-webhook                   Show current App webhook subscription
  subscribe-app                  Subscribe our app to WABA webhook events

Suggested first-run order (no UI needed):
  1. ./scripts/saathi-setup.sh register
  2. ./scripts/saathi-setup.sh set-webhook        # uses staging.chalak.app by default
  3. ./scripts/saathi-setup.sh subscribe-app
  4. ./scripts/saathi-setup.sh show-webhook       # confirm it stuck
USAGE
    ;;
esac
