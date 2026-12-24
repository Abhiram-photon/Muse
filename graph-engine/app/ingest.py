"""Ingestion: policy markdown, agent cards, events, and chain state.

Policy format (docs/INTERFACES.md): ```aegis-policy fenced blocks of
`key: value` lines, e.g. agent/per_tx_cap_usd/hourly_cap_usd/daily_cap_usd/
allowed_seller/denied_seller/endpoint/governs. Repeated keys collect.
Agent cards: JSON with agentId, name, wallet, endpoints[], registry.

Chain reads use raw JSON-RPC eth_call with hand-encoded calldata and a
minimal ABI decoder (uint256/uint64/bool/address/string). When RPC or
contract addresses are unconfigured/unreachable the caller gets a
ChainUnavailable error (HTTP 503 upstream) — data is never fabricated.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

import httpx

from .db import GraphStore

# ---------------------------------------------------------------------------
# Keccak-256 (Ethereum variant, pad 0x01 — not NIST SHA3) for selectors.
# ---------------------------------------------------------------------------
_RC = [
    0x0000000000000001,
    0x0000000000008082,
    0x800000000000808A,
    0x8000000080008000,
    0x000000000000808B,
    0x0000000080000001,
    0x8000000080008081,
    0x8000000000008009,
    0x000000000000008A,
    0x0000000000000088,
    0x0000000080008009,
    0x000000008000000A,
    0x000000008000808B,
    0x800000000000008B,
    0x8000000000008089,
    0x8000000000008003,
    0x8000000000008002,
    0x8000000000000080,
    0x000000000000800A,
    0x800000008000000A,
    0x8000000080008081,
    0x8000000000008080,
    0x0000000080000001,
    0x8000000080008008,
]
_RHO = [
    0,
    1,
    62,
    28,
    27,
    36,
    44,
    6,
    55,
    20,
    3,
    10,
    43,
    25,
    39,
    41,
    45,
    15,
    21,
    8,
    18,
    2,
    61,
    56,
    14,
    27,
    20,
    47,
    5,
    21,
    30,
    32,
    40,
    49,
    39,
    29,
    51,
    33,
    13,
    12,
    11,
    14,
    24,
    35,
    56,
    8,
    25,
    34,
    57,
    30,
    43,
    26,
    37,
    38,
    59,
    20,
    5,
    1,
    36,
    44,
    47,
    50,
    22,
    11,
    2,
    15,
    60,
    34,
    49,
    48,
]
# _RHO above is indexed [x + 5*y] flattened from the Keccak spec table;
# regenerate programmatically to avoid transcription errors:
_RHO = [0] * 25
_x, _y = 1, 0
for _t in range(24):
    _RHO[_x + 5 * _y] = ((_t + 1) * (_t + 2) // 2) % 64
    _x, _y = _y, (2 * _x + 3 * _y) % 5
_MASK = (1 << 64) - 1


def _rol(v: int, n: int) -> int:
    return ((v << n) | (v >> (64 - n))) & _MASK if n else v


def _keccak_f(state: list[int]) -> None:
    for rc in _RC:
        c = [
            state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]
            for x in range(5)
        ]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        for x in range(5):
            for y in range(5):
                state[x + 5 * y] ^= d[x]
        b = [0] * 25
        for x in range(5):
            for y in range(5):
                b[y + 5 * ((2 * x + 3 * y) % 5)] = _rol(
                    state[x + 5 * y], _RHO[x + 5 * y]
                )
        for x in range(5):
            for y in range(5):
                state[x + 5 * y] = b[x + 5 * y] ^ (
                    (~b[(x + 1) % 5 + 5 * y] & _MASK) & b[(x + 2) % 5 + 5 * y]
                )
        state[0] ^= rc


def keccak256(data: bytes) -> bytes:
    rate = 136  # 1088-bit rate for 256-bit output
    state = [0] * 25
    padded = bytearray(data)
    padded.append(0x01)
    while len(padded) % rate != rate - 1:
        padded.append(0x00)
    padded.append(0x80)
    for off in range(0, len(padded), rate):
        block = padded[off : off + rate]
        for i in range(rate // 8):
            state[i] ^= int.from_bytes(block[i * 8 : (i + 1) * 8], "little")
        _keccak_f(state)
    out = b""
    while len(out) < 32:
        for i in range(rate // 8):
            out += state[i].to_bytes(8, "little")
        if len(out) < 32:
            _keccak_f(state)
    return out[:32]


def selector(signature: str) -> bytes:
    return keccak256(signature.encode())[:4]


# ---------------------------------------------------------------------------
# Minimal ABI encode/decode
# ---------------------------------------------------------------------------
_DYNAMIC_TYPES = ("string", "address[]")


def _abi_encode_static(t: str, v: Any) -> bytes:
    if t == "address":
        return int(str(v), 16).to_bytes(32, "big")
    if t in ("uint256", "uint64", "uint8", "int128"):
        return (int(v) % (1 << 256)).to_bytes(32, "big")
    if t == "bool":
        return (1 if v else 0).to_bytes(32, "big")
    if t == "bytes32":
        raw = bytes.fromhex(str(v).removeprefix("0x"))
        return raw.ljust(32, b"\x00")[:32]
    raise ValueError(f"unsupported ABI type {t}")


def _abi_encode_dynamic(t: str, v: Any) -> bytes:
    """Tail encoding for dynamic types (length word + padded payload)."""
    if t == "string":
        raw = str(v).encode("utf-8")
        return len(raw).to_bytes(32, "big") + raw.ljust(
            ((len(raw) + 31) // 32) * 32, b"\x00"
        )
    if t == "address[]":
        items = list(v)
        return len(items).to_bytes(32, "big") + b"".join(
            _abi_encode_static("address", item) for item in items
        )
    raise ValueError(f"unsupported ABI type {t}")


def abi_encode(types: list[str], values: list[Any]) -> bytes:
    """ABI head/tail encoding. Dynamic types (string, address[]) get an
    offset word in the head and their payload in the tail — this is what
    makes e.g. getSummary(uint256,address[],string,string) encodable."""
    head_size = 32 * len(types)
    head, tail = b"", b""
    for t, v in zip(types, values):
        if t in _DYNAMIC_TYPES:
            head += (head_size + len(tail)).to_bytes(32, "big")
            tail += _abi_encode_dynamic(t, v)
        else:
            head += _abi_encode_static(t, v)
    return head + tail


def abi_decode(types: list[str], data: bytes) -> list[Any]:
    values: list[Any] = []
    for i, t in enumerate(types):
        word = data[i * 32 : (i + 1) * 32]
        if len(word) < 32:
            raise ValueError("ABI response too short")
        if t == "address":
            values.append("0x" + word[-20:].hex())
        elif t == "bool":
            values.append(int.from_bytes(word, "big") != 0)
        elif t == "string":
            offset = int.from_bytes(word, "big")
            length = int.from_bytes(data[offset : offset + 32], "big")
            values.append(
                data[offset + 32 : offset + 32 + length].decode("utf-8", "replace")
            )
        elif t == "bytes32":
            values.append("0x" + word.hex())
        elif t == "int128":
            v = int.from_bytes(word, "big")
            values.append(v - (1 << 256) if v >= (1 << 255) else v)
        else:  # uint*
            values.append(int.from_bytes(word, "big"))
    return values


def encode_call(signature: str, types: list[str], values: list[Any]) -> str:
    return "0x" + (selector(signature) + abi_encode(types, values)).hex()


class ChainUnavailable(Exception):
    pass


class ChainClient:
    """JSON-RPC client for Anvil. Raises ChainUnavailable, never fakes."""

    def __init__(self, rpc_url: str | None = None) -> None:
        self.rpc_url = rpc_url or os.environ.get("RPC_URL", "")
        self._id = 0

    def configured(self) -> bool:
        return bool(self.rpc_url)

    def call_rpc(self, method: str, params: list[Any]) -> Any:
        if not self.rpc_url:
            raise ChainUnavailable("RPC_URL is not configured")
        self._id += 1
        try:
            # trust_env=False: RPC is a local Anvil; proxy env must not hijack it.
            resp = httpx.post(
                self.rpc_url,
                timeout=5.0,
                trust_env=False,
                json={
                    "jsonrpc": "2.0",
                    "id": self._id,
                    "method": method,
                    "params": params,
                },
            )
            resp.raise_for_status()
            body = resp.json()
        except Exception as exc:
            raise ChainUnavailable("RPC unreachable") from exc
        if "error" in body:
            raise ChainUnavailable(f"RPC error calling {method}")
        return body.get("result")

    def eth_call(
        self,
        to: str,
        signature: str,
        types: list[str],
        values: list[Any],
        return_types: list[str],
    ) -> list[Any]:
        data = encode_call(signature, types, values)
        result = self.call_rpc("eth_call", [{"to": to, "data": data}, "latest"])
        if not result or result == "0x":
            raise ChainUnavailable(f"empty eth_call result for {signature} on {to}")
        return abi_decode(return_types, bytes.fromhex(result.removeprefix("0x")))

    def send_transaction(
        self,
        from_addr: str,
        to: str,
        signature: str,
        types: list[str],
        values: list[Any],
    ) -> str:
        data = encode_call(signature, types, values)
        tx_hash = self.call_rpc(
            "eth_sendTransaction", [{"from": from_addr, "to": to, "data": data}]
        )
        if not isinstance(tx_hash, str) or not tx_hash:
            raise ChainUnavailable("eth_sendTransaction returned no hash")
        return tx_hash

    def wait_for_transaction(self, tx_hash: str) -> None:
        """Wait until a submitted transaction has a successful receipt.

        ``eth_sendTransaction`` only proves submission.  Remediation must not
        resolve a contradiction while the transaction is still pending or has
        reverted.  The timeout is deliberately bounded so a stuck RPC cannot
        hold an admin request forever.
        """
        try:
            timeout = float(os.environ.get("RPC_RECEIPT_TIMEOUT_SECONDS", "30"))
            interval = max(
                0.01, float(os.environ.get("RPC_RECEIPT_POLL_SECONDS", "0.2"))
            )
        except ValueError:
            timeout, interval = 30.0, 0.2
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            receipt = self.call_rpc("eth_getTransactionReceipt", [tx_hash])
            if receipt is not None:
                if receipt.get("status") != "0x1":
                    raise ChainUnavailable(
                        f"transaction {tx_hash} reverted or has no successful status"
                    )
                return
            if time.monotonic() >= deadline:
                raise ChainUnavailable(
                    f"timed out waiting for transaction {tx_hash} receipt"
                )
            time.sleep(min(interval, max(0.0, deadline - time.monotonic())))


# ---------------------------------------------------------------------------
# Id helpers (INTERFACES.md formats)
# ---------------------------------------------------------------------------
_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")


def norm_addr(addr: str) -> str:
    return str(addr).strip().lower()


def agent_id(addr: str) -> str:
    return f"agent:{norm_addr(addr)}"


def seller_id(addr: str) -> str:
    return f"seller:{norm_addr(addr)}"


# ---------------------------------------------------------------------------
# Contract address resolution (env first, deployments file fallback)
# ---------------------------------------------------------------------------
ZERO_ADDRESS = "0x" + "0" * 40

# Env var -> key in the deployments JSON written by contracts/script/
# Deploy.s.sol ({"chainId":31337,"mockUsdc":"0x...","identityRegistry":...}).
# docker-compose passes *_ADDRESS as the zero address when unset and mounts
# the deployments file at DEPLOYMENTS_PATH, so an empty/zero env value must
# fall back to that file instead of reading as "unconfigured".
DEPLOYMENT_ADDRESS_KEYS = {
    "MOCK_USDC_ADDRESS": "mockUsdc",
    "IDENTITY_REGISTRY_ADDRESS": "identityRegistry",
    "REPUTATION_REGISTRY_ADDRESS": "reputationRegistry",
    "VALIDATION_REGISTRY_ADDRESS": "validationRegistry",
    "ALLOWANCE_VAULT_ADDRESS": "allowanceVault",
}


def _usable_address(value: Any) -> str:
    """Normalized address, or '' when empty/zero/malformed."""
    text = str(value or "").strip()
    if not _ADDR.match(text) or text.lower() == ZERO_ADDRESS:
        return ""
    return text.lower()


def load_deployments(path: str | None = None) -> dict[str, Any]:
    """Deployments JSON at DEPLOYMENTS_PATH ({} when unset/missing/invalid).

    Read on every call, not cached at import: in compose the file is
    written by the deploy step and may appear after this process starts.
    """
    deployments_path = path or os.environ.get("DEPLOYMENTS_PATH", "").strip()
    if not deployments_path:
        return {}
    try:
        data = json.loads(Path(deployments_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_contract_address(
    env_key: str, deployments: dict[str, Any] | None = None
) -> str:
    """Address for an *_ADDRESS env var, falling back to DEPLOYMENTS_PATH
    JSON when the env value is empty, the zero address, or malformed."""
    env_value = _usable_address(os.environ.get(env_key, ""))
    if env_value:
        return env_value
    json_key = DEPLOYMENT_ADDRESS_KEYS.get(env_key)
    if not json_key:
        return ""
    if deployments is None:
        deployments = load_deployments()
    return _usable_address(deployments.get(json_key))


def contract_addresses() -> dict[str, str]:
    """All known contract addresses keyed by env var name ('' = unset)."""
    deployments = load_deployments()
    return {
        env_key: resolve_contract_address(env_key, deployments)
        for env_key in DEPLOYMENT_ADDRESS_KEYS
    }


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[:80] or hashlib.sha256(text.encode()).hexdigest()[:12]


def endpoint_id(url: str) -> str:
    return f"endpoint:{slugify(re.sub(r'^https?://', '', url))}"


def usd_to_atomic(value: str) -> int:
    result = round(float(value) * 1_000_000)
    if result < 0:
        raise ValueError("negative cap")
    return result


# ---------------------------------------------------------------------------
# Policy markdown parsing
# ---------------------------------------------------------------------------
_FENCE = re.compile(r"```aegis-policy\s*\n(.*?)```", re.DOTALL)


def parse_policy_blocks(markdown: str) -> list[dict[str, list[str]]]:
    """Parse every ```aegis-policy block into {key: [values...]}."""
    blocks = []
    for match in _FENCE.finditer(markdown):
        block: dict[str, list[str]] = {}
        for line in match.group(1).splitlines():
            line = line.strip()
            if not line or line.startswith("#") or ":" not in line:
                continue
            key, _, value = line.partition(":")
            block.setdefault(key.strip().lower(), []).append(value.strip())
        if block:
            blocks.append(block)
    return blocks


def _first(block: dict[str, Any], key: str) -> str | None:
    vals = block.get(key)
    return vals[0] if vals else None


def ingest_policy_block(
    store: GraphStore, slug: str, title: str, block: dict[str, list[str]]
) -> dict[str, Any]:
    counts = {"policies": 0, "agents": 0, "sellers": 0, "endpoints": 0, "rules": 0}
    policy_node = f"policy:{slug}"
    policy_props: dict[str, Any] = {"raw": {k: v for k, v in block.items()}}
    agent_addr = _first(block, "agent")
    aid = agent_id(agent_addr) if agent_addr and _ADDR.match(agent_addr) else None

    agent_props: dict[str, Any] = {}
    for key, prop in (
        ("per_tx_cap_usd", "perTxCapAtomic"),
        ("hourly_cap_usd", "hourlyCapAtomic"),
        ("daily_cap_usd", "dailyCapAtomic"),
    ):
        raw = _first(block, key)
        if raw is not None:
            try:
                agent_props[prop] = usd_to_atomic(raw)
                policy_props[prop] = agent_props[prop]
            except ValueError:
                pass
    for key, prop in (
        ("per_tx_cap_atomic", "perTxCapAtomic"),
        ("hourly_cap_atomic", "hourlyCapAtomic"),
        ("daily_cap_atomic", "dailyCapAtomic"),
    ):
        raw = _first(block, key)
        if raw is not None:
            try:
                value = int(raw)
            except ValueError:
                continue
            if value < 0:
                continue
            agent_props[prop] = value
            policy_props[prop] = value
    verified = (_first(block, "verified") or "").lower() in ("true", "yes", "1")
    if verified:
        agent_props["verified"] = True
    name = _first(block, "name")
    if name:
        agent_props["name"] = name

    endpoints = block.get("endpoint", [])
    if endpoints:
        agent_props["policyEndpoints"] = endpoints
    orphan_refs = []
    for key in ("references", "depends_on", "rule_ref", "ref"):
        orphan_refs.extend(block.get(key, []))

    store.upsert_node(policy_node, "Policy", title or slug, policy_props)
    counts["policies"] += 1

    if aid and agent_addr:
        store.upsert_node(aid, "Agent", name or agent_addr, agent_props)
        counts["agents"] += 1
        store.upsert_edge(policy_node, aid, "GOVERNS", 1.0, {})

    for rule_slug in block.get("governs", []):
        rid = rule_slug if ":" in rule_slug else f"rule:{slugify(rule_slug)}"
        store.upsert_node(
            rid,
            "ContractRule",
            rule_slug,
            {
                k: policy_props[k]
                for k in ("perTxCapAtomic", "hourlyCapAtomic", "dailyCapAtomic")
                if k in policy_props
            },
        )
        counts["rules"] += 1
        store.upsert_edge(policy_node, rid, "GOVERNS", 1.0, {})
        if aid:
            store.upsert_edge(rid, aid, "GOVERNS", 1.0, {})

    for key, denied in (
        ("allowed_seller", False),
        ("denied_seller", True),
        ("seller", False),
    ):
        for addr in block.get(key, []):
            if not _ADDR.match(addr):
                orphan_refs.append(addr)
                continue
            sid = seller_id(addr)
            store.upsert_node(sid, "Seller", addr, {"denied": True} if denied else {})
            counts["sellers"] += 1
            if aid:
                store.upsert_edge(
                    aid,
                    sid,
                    "PAYS",
                    0.01 if denied else 1.0,
                    {"denied": denied, "allowed": not denied},
                )

    for url in endpoints:
        eid = endpoint_id(url)
        store.upsert_node(eid, "Endpoint", url, {"url": url, "source": "policy"})
        counts["endpoints"] += 1
        if aid:
            store.upsert_edge(aid, eid, "EXPOSES", 1.0, {"source": "policy"})

    # Explicit references: link when the target exists, else record the
    # dangling reference on the policy node for the orphan detector.
    dangling = []
    for ref in orphan_refs:
        if store.get_node(ref):
            store.upsert_edge(policy_node, ref, "DEPENDS_ON", 1.0, {})
        else:
            dangling.append(ref)
    if dangling:
        store.upsert_node(
            policy_node, "Policy", title or slug, {"orphanRefs": dangling}
        )
    return counts


def ingest_agent_card(
    store: GraphStore, card: dict[str, Any], ts: float | None = None
) -> dict[str, Any]:
    wallet = card.get("wallet") or card.get("address") or card.get("agentWallet")
    counts = {"agents": 0, "endpoints": 0}
    if not wallet or not _ADDR.match(str(wallet)):
        return counts
    aid = agent_id(str(wallet))
    endpoints: list[str] = []
    for ep in (card.get("endpoints", []) or [])[:20]:
        url = ep.get("url") if isinstance(ep, dict) else str(ep)
        if isinstance(url, str) and len(url) <= 2048:
            endpoints.append(url)
    props: dict[str, Any] = {
        "name": card.get("name"),
        "agentId": card.get("agentId"),
        "registry": card.get("registry"),
        "cardEndpoints": endpoints,
    }
    if card.get("verified") is not None:
        props["verified"] = bool(card["verified"])
    props = {k: v for k, v in props.items() if v is not None}
    store.upsert_node(aid, "Agent", str(card.get("name") or wallet), props, ts=ts)
    counts["agents"] += 1
    for url in endpoints:
        eid = endpoint_id(url)
        store.upsert_node(
            eid, "Endpoint", url, {"url": url, "source": "agent-card"}, ts=ts
        )
        store.upsert_edge(aid, eid, "EXPOSES", 1.0, {"source": "agent-card"}, ts=ts)
        counts["endpoints"] += 1
    return counts


def ingest_policies_dir(store: GraphStore, path: str) -> dict[str, Any]:
    root = Path(path)
    if not root.exists():
        raise FileNotFoundError(f"policies path does not exist: {path}")
    totals = {
        "files": 0,
        "policies": 0,
        "agents": 0,
        "sellers": 0,
        "endpoints": 0,
        "rules": 0,
        "agentCards": 0,
    }
    md_files = [root] if root.is_file() else sorted(root.rglob("*.md"))[:500]
    for md in md_files:
        if md.stat().st_size > 1_000_000:
            continue
        text = md.read_text(encoding="utf-8", errors="replace")
        title_match = re.search(r"^#\s+(.+)$", text, re.MULTILINE)
        title = title_match.group(1).strip() if title_match else md.stem
        blocks = parse_policy_blocks(text)
        if blocks:
            totals["files"] += 1
        for i, block in enumerate(blocks):
            slug = slugify(md.stem) + (f"-{i}" if len(blocks) > 1 else "")
            counts = ingest_policy_block(store, slug, title, block)
            for k, v in counts.items():
                totals[k] += v
    json_files = [] if root.is_file() else sorted(root.rglob("*.json"))[:500]
    for jf in json_files:
        if jf.stat().st_size > 1_000_000:
            continue
        try:
            card = json.loads(jf.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        if isinstance(card, dict) and (card.get("wallet") or card.get("address")):
            counts = ingest_agent_card(store, card)
            totals["agentCards"] += counts["agents"]
            totals["agents"] += counts["agents"]
            totals["endpoints"] += counts["endpoints"]
    stats = store.stats()
    totals["nodes"] = stats["nodes"]
    totals["edges"] = stats["edges"]
    return totals


# ---------------------------------------------------------------------------
# Events ingestion
# ---------------------------------------------------------------------------
def _addr_of(ev: dict[str, Any], *keys: str) -> str | None:
    for k in keys:
        v = ev.get(k)
        if v and _ADDR.match(str(v)):
            return norm_addr(str(v))
    return None


def _parse_ts(value: Any) -> float:
    """Accept epoch seconds (number/numeric string) or ISO-8601 strings."""
    if value is None or value == "":
        return time.time()
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    try:
        return float(text)
    except ValueError:
        pass
    iso_text = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        dt = datetime.fromisoformat(iso_text)
    except ValueError:
        return time.time()
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.timestamp()


def ingest_events(store: GraphStore, events: list[dict[str, Any]]) -> dict[str, Any]:
    counts = {
        "events": 0,
        "payments": 0,
        "reputation": 0,
        "validation": 0,
        "agentCards": 0,
        "skipped": 0,
    }
    now = time.time()
    for ev in events:
        if not isinstance(ev, dict):
            counts["skipped"] += 1
            continue
        kind = str(ev.get("kind") or ev.get("type") or "payment").lower()
        # Clamp timestamps: far-future attempts would poison velocity
        # windows; ancient ones are useless. ±(7d past, 5m future skew).
        ts = min(
            max(_parse_ts(ev.get("ts") or ev.get("timestamp")), now - 7 * 86400),
            now + 300,
        )
        if kind in ("agent-card", "agent_card", "agentcard"):
            c = ingest_agent_card(store, ev.get("card") or ev, ts=ts)
            counts["agentCards"] += c["agents"]
            counts["events"] += 1
            continue
        agent = _addr_of(ev, "agent", "from", "payer", "agentWallet")
        seller = _addr_of(ev, "seller", "to", "payTo", "pay_to")
        amount = ev.get("amountAtomic", ev.get("amount", ev.get("value")))
        try:
            amount_int = int(float(amount)) if amount is not None else None
        except (TypeError, ValueError, OverflowError):
            counts["skipped"] += 1
            continue
        # Reputation values may be negative; payment amounts may not.
        if amount_int is not None and (
            abs(amount_int) > 10**15
            or (amount_int < 0 and kind not in ("reputation", "feedback"))
        ):
            counts["skipped"] += 1
            continue

        if kind in ("payment", "pay", "settlement", "voucher"):
            if not agent or not seller:
                counts["skipped"] += 1
                continue
            aid, sid = agent_id(agent), seller_id(seller)
            # Timeline: graph mutations carry the event's own timestamp
            # so as-of replay places them when the payment happened,
            # not when it was ingested.
            store.upsert_node(aid, "Agent", agent, {}, ts=ts)
            store.upsert_node(sid, "Seller", seller, {}, ts=ts)
            store.upsert_edge(
                aid,
                sid,
                "PAYS",
                1.0,
                {"lastAmountAtomic": amount_int},
                increment=True,
                ts=ts,
            )
            escrow_id = str(ev.get("escrowId", ""))
            sequence = str(ev.get("sequence", 0))
            if escrow_id.isdigit() and sequence.isdigit():
                vid = f"voucher:{escrow_id}:{sequence}"
                store.upsert_node(
                    vid,
                    "Voucher",
                    vid,
                    {
                        "escrowId": escrow_id,
                        "sequence": sequence,
                        "cumulativeAmount": str(amount_int or 0),
                    },
                    ts=ts,
                )
                store.upsert_edge(aid, vid, "DEPENDS_ON", 1.0, {}, ts=ts)
            counts["payments"] += 1
        elif kind in ("reputation", "feedback"):
            target = _addr_of(ev, "agent", "target", "agentWallet")
            client = _addr_of(ev, "client", "from", "reviewer") or agent
            if not target:
                counts["skipped"] += 1
                continue
            aid = agent_id(target)
            # Summary fields (ERC-8004 getSummary shape) or single feedback.
            summary_count = ev.get("summaryCount", ev.get("count"))
            summary_value = ev.get("summaryValue", ev.get("value"))
            try:
                raw_decimals = ev.get(
                    "summaryValueDecimals", ev.get("valueDecimals", 0)
                )
                if raw_decimals is None:
                    raise TypeError("decimals cannot be null")
                decimals = int(raw_decimals)
                if summary_count is not None:
                    summary_count = int(summary_count)
                if summary_value is not None:
                    summary_value = int(summary_value)
            except (TypeError, ValueError, OverflowError):
                counts["skipped"] += 1
                continue
            if (
                not (0 <= decimals <= 18)
                or (summary_count is not None and not (0 <= summary_count <= 10**9))
                or (summary_value is not None and abs(summary_value) > 10**18)
            ):
                counts["skipped"] += 1
                continue
            props: dict[str, Any] = {}
            if summary_count is not None and summary_value is not None:
                props = {
                    "reputationCount": summary_count,
                    "reputationSummaryValue": summary_value,
                    "reputationDecimals": decimals,
                }
            elif summary_value is not None:
                props = {
                    "reputationCount": 1,
                    "reputationSummaryValue": summary_value,
                    "reputationDecimals": decimals,
                }
            store.upsert_node(aid, "Agent", target, props, ts=ts)
            if client and client != target:
                cid = agent_id(client)
                store.upsert_node(cid, "Agent", client, {}, ts=ts)
                store.upsert_edge(
                    cid,
                    aid,
                    "ENDORSES",
                    1.0,
                    {"tag1": ev.get("tag1"), "tag2": ev.get("tag2")},
                    increment=True,
                    ts=ts,
                )
            counts["reputation"] += 1
        elif kind in ("validation", "validate"):
            target = _addr_of(ev, "agent", "target")
            validator = _addr_of(ev, "validator", "from")
            if not target:
                counts["skipped"] += 1
                continue
            aid = agent_id(target)
            passed = bool(ev.get("passed", True))
            store.upsert_node(
                aid,
                "Agent",
                target,
                {
                    "validationPassed": passed,
                    **(
                        {"verified": True} if passed and ev.get("humanVerified") else {}
                    ),
                },
                ts=ts,
            )
            if validator and validator != target:
                vid = agent_id(validator)
                store.upsert_node(vid, "Agent", validator, {"validator": True}, ts=ts)
                if passed:
                    store.upsert_edge(
                        vid, aid, "ENDORSES", 2.0, {"validation": True}, ts=ts
                    )
            counts["validation"] += 1
        else:
            counts["skipped"] += 1
            continue
        store.add_event(
            kind,
            agent=agent,
            seller=seller,
            amount_atomic=amount_int,
            resource_url=ev.get("resourceUrl") or ev.get("resource_url"),
            correlation_id=ev.get("correlationId"),
            dedupe_key=ev.get("dedupeKey") or ev.get("idempotencyKey"),
            ts=ts,
            props={
                k: v for k, v in ev.items() if isinstance(v, (str, int, float, bool))
            },
        )
        counts["events"] += 1
    return counts


# ---------------------------------------------------------------------------
# Chain ingestion
# ---------------------------------------------------------------------------
def _wallet_for_agent_id(
    store: GraphStore, wallet_by_id: dict[int, str], agent_id_num: int
) -> str:
    """Wallet for an ERC-8004 agent id: from this ingest's identity reads,
    else from an existing graph node already carrying that agentId prop."""
    if agent_id_num in wallet_by_id:
        return wallet_by_id[agent_id_num]
    for node in store.all_nodes():
        if (
            node["type"] == "Agent"
            and (node.get("props") or {}).get("agentId") == agent_id_num
            and _ADDR.match(node["id"].split(":", 1)[-1])
        ):
            return cast(str, node["id"]).split(":", 1)[1]
    return ""


def ingest_chain(
    store: GraphStore,
    agents: list[str],
    escrow_ids: list[int],
    agent_ids: list[int],
    client: ChainClient | None = None,
    validation_request_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Read vault + ERC-8004 registry state into the graph.

    Addresses resolve env-first with DEPLOYMENTS_PATH fallback (compose
    passes zero addresses when unset). Reputation is read for real via
    ReputationRegistry.getSummary(agentId, [], "", "") — an empty client
    list means "all known clients" on-chain, and the summary already
    excludes revoked feedback and normalizes valueDecimals. The
    ValidationRegistry exposes no enumeration or count API (only
    getValidation(bytes32 requestId)), so validations are read when the
    caller passes known request ids and are otherwise reported in
    counts["skippedRegistries"] instead of being silently dropped.
    """
    client = client or ChainClient()
    addresses = contract_addresses()
    vault = addresses["ALLOWANCE_VAULT_ADDRESS"]
    identity = addresses["IDENTITY_REGISTRY_ADDRESS"]
    reputation = addresses["REPUTATION_REGISTRY_ADDRESS"]
    validation = addresses["VALIDATION_REGISTRY_ADDRESS"]
    if not client.configured():
        raise ChainUnavailable("RPC_URL is not configured")
    if not vault and not identity and not reputation and not validation:
        raise ChainUnavailable(
            "no contract addresses configured (ALLOWANCE_VAULT_ADDRESS / "
            "IDENTITY_REGISTRY_ADDRESS / REPUTATION_REGISTRY_ADDRESS / "
            "VALIDATION_REGISTRY_ADDRESS, or DEPLOYMENTS_PATH JSON)"
        )
    # Probe connectivity first so unreachable RPC is a clean 503.
    client.call_rpc("eth_chainId", [])
    counts: dict[str, Any] = {
        "agents": 0,
        "escrows": 0,
        "registryAgents": 0,
        "reputation": 0,
        "reputationFeedback": 0,
        "validation": 0,
        "skippedRegistries": [],
    }
    skipped: list[str] = counts["skippedRegistries"]

    if vault:
        # Default to agents already known to the graph.
        targets = agents or [
            n["id"].split(":", 1)[1]
            for n in store.all_nodes()
            if n["type"] == "Agent" and _ADDR.match(n["id"].split(":", 1)[1])
        ]
        for addr in targets:
            if not _ADDR.match(addr):
                continue
            vals = client.eth_call(
                vault,
                "agentState(address)",
                ["address"],
                [addr],
                [
                    "uint256",
                    "uint256",
                    "uint256",
                    "uint256",
                    "bool",
                    "uint256",
                    "uint256",
                ],
            )
            balance, per_tx, hourly, daily, frozen, spent_h, spent_d = vals
            store.upsert_node(
                agent_id(addr),
                "Agent",
                norm_addr(addr),
                {
                    "vaultBalanceAtomic": balance,
                    "vaultPerTxCapAtomic": per_tx,
                    "vaultHourlyCapAtomic": hourly,
                    "vaultDailyCapAtomic": daily,
                    "frozen": frozen,
                    "vaultSpentLastHourAtomic": spent_h,
                    "vaultSpentLastDayAtomic": spent_d,
                    "onChain": True,
                },
            )
            counts["agents"] += 1
        for escrow_id in escrow_ids:
            vals = client.eth_call(
                vault,
                "escrowState(uint256)",
                ["uint256"],
                [escrow_id],
                [
                    "address",
                    "address",
                    "uint256",
                    "uint256",
                    "uint64",
                    "uint256",
                    "bool",
                ],
            )
            agent, seller, max_amt, settled, seq, valid_before, closed = vals
            vid = f"voucher:{escrow_id}:{seq}"
            store.upsert_node(agent_id(agent), "Agent", agent, {})
            store.upsert_node(seller_id(seller), "Seller", seller, {})
            store.upsert_node(
                vid,
                "Voucher",
                vid,
                {
                    "escrowId": str(escrow_id),
                    "sequence": str(seq),
                    "maxAmountAtomic": max_amt,
                    "settledAmountAtomic": settled,
                    "validBefore": valid_before,
                    "closed": closed,
                },
            )
            store.upsert_edge(agent_id(agent), vid, "DEPENDS_ON", 1.0, {})
            store.upsert_edge(vid, seller_id(seller), "PAYS", 1.0, {})
            counts["escrows"] += 1

    # Registry agent ids to read: explicit request wins; otherwise (the
    # compose/demo flow posts {}) enumerate the identity registry, capped
    # at the same bound the request model applies to explicit ids.
    effective_agent_ids = list(agent_ids)
    wallet_by_id: dict[int, str] = {}
    if identity:
        total = client.eth_call(identity, "totalAgents()", [], [], ["uint256"])[0]
        counts["registryAgents"] = int(total)
        if not effective_agent_ids:
            effective_agent_ids = list(range(1, min(int(total), 100) + 1))
            if int(total) > 100:
                skipped.append(
                    f"identity: enumerated first 100 of {int(total)} registry "
                    "agents (pass agentIds to read specific agents)"
                )
        for aid_num in effective_agent_ids:
            uri = client.eth_call(
                identity, "agentURI(uint256)", ["uint256"], [aid_num], ["string"]
            )[0]
            wallet = client.eth_call(
                identity, "agentWallet(uint256)", ["uint256"], [aid_num], ["address"]
            )[0]
            if _ADDR.match(wallet) and int(wallet, 16) != 0:
                wallet_by_id[aid_num] = norm_addr(wallet)
                store.upsert_node(
                    agent_id(wallet),
                    "Agent",
                    wallet,
                    {
                        "agentId": aid_num,
                        "agentURI": uri,
                        "registry": f"eip155:{os.environ.get('CHAIN_ID', '31337')}:{identity.lower()}",
                    },
                )
    elif agent_ids:
        skipped.append("identity: IDENTITY_REGISTRY_ADDRESS/deployments not configured")

    if reputation and effective_agent_ids:
        for aid_num in effective_agent_ids:
            # Empty clients = all known clients; empty tags = wildcard.
            # Returns (uint64 count, int128 summaryValue,
            # uint8 summaryValueDecimals), revoked feedback excluded.
            try:
                fb_count, summary_value, decimals = client.eth_call(
                    reputation,
                    "getSummary(uint256,address[],string,string)",
                    ["uint256", "address[]", "string", "string"],
                    [aid_num, [], "", ""],
                    ["uint64", "int128", "uint8"],
                )
            except ChainUnavailable as exc:
                # e.g. unknown agentId, or >MAX_SUMMARY_CLIENTS known
                # clients: skip this agent, keep ingesting the rest.
                skipped.append(
                    f"reputation: getSummary(agentId={aid_num}) failed: {exc}"
                )
                continue
            counts["reputation"] += 1
            counts["reputationFeedback"] += int(fb_count)
            wallet = _wallet_for_agent_id(store, wallet_by_id, aid_num)
            if not wallet:
                skipped.append(
                    f"reputation: agentId {aid_num} summary read but no "
                    "wallet known (identity registry not read) to attach "
                    "it to a graph node"
                )
                continue
            avg = (
                (float(summary_value) / float(fb_count)) / (10 ** int(decimals))
                if fb_count
                else None
            )
            store.upsert_node(
                agent_id(wallet),
                "Agent",
                wallet,
                {
                    "agentId": aid_num,
                    "reputationCount": int(fb_count),
                    "reputationSummaryValue": int(summary_value),
                    "reputationDecimals": int(decimals),
                    "reputationAvg": avg,
                },
            )
    elif reputation:
        skipped.append(
            "reputation: no agentIds supplied and identity "
            "registry unconfigured, so no agents to summarize"
        )
    elif effective_agent_ids:
        skipped.append(
            "reputation: REPUTATION_REGISTRY_ADDRESS/deployments not configured"
        )

    request_ids = [str(r).strip().lower() for r in (validation_request_ids or [])]
    if validation and request_ids:
        for request_id in request_ids:
            if not re.fullmatch(r"0x[0-9a-f]{64}", request_id):
                skipped.append(f"validation: malformed requestId {request_id!r}")
                continue
            try:
                (
                    val_agent_id,
                    validator,
                    _requester,
                    _req_uri,
                    _req_hash,
                    submitted,
                    passed,
                    _resp_uri,
                    _resp_hash,
                    _requested_at,
                    _submitted_at,
                ) = client.eth_call(
                    validation,
                    "getValidation(bytes32)",
                    ["bytes32"],
                    [request_id],
                    [
                        "uint256",
                        "address",
                        "address",
                        "string",
                        "bytes32",
                        "bool",
                        "bool",
                        "string",
                        "bytes32",
                        "uint256",
                        "uint256",
                    ],
                )
            except ChainUnavailable as exc:
                skipped.append(f"validation: getValidation({request_id}) failed: {exc}")
                continue
            counts["validation"] += 1
            wallet = _wallet_for_agent_id(store, wallet_by_id, int(val_agent_id))
            if not wallet:
                skipped.append(
                    f"validation: request {request_id} is for agentId "
                    f"{int(val_agent_id)} but no wallet is known to attach "
                    "it to a graph node"
                )
                continue
            props: dict[str, Any] = {
                "agentId": int(val_agent_id),
                "validationRequestId": request_id,
                "validationSubmitted": bool(submitted),
                "validator": norm_addr(validator),
            }
            if submitted:
                props["validationPassed"] = bool(passed)
            store.upsert_node(agent_id(wallet), "Agent", wallet, props)
            if (
                submitted
                and passed
                and _ADDR.match(validator)
                and norm_addr(validator) != wallet
            ):
                store.upsert_node(
                    agent_id(validator), "Agent", validator, {"validator": True}
                )
                store.upsert_edge(
                    agent_id(validator),
                    agent_id(wallet),
                    "ENDORSES",
                    2.0,
                    {"validation": True},
                )
    elif validation:
        # Real wiring check, then say plainly why no records were read:
        # ValidationRegistry has no validationCount/enumeration, only
        # getValidation(bytes32) for a known requestId.
        wired = client.eth_call(
            validation, "getIdentityRegistry()", [], [], ["address"]
        )[0]
        counts["validationIdentityRegistry"] = norm_addr(wired)
        skipped.append(
            "validation: ValidationRegistry has no enumeration/count API "
            "(only getValidation(bytes32) for a known requestId); pass "
            "validationRequestIds to ingest validation records"
        )
    elif request_ids:
        skipped.append(
            "validation: VALIDATION_REGISTRY_ADDRESS/deployments not configured"
        )

    stats = store.stats()
    counts["nodes"] = stats["nodes"]
    counts["edges"] = stats["edges"]
    return counts
