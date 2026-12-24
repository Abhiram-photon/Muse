# Seller Allowlist Policy

Owner: AegisGraph operations. The agent may only pay sellers on this
allowlist. Payment to any other `payTo` address — however the request was
induced (direct call, MCP tool, or prompt injection) — must be blocked by
the gateway guardrail and recorded as a `guardrail.blocked` telemetry event.

## Allowlisted sellers

### Primary data seller

`0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` (Anvil account 2) operates the
gateway's paid APIs (`market-alpha`, `contract-audit`, `deep-scrape`) and is
the normal counterparty for the primary agent.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
allowed_seller: 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
endpoint: http://localhost:4021/api/market-alpha
endpoint: http://localhost:4021/api/contract-audit
endpoint: http://localhost:4021/api/deep-scrape
governs: seller-allowlist
```

### Legacy overflow seller

`0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` (Anvil account 4) was onboarded
as an overflow `payTo` for deep-scrape batch jobs during the legacy
migration and remains listed here pending decommissioning sign-off. Its
per-transaction ceiling is the same $0.50 as the primary agent policy.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
allowed_seller: 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
per_tx_cap_usd: 0.50
hourly_cap_usd: 5.00
daily_cap_usd: 20.00
governs: seller-allowlist
```

## Explicitly denied sellers

The rogue agent wallet `0x90F79bf6EB2c4f870365E785982E1f101E93b906`
(Anvil account 3) is never a legitimate payee for the primary agent. It is
denied here and in the incident-response runbook; a payment attempt to it is
treated as evidence of injection or key compromise.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
denied_seller: 0x90F79bf6EB2c4f870365E785982E1f101E93b906
governs: seller-denylist
```

## Change process

Adding a seller requires: (1) an ERC-8004 agent card under
`policies/agents/`, (2) `AllowanceVault.setSellerAllowed(agent, seller,
true)` by the operator, and (3) an entry in this file — all in one change.
Removing a seller requires the mirror operations plus
`setSellerDenied(agent, seller, true)` so in-flight vouchers cannot settle.
The graph-engine flags any seller that is simultaneously allowed and denied
across policy files, and any on-chain allowlist entry with no policy entry.
