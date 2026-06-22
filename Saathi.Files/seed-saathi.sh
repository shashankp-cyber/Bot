#!/usr/bin/env bash
# Seeds the Saathi pseudo-org + meta_cloud whatsapp_org_configs row.
# Re-run-safe (idempotent via ON CONFLICT / NOT EXISTS).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

ENV_TMP="$(mktemp)"
trap 'rm -f "$ENV_TMP"' EXIT
grep -E '^(DATABASE_URL=|META_WHATSAPP_)' "$REPO_ROOT/.env" > "$ENV_TMP"
set -a
# shellcheck disable=SC1090
source "$ENV_TMP"
set +a

: "${DATABASE_URL:?missing in .env}"
: "${META_WHATSAPP_PHONE_NUMBER_ID:?}"
: "${META_WHATSAPP_WABA_ID:?}"
: "${META_WHATSAPP_SYSTEM_USER_TOKEN:?}"
: "${META_WHATSAPP_APP_SECRET:?}"
: "${META_WHATSAPP_VERIFY_TOKEN:?}"

echo "→ Seeding Saathi org on $(echo "$DATABASE_URL" | sed -E 's|://[^/]+@|://<redacted>@|')"
psql "$DATABASE_URL" \
  -v "meta_phone_id=$(printf "'%s'" "$META_WHATSAPP_PHONE_NUMBER_ID")" \
  -v "meta_waba_id=$(printf "'%s'" "$META_WHATSAPP_WABA_ID")" \
  -v "meta_token=$(printf "'%s'" "$META_WHATSAPP_SYSTEM_USER_TOKEN")" \
  -v "meta_app_secret=$(printf "'%s'" "$META_WHATSAPP_APP_SECRET")" \
  -v "meta_verify_token=$(printf "'%s'" "$META_WHATSAPP_VERIFY_TOKEN")" \
  -f "$REPO_ROOT/migrations/0020_seed_saathi_org.sql"
