# AegisGraph — X thread

1/9 Agents with wallets fail specifically: retry loops drain funds, poisoned output swaps payTo, sellers spike prices mid-handshake. AegisGraph checks trust, caps, and policy before x402 settles. Local p95 70.0ms at concurrency 10 on a shared VM. [ATTACH: 20s Chaos Panel block recording]

2/9 x402 exact settles one authorization per call. upto escrows once; the agent signs sequential cumulative vouchers and settlement pays only the delta. Sequence +1, cumulative increasing, over-claims revert. [ATTACH: settleVoucher excerpt]

3/9 ERC-8004 feedback is cheap to fake with colluding wallets. Personalized PageRank from verified seeds + Louvain communities flag insular, dense, low-trust clusters as Sybil rings. One verified member no longer shields a ring. [ATTACH: Sybil hulls]

4/9 Policy drift is quiet: Markdown caps spend at $0.50, the vault allows $1.00. The graph engine flags it with a diff; Apply Self-Heal tightens the cap on-chain. Off-chain can only tighten, never raise ceilings. [ATTACH: contradiction diff]

5/9 Dashboard graph: D3 force layout in a Web Worker, Canvas rendering. A fitted 1,092-node headless Chromium run measured 60.00 FPS over 15 seconds with no browser errors; environment-specific, not a universal guarantee. [ATTACH: graph at stress seed]

6/9 Stage 2: /verify locks funds before /settle, so verified payments cannot double-spend between them. Idempotency keys replay stored responses on retry. Session keys scope tools, sellers, calls, spend. [ATTACH: lock metrics]

7/9 Audit find: graph ingest was unauthenticated. Anyone could POST humanVerified=true and forge the trust graph the guardrail reads. Fixed: admin-token auth, path confinement, regression test. Slither found none of it. [ATTACH: SEC-01 row]

8/9 Borderline payments need not be binary. Above $0.50 or below the trust floor, funds pause Held for 1-click human approve/reject, timeout auto-refunds, decisions audit-logged. Plus time-travel graph replay. [ATTACH: Approvals panel]

9/9 Stack: Solidity/Foundry, TypeScript gateway, Python/FastAPI graph engine, React/D3. docker compose up boots Anvil + all services, no API keys. [REPO_URL] Which Chaos Panel attack would you try first?
