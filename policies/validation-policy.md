# Validation & Reputation Policy

Owner: AegisGraph operations. This policy governs how ERC-8004 identity,
reputation, and validation signals feed the guardrail. Trust is computed by
the graph-engine (PageRank over `PAYS`/`ENDORSES` edges, Louvain community
detection for Sybil clusters, risk distance to known-bad nodes); this file
states the thresholds and bindings that computation must honour.

## Identity and reputation bindings

- The primary agent is ERC-8004 agentId 1, wallet
  `0x70997970C51812dc3A010C7d01b50e0d17dc79C8`; its agent card lives at
  `policies/agents/normal-agent.json`.
- Reputation feedback (`ReputationRegistry.giveFeedback`) from an agent's
  own owner/operator is rejected on-chain; the graph-engine additionally
  discounts feedback inside a single Louvain cluster, so a Sybil ring
  endorsing its leader does not raise the leader's effective trust.
- Validation requests (`ValidationRegistry.requestValidation`) must pass
  before a new seller endpoint is added to the allowlist.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
allowed_seller: 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
endpoint: http://localhost:4021/api/contract-audit
governs: validation-registry-check
governs: reputation-feedback-integrity
```

## Legacy seller validation endpoint

Historical validation checks for the legacy seller were performed against
the endpoint below. It is retained in this policy for audit continuity of
pre-migration feedback records.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
endpoint: https://api.legacy-seller.example/v1
governs: validation-registry-check
```

## Orphaned rule reference

Feedback scoring historically depended on an external oracle rule. The
reference below is kept so historical graph snapshots remain interpretable.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
governs: legacy-reputation-oracle-v1
```

## Thresholds

- A seller whose trust score falls below the guardrail threshold, or whose
  risk distance to a denied node is 1 hop, is blocked even if allowlisted.
- A `reputation_behavior` contradiction (high reputation, hostile observed
  behaviour — e.g. a Sybil leader with inflated feedback) triggers the
  incident-response runbook, not a threshold tweak.
- Endpoint bindings in agent cards must match live gateway endpoints
  (`http://localhost:4021/api/...`); a card or policy naming an endpoint
  that no live service exposes is an `endpoint_mismatch` contradiction.
- `governs` references must resolve to a real contract rule slug; a
  reference to a rule that does not exist is an `orphaned_reference`
  contradiction and the remediation is `remove_orphan`.

```aegis-policy
agent: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
per_tx_cap_usd: 0.50
hourly_cap_usd: 5.00
daily_cap_usd: 20.00
denied_seller: 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
governs: reputation-feedback-integrity
governs: seller-denylist
```
