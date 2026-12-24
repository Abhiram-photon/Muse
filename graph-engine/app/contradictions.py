"""Contradiction detection: the 4 kinds from docs/INTERFACES.md.

Each finding carries expected/actual dicts and a human-readable diff string.
Re-scans deduplicate via a stable dedupe key (kind + involved nodes), so
scanning twice never creates duplicates; a finding that reappears after
resolution is reopened.
"""

from __future__ import annotations

import time
from typing import Any

from .db import GraphStore

CAP_FIELDS = ("perTxCapAtomic", "hourlyCapAtomic", "dailyCapAtomic")
VAULT_FIELDS = {
    "perTxCapAtomic": "vaultPerTxCapAtomic",
    "hourlyCapAtomic": "vaultHourlyCapAtomic",
    "dailyCapAtomic": "vaultDailyCapAtomic",
}


def _fmt_atomic(v: Any) -> str:
    try:
        return f"{int(v)} atomic (${int(v) / 1_000_000:.6f})"
    except (TypeError, ValueError):
        return str(v)


def reputation_avg(props: dict[str, Any]) -> float | None:
    count = props.get("reputationCount")
    summary = props.get("reputationSummaryValue")
    if not count or summary is None:
        return None
    decimals = int(props.get("reputationDecimals", 0))
    return float((float(summary) / float(count)) / (10.0**decimals))


def is_high_reputation(props: dict[str, Any]) -> bool:
    avg = reputation_avg(props)
    if avg is None:
        return False
    # Feedback values are either 0..100 or 0..5 depending on tag convention.
    return avg >= 80 or (4.0 <= avg <= 5.0)


def scan_contradictions(
    store: GraphStore, now: float | None = None
) -> list[dict[str, Any]]:
    now = now if now is not None else time.time()
    nodes = store.all_nodes()
    by_id = {n["id"]: n for n in nodes}
    edges = store.list_edges()
    findings: list[dict[str, Any]] = []

    def record(
        kind: str,
        severity: str,
        title: str,
        expected: Any,
        actual: Any,
        diff: str,
        node_ids: list[str],
    ) -> dict[str, Any]:
        dedupe = f"{kind}:{'|'.join(sorted(node_ids))}"
        c = store.upsert_contradiction(
            kind, severity, title, expected, actual, diff, node_ids, dedupe, ts=now
        )
        # Mirror as a graph node so the dashboard can render it.
        cid = f"contradiction:{c['id']}"
        store.upsert_node(
            cid,
            "Contradiction",
            title,
            {"kind": kind, "severity": severity, "status": "open"},
            ts=now,
        )
        for nid in node_ids:
            if nid in by_id:
                store.upsert_edge(cid, nid, "CONTRADICTS", 1.0, {"kind": kind}, ts=now)
        findings.append(c)
        return c

    for node in nodes:
        props = node.get("props") or {}

        # 1. Policy-vs-contract drift: policy caps vs ingested vault caps.
        if node["type"] == "Agent":
            drift = {}
            for cap, vault_cap in VAULT_FIELDS.items():
                policy_val, vault_val = props.get(cap), props.get(vault_cap)
                if (
                    policy_val is not None
                    and vault_val is not None
                    and int(policy_val) != int(vault_val)
                ):
                    drift[cap] = (int(policy_val), int(vault_val))
            if drift:
                expected = {k: v[0] for k, v in drift.items()}
                actual = {VAULT_FIELDS[k]: v[1] for k, v in drift.items()}
                lines = [
                    f"- {k}: policy {_fmt_atomic(p)} vs vault "
                    f"{_fmt_atomic(v)} ({'vault looser' if v > p else 'vault tighter'})"
                    for k, (p, v) in drift.items()
                ]
                record(
                    "policy_contract_drift",
                    "high",
                    f"Policy caps drift from vault caps for {node['id']}",
                    expected,
                    actual,
                    "Policy caps do not match on-chain AllowanceVault caps:\n"
                    + "\n".join(lines),
                    [node["id"]],
                )

            # 2. Agent-card endpoint mismatch vs live/policy endpoints.
            card_eps = set(props.get("cardEndpoints") or [])
            live_eps = set(props.get("liveEndpoints") or [])
            policy_eps = set(props.get("policyEndpoints") or [])
            reference = live_eps or policy_eps
            if card_eps and reference and card_eps != reference:
                stale = sorted(card_eps - reference)
                missing = sorted(reference - card_eps)
                record(
                    "endpoint_mismatch",
                    "high",
                    f"Agent-card endpoint mismatch for {node['id']}",
                    {"endpoints": sorted(reference)},
                    {"endpoints": sorted(card_eps)},
                    "Agent card endpoints differ from "
                    + ("live" if live_eps else "policy")
                    + " endpoints:\n"
                    + "".join(f"- stale (card only): {u}\n" for u in stale)
                    + "".join(f"- missing from card: {u}\n" for u in missing),
                    [node["id"]],
                )

            # 4. Reputation-vs-behavior: glowing feedback + sybil/velocity.
            if is_high_reputation(props):
                trust = store.get_trust(node["id"]) or {}
                velocity_1h = store.event_count(
                    node["id"].split(":", 1)[-1], now - 3600
                )
                sybil = bool(trust.get("sybil"))
                velocity_anomaly = velocity_1h > 50
                if sybil or velocity_anomaly:
                    avg = reputation_avg(props)
                    record(
                        "reputation_behavior",
                        "critical",
                        f"High reputation but anomalous behavior for {node['id']}",
                        {
                            "reputationAvg": avg,
                            "reputationCount": props.get("reputationCount"),
                        },
                        {
                            "sybil": sybil,
                            "cluster": trust.get("cluster"),
                            "eventsLastHour": velocity_1h,
                            "trust": trust.get("trust"),
                        },
                        f"Feedback average {avg:.2f} over "
                        f"{props.get('reputationCount')} reviews, but "
                        + (
                            "agent sits in a flagged Sybil cluster"
                            if sybil
                            else f"{velocity_1h} events in the last hour"
                        )
                        + f" (trust={trust.get('trust')}).",
                        [node["id"]],
                    )

        # 3a. Orphaned references recorded at ingest time.
        orphan_refs = [r for r in (props.get("orphanRefs") or []) if r not in by_id]
        if orphan_refs:
            record(
                "orphaned_reference",
                "medium",
                f"Orphaned references from {node['id']}",
                {"referencesResolve": True},
                {"missingReferences": orphan_refs},
                "References point at nodes that do not exist:\n"
                + "\n".join(f"- {r}" for r in orphan_refs),
                [node["id"]],
            )
        for ref in props.get("references") or []:
            if ref not in by_id and ref not in orphan_refs:
                record(
                    "orphaned_reference",
                    "medium",
                    f"Orphaned reference {ref} from {node['id']}",
                    {"referencesResolve": True},
                    {"missingReferences": [ref]},
                    f"Reference {ref} does not exist in the graph.",
                    [node["id"]],
                )

    # 3b. Detached endpoint/voucher nodes (no inbound edge at all).
    inbound = {e["target"] for e in edges}
    for node in nodes:
        if node["type"] in ("Endpoint", "Voucher") and node["id"] not in inbound:
            record(
                "orphaned_reference",
                "medium",
                f"Detached {node['type'].lower()} {node['id']}",
                {"inboundEdges": ">=1"},
                {"inboundEdges": 0},
                f"{node['type']} node {node['id']} is not referenced by any "
                f"agent or policy.",
                [node["id"]],
            )

    return findings
