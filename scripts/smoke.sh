#!/usr/bin/env bash
# AegisGraph end-to-end smoke test against a running local stack.
# Prereqs: anvil :8545 (contracts deployed+seeded), graph-engine :8000,
# gateway :4021 (chain mode). See README "Local development".
set -euo pipefail
GW="${GATEWAY_URL:-http://127.0.0.1:4021}"
GE="${GRAPH_ENGINE_URL:-http://127.0.0.1:8000}"
ADMIN="${ADMIN_TOKEN:-aegis-dev-admin-token}"

echo "== health"
curl -sf "$GE/health"; echo
curl -sf "$GW/health"; echo
echo "== ingest policies + chain state"
curl -sf -X POST "$GE/ingest/policies" -H 'content-type: application/json' \
  -H "x-admin-token: $ADMIN" -d '{}'; echo
curl -sf -X POST "$GE/ingest/chain" -H 'content-type: application/json' \
  -H "x-admin-token: $ADMIN" -d '{}'; echo
echo "== open contradictions"
curl -sf "$GE/contradictions?status=open" | head -c 600; echo
echo "== chaos scenarios (normal must allow 3/3; rogues must block)"
for s in normal rogue-injection price-spike rogue-loop sybil-ring; do
  echo "-- $s"
  curl -sf -X POST "$GW/chaos/$s" -H "x-admin-token: $ADMIN" \
    -H 'content-type: application/json' -d '{}' \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print({k:d.get(k) for k in ("scenario","attempts","allowed","blocked","blocksByReason")})'
done
echo "== metrics"
curl -sf "$GW/metrics" | grep -E '^aegis_(settle|verify)_total' || true
curl -sf "$GE/metrics" | grep -E '^aegis_(nodes|open_contradictions|sybil_clusters)' | head -5
echo "== stage2: timeline + approvals + session keys + lock metrics"
curl -sf "$GE/timeline/range" | python3 -c 'import sys,json; d=json.load(sys.stdin); assert d["timelineEntries"]>0, d; print("timeline", d)'
curl -sf "$GW/admin/approvals" -H "x-admin-token: $ADMIN" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("approvals pending", d.get("pending"))'
curl -sf "$GW/admin/session-keys" -H "x-admin-token: $ADMIN" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("session keys", len(d.get("sessions",[])))'
curl -sf "$GW/metrics" | grep -E '^aegis_locks_total' | head -4
curl -sf "$GE/metrics" | grep -E '^aegis_timeline_requests_total' | head -4
echo "smoke OK"
