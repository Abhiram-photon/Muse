import json

import pytest

from app import ingest
from app.ingest import ChainUnavailable
from tests.conftest import AGENT, SELLER

POLICY_MD = f"""# Agent Spending Policy

Some prose the parser must ignore: agent: 0xdeadbeef

```aegis-policy
agent: {AGENT}
name: normal-agent
verified: true
per_tx_cap_usd: 0.50
hourly_cap_usd: 5.00
daily_cap_usd: 20.00
allowed_seller: {SELLER}
denied_seller: 0x15d34aaf54267db7d7c367839aaf71a00a2c6a65
endpoint: https://api.example.com/v1
governs: spending-limits
references: rule:does-not-exist
```
"""


def test_policy_parser_blocks():
    blocks = ingest.parse_policy_blocks(POLICY_MD)
    assert len(blocks) == 1
    assert blocks[0]["agent"] == [AGENT]
    assert blocks[0]["per_tx_cap_usd"] == ["0.50"]
    assert ingest.parse_policy_blocks("# no blocks here") == []


def test_ingest_policies_dir(store, tmp_path):
    (tmp_path / "policy.md").write_text(POLICY_MD)
    agents_dir = tmp_path / "agents"
    agents_dir.mkdir()
    (agents_dir / "card.json").write_text(
        json.dumps(
            {
                "agentId": 1,
                "name": "normal-agent",
                "wallet": AGENT,
                "endpoints": ["https://api.example.com/v1"],
                "registry": "eip155:31337:0xabc",
            }
        )
    )
    counts = ingest.ingest_policies_dir(store, str(tmp_path))
    assert counts["policies"] == 1 and counts["agentCards"] == 1
    agent = store.get_node(f"agent:{AGENT}")
    assert agent["props"]["perTxCapAtomic"] == 500_000
    assert agent["props"]["hourlyCapAtomic"] == 5_000_000
    assert agent["props"]["verified"] is True
    assert agent["props"]["cardEndpoints"] == ["https://api.example.com/v1"]
    assert store.get_node("policy:policy")["props"]["orphanRefs"] == [
        "rule:does-not-exist"
    ]
    assert store.get_node("rule:spending-limits") is not None
    denied = store.get_node("seller:0x15d34aaf54267db7d7c367839aaf71a00a2c6a65")
    assert denied["props"]["denied"] is True


def test_ingest_events_kinds(store):
    counts = ingest.ingest_events(
        store,
        [
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "2000",
            },
            {
                "kind": "reputation",
                "agent": AGENT,
                "client": SELLER,
                "summaryCount": 10,
                "summaryValue": 950,
                "summaryValueDecimals": 0,
            },
            {"kind": "validation", "agent": AGENT, "validator": SELLER, "passed": True},
            {"kind": "bogus", "agent": AGENT},
        ],
    )
    assert counts == {
        "events": 3,
        "payments": 1,
        "reputation": 1,
        "validation": 1,
        "agentCards": 0,
        "skipped": 1,
    }
    agent = store.get_node(f"agent:{AGENT}")
    assert agent["props"]["reputationCount"] == 10


def test_keccak_and_abi():
    assert ingest.keccak256(b"").hex() == (
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    )
    assert ingest.selector("transfer(address,uint256)").hex() == "a9059cbb"
    encoded = ingest.abi_encode(["address", "uint256", "bool"], [AGENT, 12345, True])
    assert ingest.abi_decode(["address", "uint256", "bool"], encoded) == [
        AGENT,
        12345,
        True,
    ]
    # String decode (dynamic type).
    payload = (
        (32).to_bytes(32, "big") + (5).to_bytes(32, "big") + b"hello" + b"\x00" * 27
    )
    assert ingest.abi_decode(["string"], payload) == ["hello"]


def test_chain_ingest_unconfigured_is_503_not_fake(store, monkeypatch):
    monkeypatch.delenv("RPC_URL", raising=False)
    monkeypatch.delenv("ALLOWANCE_VAULT_ADDRESS", raising=False)
    with pytest.raises(ChainUnavailable):
        ingest.ingest_chain(
            store, [AGENT], [], [], client=ingest.ChainClient(rpc_url="")
        )
    assert store.stats()["nodes"] == 0  # nothing fabricated


def test_events_accept_iso8601_timestamps(store):
    # Regression: gateway sybil simulator sends ISO-8601 ts strings; ingest
    # must parse them instead of raising ValueError (HTTP 500).
    counts = ingest.ingest_events(
        store,
        [
            {
                "kind": "payment",
                "agent": AGENT,
                "seller": SELLER,
                "amountAtomic": "2000",
                "ts": "2026-12-23T22:06:23.608Z",
            },
            {
                "kind": "reputation",
                "agent": AGENT,
                "client": SELLER,
                "summaryCount": 6,
                "summaryValue": 600,
                "summaryValueDecimals": 0,
                "timestamp": "2026-12-23T22:06:24+00:00",
            },
        ],
    )
    assert counts["payments"] == 1 and counts["reputation"] == 1
    assert ingest._parse_ts("2026-12-23T22:06:23.608Z") > 0
    assert ingest._parse_ts(1700000000) == 1700000000.0
    assert ingest._parse_ts("not-a-date") > 0  # falls back, never raises
