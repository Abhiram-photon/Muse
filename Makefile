# AegisGraph monorepo Makefile. Ports/env per docs/INTERFACES.md:
# anvil 8545 (chainId 31337), graph-engine 8000, gateway 4021, dashboard 5173.
SHELL := /bin/bash
.ONESHELL:
.DEFAULT_GOAL := help

export CHAIN_ID ?= 31337
export RPC_URL ?= http://127.0.0.1:8545
export GRAPH_ENGINE_URL ?= http://127.0.0.1:8000
export GATEWAY_URL ?= http://127.0.0.1:4021
export ADMIN_TOKEN ?= aegis-dev-admin-token
export TELEMETRY_TOKEN ?= aegis-dev-telemetry-token
# Anvil account 0 public dev key (operator/deployer). Local only, never real.
export OPERATOR_PRIVATE_KEY ?= 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
export POLICIES_DIR ?= $(CURDIR)/policies
export AEGIS_DB_PATH ?= $(CURDIR)/graph-engine/aegisgraph.db
export DATABASE_PATH ?= $(AEGIS_DB_PATH)
export DB_PATH ?= $(AEGIS_DB_PATH)
export DEPLOYMENTS_PATH ?= $(CURDIR)/contracts/deployments/local.json

COMPOSE ?= docker compose
PYTHON ?= python3
# Prefer the graph-engine venv when `make install` has created it.
GRAPH_PY := $(if $(wildcard graph-engine/.venv/bin/python),$(CURDIR)/graph-engine/.venv/bin/python,$(PYTHON))

.PHONY: help install build test test-contracts test-gateway test-graph \
	test-dashboard up down logs ps dev seed demo-reset stress lint clean

help: ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-16s %s\n", $$1, $$2}'

install: ## Install deps: forge (if present), gateway+dashboard npm, graph-engine venv
	@if command -v forge >/dev/null 2>&1; then \
		echo "==> contracts: forge install"; \
		(cd contracts && forge install foundry-rs/forge-std@v1.18.0 --no-git); \
	else \
		echo "==> contracts: forge not found, skipping (install Foundry: https://book.getfoundry.sh/getting-started/installation)"; \
	fi
	@echo "==> gateway: npm ci"
	(cd gateway && if [ -f package-lock.json ]; then npm ci; else npm install; fi)
	@echo "==> dashboard: npm ci"
	(cd dashboard && if [ -f package-lock.json ]; then npm ci; else npm install; fi)
	@echo "==> graph-engine: venv + pip install"
	$(PYTHON) -m venv graph-engine/.venv
	graph-engine/.venv/bin/pip install --upgrade pip
	graph-engine/.venv/bin/pip install -r graph-engine/requirements.txt

build: ## Build contracts, gateway, dashboard; byte-compile graph-engine
	(cd contracts && forge build)
	(cd gateway && npm run build)
	(cd dashboard && npm run build)
	$(GRAPH_PY) -m compileall -q graph-engine/app

test: test-contracts test-graph test-gateway test-dashboard ## Run every layer's test suite

test-contracts: ## forge test (unit + fuzz + invariant)
	(cd contracts && forge test -vvv)

test-gateway: ## gateway vitest suite
	(cd gateway && npm exec vitest run)

test-graph: ## graph-engine pytest suite
	(cd graph-engine && $(GRAPH_PY) -m pytest -q)

test-dashboard: ## dashboard vitest suite
	(cd dashboard && npm exec vitest run)

up: ## Build and start the full stack with docker compose
	$(COMPOSE) up --build

down: ## Stop the docker compose stack (keeps volumes)
	$(COMPOSE) down

logs: ## Tail docker compose logs
	$(COMPOSE) logs -f

ps: ## Show docker compose service status
	$(COMPOSE) ps

# Gateway runs from dist/ (`npm start`); rebuild when dist is missing
# (clean tree) or older than the sources, so `make dev` works after
# `make clean` without a separate manual build step.
gateway/dist/server.js: $(wildcard gateway/src/*.ts) gateway/package.json gateway/tsconfig.json
	(cd gateway && npm run build)

dev: gateway/dist/server.js ## Local non-Docker dev: anvil + deploy/seed + graph-engine + gateway + dashboard (Ctrl-C stops all)
	@command -v anvil >/dev/null 2>&1 || { echo "anvil not found; install Foundry or use 'make up'"; exit 1; }
	@command -v forge >/dev/null 2>&1 || { echo "forge not found; install Foundry or use 'make up'"; exit 1; }
	set -e
	pids=""
	cleanup() { echo; echo "==> stopping dev stack"; kill $$pids 2>/dev/null || true; }
	trap cleanup EXIT INT TERM
	echo "==> anvil :8545 (chainId $(CHAIN_ID))"
	anvil --host 127.0.0.1 --port 8545 --chain-id $(CHAIN_ID) &
	pids="$$pids $$!"
	for i in $$(seq 1 30); do cast block-number --rpc-url $(RPC_URL) >/dev/null 2>&1 && break; sleep 1; done
	cast block-number --rpc-url $(RPC_URL) >/dev/null
	make seed
	if [ -f contracts/deployments/local.json ]; then \
		eval "$$($(PYTHON) -c "import json; d=json.load(open('contracts/deployments/local.json')); print(f\"export MOCK_USDC_ADDRESS={d['mockUsdc']} IDENTITY_REGISTRY_ADDRESS={d['identityRegistry']} REPUTATION_REGISTRY_ADDRESS={d['reputationRegistry']} VALIDATION_REGISTRY_ADDRESS={d['validationRegistry']} ALLOWANCE_VAULT_ADDRESS={d['allowanceVault']}\")")"; \
	fi
	export SETTLEMENT_MODE=$${SETTLEMENT_MODE:-chain}
	echo "==> graph-engine :8000 (POLICIES_DIR=$(POLICIES_DIR))"
	(cd graph-engine && $(GRAPH_PY) -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log) &
	pids="$$pids $$!"
	echo "==> gateway :4021 (SETTLEMENT_MODE=$$SETTLEMENT_MODE)"
	(cd gateway && npm start) &
	pids="$$pids $$!"
	echo "==> dashboard :5173"
	(cd dashboard && npm run dev -- --host 127.0.0.1 --port 5173) &
	pids="$$pids $$!"
	echo "==> AegisGraph dev stack up: dashboard http://localhost:5173 gateway http://localhost:4021 graph http://localhost:8000 anvil http://127.0.0.1:8545"
	wait

seed: ## Deploy + seed contracts on a running Anvil, then ingest policies into graph-engine if it is up
	(cd contracts && forge script script/Deploy.s.sol --rpc-url $(RPC_URL) --broadcast --private-key $(OPERATOR_PRIVATE_KEY))
	(cd contracts && forge script script/Seed.s.sol --rpc-url $(RPC_URL) --broadcast --private-key $(OPERATOR_PRIVATE_KEY))
	@if curl -fsS $(GRAPH_ENGINE_URL)/health >/dev/null 2>&1; then \
		echo "==> ingesting policies from $(POLICIES_DIR)"; \
		curl -fsS -X POST $(GRAPH_ENGINE_URL)/ingest/policies -H 'content-type: application/json' -H "x-admin-token: $${ADMIN_TOKEN:-aegis-dev-admin-token}" -d '{"path":"$(POLICIES_DIR)"}'; echo; \
		curl -fsS -X POST $(GRAPH_ENGINE_URL)/analytics/recompute -H 'content-type: application/json' -H "x-admin-token: $${ADMIN_TOKEN:-aegis-dev-admin-token}" -d '{}'; echo; \
	else \
		echo "==> graph-engine not reachable at $(GRAPH_ENGINE_URL); skipping policy ingest"; \
	fi

demo-reset: ## Reset demo state and boot a clean, ready-to-record stack (see docs/DEMO_SCRIPT.md)
	./scripts/demo-reset.sh

stress: ## Seed 1,000 nodes / 5,000 events into graph-engine and recompute analytics
	curl -fsS -X POST $(GRAPH_ENGINE_URL)/stress/seed \
		-H 'content-type: application/json' -H "x-admin-token: $(ADMIN_TOKEN)" \
		-d '{"nodes":1000,"events":5000,"seed":42}'
	@echo
	curl -fsS -X POST $(GRAPH_ENGINE_URL)/analytics/recompute -H 'content-type: application/json' -H "x-admin-token: $(ADMIN_TOKEN)" -d '{}'
	@echo
	curl -fsS $(GRAPH_ENGINE_URL)/stats
	@echo

lint: ## forge fmt --check, tsc --noEmit (gateway+dashboard), python compile (+ruff if present)
	@if command -v forge >/dev/null 2>&1; then (cd contracts && forge fmt --check src test script); else echo "forge not found, skipping fmt check"; fi
	(cd gateway && npm exec tsc -- --noEmit)
	(cd dashboard && npm exec tsc -- --noEmit)
	$(GRAPH_PY) -m compileall -q graph-engine/app
	@if $(GRAPH_PY) -c 'import ruff' >/dev/null 2>&1 || command -v ruff >/dev/null 2>&1; then \
		ruff check graph-engine/app; \
	else \
		echo "ruff not installed, skipping python lint"; \
	fi

clean: ## Remove build artifacts, caches, and local DBs (keeps node_modules/.venv)
	@if command -v forge >/dev/null 2>&1; then (cd contracts && forge clean); fi
	rm -rf contracts/out contracts/cache contracts/broadcast
	rm -rf gateway/dist dashboard/dist coverage gateway/coverage dashboard/coverage
	rm -f graph-engine/aegisgraph.db graph-engine/aegisgraph.db-journal \
		graph-engine/aegisgraph.db-wal graph-engine/aegisgraph.db-shm
	find graph-engine -name __pycache__ -type d -prune -exec rm -rf {} + 2>/dev/null || true
