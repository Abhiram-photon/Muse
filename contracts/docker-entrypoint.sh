#!/bin/sh
# AegisGraph contracts entrypoint: start Anvil, wait for it, run Deploy +
# Seed with the operator dev key, publish deployments/local.json to the
# shared volume (/deployments), then keep Anvil running in the foreground.
set -eu

RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
CHAIN_ID="${CHAIN_ID:-31337}"
DEPLOYMENTS_DIR="${DEPLOYMENTS_DIR:-/deployments}"
# Anvil account 0 public dev key (operator/deployer). Local only, never real.
OPERATOR_PRIVATE_KEY="${OPERATOR_PRIVATE_KEY:-0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80}"
export OPERATOR_PRIVATE_KEY

cd /app
mkdir -p "$DEPLOYMENTS_DIR" deployments

echo "[anvil] starting on 0.0.0.0:8545 chainId=${CHAIN_ID}"
anvil --host 0.0.0.0 --port 8545 --chain-id "$CHAIN_ID" &
ANVIL_PID=$!

# Forward termination to Anvil so `docker compose down` stops cleanly.
trap 'kill -TERM "$ANVIL_PID" 2>/dev/null || true; wait "$ANVIL_PID" 2>/dev/null || true; exit 0' TERM INT

echo "[anvil] waiting for RPC at ${RPC_URL}"
attempt=0
until cast block-number --rpc-url "$RPC_URL" >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -gt 60 ]; then
    echo "[anvil] RPC did not come up within 60s" >&2
    kill -TERM "$ANVIL_PID" 2>/dev/null || true
    exit 1
  fi
  # Fail fast if Anvil died during startup.
  if ! kill -0 "$ANVIL_PID" 2>/dev/null; then
    echo "[anvil] process exited during startup" >&2
    exit 1
  fi
  sleep 1
done
echo "[anvil] RPC ready at block $(cast block-number --rpc-url "$RPC_URL")"

echo "[deploy] forge script script/Deploy.s.sol"
forge script script/Deploy.s.sol \
  --rpc-url "$RPC_URL" \
  --broadcast \
  --private-key "$OPERATOR_PRIVATE_KEY"

echo "[seed] forge script script/Seed.s.sol"
forge script script/Seed.s.sol \
  --rpc-url "$RPC_URL" \
  --broadcast \
  --private-key "$OPERATOR_PRIVATE_KEY"

if [ -f deployments/local.json ]; then
  cp deployments/local.json "$DEPLOYMENTS_DIR/local.json"
  echo "[deploy] wrote ${DEPLOYMENTS_DIR}/local.json:"
  cat "$DEPLOYMENTS_DIR/local.json"
else
  echo "[deploy] WARNING: deployments/local.json was not produced by Deploy/Seed" >&2
fi

echo "[anvil] deploy+seed complete; Anvil (pid ${ANVIL_PID}) serving on :8545"
wait "$ANVIL_PID"
