"""Remediation planning and application (self-heal).

Plans are pure functions of a contradiction. Apply always performs the local
graph mutation; on-chain actions (freezeAgent / setTrustTierCap /
setSellerDenied on AllowanceVault) are sent via JSON-RPC eth_sendTransaction
from the operator account when RPC_URL and the vault address (env, or the
DEPLOYMENTS_PATH JSON fallback) are configured.

Resolution honesty: a contradiction is marked resolved only when the local
mutation and every applicable on-chain action succeed, or when on-chain is
not configured / not applicable. If an applicable on-chain action fails,
the contradiction stays open (retryable) and the result status is
"partial" (some on-chain actions landed) or "failed" (none did).
"""

from __future__ import annotations

import hmac
import os
from typing import Any

from fastapi import Header, HTTPException

from .db import GraphStore
from .ingest import (
    ChainClient,
    ChainUnavailable,
    agent_id,
    endpoint_id,
    norm_addr,
    resolve_contract_address,
    seller_id,
)

OPERATOR_DEFAULT = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"  # Anvil acct0


def admin_token() -> str:
    return os.environ.get("ADMIN_TOKEN", "aegis-dev-admin-token")


async def require_admin(x_admin_token: str | None = Header(None)) -> None:
    if not x_admin_token or not hmac.compare_digest(x_admin_token, admin_token()):
        raise HTTPException(status_code=401, detail="invalid or missing x-admin-token")


def _agent_addr(node_id: str) -> str | None:
    if node_id.startswith(("agent:", "seller:")):
        return node_id.split(":", 1)[1]
    return None


def build_plan(store: GraphStore, contradiction: dict[str, Any]) -> dict[str, Any]:
    kind = contradiction["kind"]
    node_ids = contradiction["nodeIds"]
    expected, actual = contradiction["expected"], contradiction["actual"]
    actions: list[dict[str, Any]] = []

    if kind == "policy_contract_drift":
        target = node_ids[0]
        params = {
            k: expected[k]
            for k in ("perTxCapAtomic", "hourlyCapAtomic", "dailyCapAtomic")
            if k in expected
        }
        node = store.get_node(target) or {"props": {}}
        for k in ("perTxCapAtomic", "hourlyCapAtomic", "dailyCapAtomic"):
            params.setdefault(k, node["props"].get(k))
        actions.append(
            {
                "type": "tighten_cap",
                "target": target,
                "params": params,
                "diff": "setTrustTierCap("
                + ", ".join(f"{k}={params.get(k)}" for k in params)
                + ") to match policy caps",
            }
        )
    elif kind == "endpoint_mismatch":
        target = node_ids[0]
        endpoints = expected.get("endpoints", [])
        actions.append(
            {
                "type": "update_endpoint",
                "target": target,
                "params": {"endpoints": endpoints},
                "diff": f"agent-card endpoints {actual.get('endpoints')} -> {endpoints}",
            }
        )
    elif kind == "orphaned_reference":
        for target in node_ids:
            actions.append(
                {
                    "type": "remove_orphan",
                    "target": target,
                    "params": {
                        "missingReferences": actual.get("missingReferences", [])
                    },
                    "diff": f"remove orphaned node/references at {target}",
                }
            )
    elif kind == "reputation_behavior":
        for target in node_ids:
            if target.startswith("seller:"):
                actions.append(
                    {
                        "type": "quarantine_seller",
                        "target": target,
                        "params": {},
                        "diff": f"quarantine seller {target} (denied + flagged)",
                    }
                )
            else:
                actions.append(
                    {
                        "type": "freeze_agent",
                        "target": target,
                        "params": {},
                        "diff": f"freeze agent {target} pending review",
                    }
                )
    else:
        actions.append(
            {
                "type": "freeze_agent",
                "target": node_ids[0] if node_ids else "",
                "params": {},
                "diff": f"freeze for unknown kind {kind}",
            }
        )

    return {
        "contradictionId": contradiction["id"],
        "actions": actions,
        "diff": "\n".join(a["diff"] for a in actions),
    }


def _apply_local(store: GraphStore, action: dict[str, Any]) -> dict[str, Any]:
    type_, target, params = action["type"], action["target"], action.get("params", {})
    node = store.get_node(target)
    if node is None:
        return {
            **action,
            "appliedLocally": False,
            "localError": f"target not found: {target}",
        }
    if type_ == "tighten_cap":
        props = {}
        for cap, vault_cap in (
            ("perTxCapAtomic", "vaultPerTxCapAtomic"),
            ("hourlyCapAtomic", "vaultHourlyCapAtomic"),
            ("dailyCapAtomic", "vaultDailyCapAtomic"),
        ):
            if params.get(cap) is not None:
                props[cap] = int(params[cap])
                props[vault_cap] = int(params[cap])  # local mirror of vault
        store.upsert_node(target, node["type"], node["label"], props)
    elif type_ == "quarantine_seller" and node:
        store.upsert_node(
            target, node["type"], node["label"], {"quarantined": True, "denied": True}
        )
    elif type_ == "freeze_agent" and node:
        store.upsert_node(target, node["type"], node["label"], {"frozen": True})
    elif type_ == "update_endpoint" and node:
        endpoints = params.get("endpoints", [])
        old = set(node["props"].get("cardEndpoints") or [])
        # Targeted replace of endpoint lists, preserving other props.
        merged = {
            **node["props"],
            "cardEndpoints": endpoints,
            "liveEndpoints": endpoints,
        }
        store.upsert_node(target, node["type"], node["label"], merged, merge=False)
        for url in old - set(endpoints):
            store.delete_edge(target, endpoint_id(url), "EXPOSES")
        for url in endpoints:
            eid = endpoint_id(url)
            store.upsert_node(eid, "Endpoint", url, {"url": url, "source": "live"})
            store.upsert_edge(target, eid, "EXPOSES", 1.0, {"source": "live"})
    elif type_ == "remove_orphan" and node:
        if node["type"] in ("Endpoint", "Voucher"):
            store.delete_node(target)
        else:
            merged = {**node["props"], "orphanRefs": [], "references": []}
            store.upsert_node(target, node["type"], node["label"], merged, merge=False)
    else:
        return {
            **action,
            "appliedLocally": False,
            "localError": f"unsupported local action: {type_}",
        }
    return {**action, "appliedLocally": True}


ONCHAIN_ACTION_TYPES = (
    "freeze_agent",
    "unfreeze_agent",
    "tighten_cap",
    "quarantine_seller",
)


def _onchain_applicable(action: dict[str, Any]) -> bool:
    """True when this action has an AllowanceVault counterpart."""
    return (
        action["type"] in ONCHAIN_ACTION_TYPES
        and _agent_addr(action["target"]) is not None
    )


def _vault_address() -> str:
    """Vault from ALLOWANCE_VAULT_ADDRESS, else DEPLOYMENTS_PATH JSON
    (compose passes the zero address when the env var is unset)."""
    return resolve_contract_address("ALLOWANCE_VAULT_ADDRESS")


def _apply_onchain(
    action: dict[str, Any], store: GraphStore, client: ChainClient
) -> tuple[list[str], str | None]:
    """Send the on-chain counterpart of an action.

    Returns (tx_hashes, error). tx_hashes holds *every* transaction sent
    (quarantine sends one setSellerDenied per paying agent). error is set
    only when on-chain was configured and applicable but a call failed —
    hashes sent before the failure are still returned. ([], None) means
    not configured or not applicable (off-chain-only action).
    """
    if not _onchain_applicable(action):
        return [], None  # update_endpoint / remove_orphan are off-chain only
    vault = _vault_address()
    if not vault or not client.configured():
        return [], None
    operator = os.environ.get("OPERATOR_ADDRESS", OPERATOR_DEFAULT)
    type_, target, params = action["type"], action["target"], action.get("params", {})
    addr = _agent_addr(target)
    tx_hashes: list[str] = []

    def submit(signature: str, types: list[str], values: list[Any]) -> None:
        # Keep the hash even when the subsequent receipt fails: it identifies
        # the transaction that needs operator investigation/retry handling.
        tx_hash = client.send_transaction(operator, vault, signature, types, values)
        tx_hashes.append(tx_hash)
        client.wait_for_transaction(tx_hash)

    try:
        if type_ == "freeze_agent":
            submit("freezeAgent(address)", ["address"], [addr])
        elif type_ == "unfreeze_agent":
            submit("unfreezeAgent(address)", ["address"], [addr])
        elif type_ == "tighten_cap":
            node = store.get_node(target) or {"props": {}}
            caps = [
                int(params.get(k) or node["props"].get(k) or 0)
                for k in ("perTxCapAtomic", "hourlyCapAtomic", "dailyCapAtomic")
            ]
            submit(
                "setTrustTierCap(address,uint256,uint256,uint256)",
                ["address", "uint256", "uint256", "uint256"],
                [addr, *caps],
            )
        elif type_ == "quarantine_seller":
            # setSellerDenied is per-agent; deny for every agent paying
            # this seller, keeping every tx hash. edges_for returns
            # (inbound, outbound); paying agents are inbound sources.
            inbound, _outbound = store.edges_for(target)
            agents = [e["source"] for e in inbound if e["source"].startswith("agent:")]
            for a in agents or [agent_id(operator)]:
                submit(
                    "setSellerDenied(address,address,bool)",
                    ["address", "address", "bool"],
                    [_agent_addr(a), addr, True],
                )
    except ChainUnavailable as exc:
        return tx_hashes, str(exc)
    return tx_hashes, None


def apply_plan(
    store: GraphStore, contradiction: dict[str, Any], client: ChainClient | None = None
) -> dict[str, Any]:
    plan = build_plan(store, contradiction)
    client = client or ChainClient()
    applied, tx_hashes, errors = [], [], []
    onchain_attempted = 0
    onchain_succeeded = 0
    for action in plan["actions"]:
        local = _apply_local(store, action)
        applied.append(local)
        if not local["appliedLocally"]:
            errors.append(local.get("localError", "local remediation failed"))
            # Do not send an on-chain counterpart when the local target was
            # absent or the action was unsupported; otherwise the chain and
            # graph can diverge even further.
            continue
        hashes, error = _apply_onchain(action, store, client)
        tx_hashes.extend(hashes)
        if _onchain_applicable(action) and _vault_address() and client.configured():
            onchain_attempted += 1
            if error is None:
                onchain_succeeded += 1
        if error:
            errors.append(error)
    if errors:
        # Applicable on-chain work failed: do NOT resolve. The local
        # mutation stands, the contradiction stays open so apply can be
        # retried (the API only rejects re-applying resolved ones), and
        # status says how far on-chain got.
        # A hash proves submission, not success.  Only a confirmed receipt
        # counts toward a partial result; a lone reverted/pending transaction
        # is a failed remediation even though its hash is retained above.
        status = "partial" if onchain_succeeded else "failed"
        store.set_contradiction_status(contradiction["id"], "open")
        mirror = store.get_node(f"contradiction:{contradiction['id']}")
        if mirror:
            store.upsert_node(
                mirror["id"],
                "Contradiction",
                mirror["label"],
                {"status": "open", "remediationStatus": status},
            )
        return {
            "applied": applied,
            "onChain": bool(tx_hashes),
            "txHashes": tx_hashes,
            "status": status,
            "onChainErrors": errors,
            "retryable": True,
        }
    store.set_contradiction_status(contradiction["id"], "resolved")
    # Resolve the mirror node too.
    mirror = store.get_node(f"contradiction:{contradiction['id']}")
    if mirror:
        store.upsert_node(
            mirror["id"], "Contradiction", mirror["label"], {"status": "resolved"}
        )
    return {
        "applied": applied,
        "onChain": bool(tx_hashes),
        "txHashes": tx_hashes,
        "status": "resolved",
        "retryable": False,
    }


def quarantine_seller(
    store: GraphStore, seller_addr: str, client: ChainClient | None = None
) -> dict[str, Any]:
    """Quarantine locally and, when configured, on-chain for every agent
    paying this seller. Returns all tx hashes, not just the last one."""
    sid = seller_id(seller_addr)
    node = store.get_node(sid)
    store.upsert_node(
        sid,
        "Seller",
        node["label"] if node else norm_addr(seller_addr),
        {"quarantined": True, "denied": True},
    )
    tx_hashes, error = _apply_onchain(
        {"type": "quarantine_seller", "target": sid, "params": {}},
        store,
        client or ChainClient(),
    )
    out = {
        "seller": norm_addr(seller_addr),
        "quarantined": True,
        "nodeId": sid,
        "onChain": bool(tx_hashes),
        "txHashes": tx_hashes,
    }
    if error:
        out["onChainErrors"] = [error]
    return out


def freeze_agent(
    store: GraphStore, agent_addr: str, client: ChainClient | None = None
) -> dict[str, Any]:
    aid = agent_id(agent_addr)
    node = store.get_node(aid)
    store.upsert_node(
        aid, "Agent", node["label"] if node else norm_addr(agent_addr), {"frozen": True}
    )
    tx_hashes, error = _apply_onchain(
        {"type": "freeze_agent", "target": aid, "params": {}},
        store,
        client or ChainClient(),
    )
    on_chain, errors = bool(tx_hashes), [error] if error else []
    out = {
        "agent": norm_addr(agent_addr),
        "frozen": True,
        "nodeId": aid,
        "onChain": on_chain,
        "txHashes": tx_hashes,
    }
    if errors:
        out["onChainErrors"] = errors
    return out


def unfreeze_agent(
    store: GraphStore, agent_addr: str, client: ChainClient | None = None
) -> dict[str, Any]:
    """Reverse freeze_agent locally and, when configured, on-chain."""
    aid = agent_id(agent_addr)
    node = store.get_node(aid)
    store.upsert_node(
        aid,
        "Agent",
        node["label"] if node else norm_addr(agent_addr),
        {"frozen": False},
    )
    tx_hashes, error = _apply_onchain(
        {"type": "unfreeze_agent", "target": aid, "params": {}},
        store,
        client or ChainClient(),
    )
    on_chain, errors = bool(tx_hashes), [error] if error else []
    out = {
        "agent": norm_addr(agent_addr),
        "frozen": False,
        "nodeId": aid,
        "onChain": on_chain,
        "txHashes": tx_hashes,
    }
    if errors:
        out["onChainErrors"] = errors
    return out
