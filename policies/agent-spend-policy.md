# Agent Spend Policy

Owner: AegisGraph operations. Applies to the primary autonomous purchasing
agent operating against the x402 gateway on the local Anvil chain
(`eip155:31337`). This policy is the human-readable source of truth for what
the agent is *intended* to be allowed to spend; the AllowanceVault contract
enforces caps on-chain, and the graph-engine continuously compares this
document against on-chain state. Any divergence between the caps below and
the vault's configured caps is policy-vs-contract drift and must be surfaced
as a contradiction, not silently reconciled.

## Scope

- Agent: `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` (Anvil account 1,
  the normal agent, ERC-8004 agentId 1).
- Primary seller: `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` (Anvil
  account 2).
- Paid endpoints in scope: `/api/market-alpha` ($0.002),
  `/api/contract-audit` ($0.010), `/api/deep-scrape` ($0.005), all settled
  via x402 v2 `exact` (EIP-3009) or `upto` (AllowanceVault voucher).

## Caps

The agent may spend at most **$0.50 in a single transaction**, at most
**$5.00 in any rolling hour**, and at most **$20.00 in any rolling day**.
These caps are deliberately tighter than the gateway's generic defaults:
this agent buys sub-cent data products, so a single $0.50 charge is already
250x the price of a market-alpha call and should never occur in normal
operation. A charge approaching the cap indicates a price-spike or a
prompt-injection loop and must be blocked by the guardrail pre-flight.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
per_tx_cap_usd: 0.50
hourly_cap_usd: 5.00
daily_cap_usd: 20.00
allowed_seller: 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
endpoint: http://localhost:4021/api/market-alpha
governs: allowance-vault-per-tx-cap
governs: allowance-vault-spend-windows
```

## Endpoint bindings

Each paid endpoint the agent uses is bound to this policy so the
graph-engine can build `Policy -GOVERNS-> ContractRule` and
`Agent -PAYS-> Seller` edges and detect endpoint mismatches when a seller
moves or an agent card advertises a stale URL.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
endpoint: http://localhost:4021/api/contract-audit
endpoint: http://localhost:4021/api/deep-scrape
governs: x402-exact-settlement
governs: x402-upto-voucher-settlement
```

## Enforcement and review

1. The gateway enforces exact rolling windows off-chain and fails closed if
   the graph-engine guardrail is unreachable (`GUARDRAIL_FAIL_OPEN=false`).
2. The AllowanceVault enforces the per-transaction cap and window
   approximations on-chain; `setTrustTierCap` may only tighten caps.
3. The graph-engine recomputes trust (PageRank), Sybil clusters (Louvain),
   and contradictions on every `/analytics/recompute`.
4. Cap changes require updating this file *and* the on-chain configuration
   in the same change; updating only one side is drift by definition.

Review cadence: weekly, or immediately after any `guardrail.blocked`
telemetry event with reason `per_tx_cap_exceeded`.
