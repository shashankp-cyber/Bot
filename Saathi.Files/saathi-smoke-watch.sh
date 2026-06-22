#!/usr/bin/env bash
# Tails recent Saathi activity for the tester driver — coach messages,
# driver_documents (with classifier output), and driver_expenses. Polls
# every 3 seconds, prints only NEW rows since last tick.
#
# Usage: ./scripts/saathi-smoke-watch.sh [phone]
# Default phone: 7676969198 (EMP-Test vishal)

set -euo pipefail

PHONE="${1:-7676969198}"
PG="PGPASSWORD=bfnIJjvivCFkDFHcfyojfCLaNaszPYMg psql -h maglev.proxy.rlwy.net -p 27084 -U postgres -d railway -At -F'|'"

DRIVER_ID=$(eval "$PG -c \"SELECT id FROM drivers WHERE phone_number='$PHONE' LIMIT 1;\"")
if [ -z "$DRIVER_ID" ]; then
  echo "No driver found for phone=$PHONE"
  exit 1
fi
echo "Watching driver_id=$DRIVER_ID phone=$PHONE"
echo "Press Ctrl-C to stop."
echo

# Start at "now" — only show rows created from this point onward.
SINCE=$(date -u +"%Y-%m-%d %H:%M:%S")
echo "Cutoff: $SINCE UTC"
echo "----"

while true; do
  CM=$(eval "$PG -c \"SELECT to_char(created_at,'HH24:MI:SS')||' '||role||' '||COALESCE(LEFT(content,200),'')||' meta='||COALESCE(metadata::text,'-') FROM coach_messages WHERE driver_id='$DRIVER_ID' AND created_at > '$SINCE' ORDER BY created_at;\"" 2>/dev/null || true)
  DD=$(eval "$PG -c \"SELECT to_char(created_at,'HH24:MI:SS')||' DOC type='||document_type||' status='||COALESCE(status,'-')||' ai='||COALESCE(LEFT(ai_extracted_data::text,200),'-') FROM driver_documents WHERE driver_id='$DRIVER_ID' AND created_at > '$SINCE' ORDER BY created_at;\"" 2>/dev/null || true)
  DE=$(eval "$PG -c \"SELECT to_char(created_at,'HH24:MI:SS')||' EXPENSE bucket='||bucket||' sub='||COALESCE(subcategory,'-')||' amt='||amount||' src='||COALESCE(source_channel,'-') FROM driver_expenses WHERE driver_id='$DRIVER_ID' AND created_at > '$SINCE' ORDER BY created_at;\"" 2>/dev/null || true)

  if [ -n "$CM" ]; then echo "$CM"; fi
  if [ -n "$DD" ]; then echo "$DD"; fi
  if [ -n "$DE" ]; then echo "$DE"; fi

  if [ -n "$CM$DD$DE" ]; then
    SINCE=$(date -u +"%Y-%m-%d %H:%M:%S")
  fi
  sleep 3
done
