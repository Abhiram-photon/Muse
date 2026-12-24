"""Audit-gap regressions: deployments address fallback, real reputation /
validation chain reads, remediation partial-failure honesty, quarantine tx
hashes, typed OpenAPI responses, DB-path env spellings."""

import json

import pytest

from app import ingest, remediation
from app.ingest import ChainUnavailable
from app.main import default_db_path
from tests.conftest import ADMIN, AGENT, SELLER

ZERO = "0x" + "0" * 40
VAULT = "0x" + "44" * 20
IDENTITY = "0x" + "11" * 20
REPUTATION = "0x" + "22" * 20
VALIDATION = "0x" + "33" * 20
MOCK_USDC = "0x" + "55" * 20
OTHER_AGENT = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"

ADDRESS_ENVS = list(ingest.DEPLOYMENT_ADDRESS_KEYS)


@pytest.fixture()
def clean_env(monkeypatch):
    for key in ADDRESS_ENVS + ["DEPLOYMENTS_PATH", "RPC_URL"]:
        monkeypatch.delenv(key, raising=False)
    return monkeypatch


def write_deployments(tmp_path, monkeypatch, **overrides):
    data = {
        "chainId": 31337,
        "mockUsdc": MOCK_USDC,
        "identityRegistry": IDENTITY,
        "reputationRegistry": REPUTATION,
        "validationRegistry": VALIDATION,
        "allowanceVault": VAULT,
    }
    data.update(overrides)
    path = tmp_path / "local.json"
    path.write_text(json.dumps(data))
    monkeypatch.setenv("DEPLOYMENTS_PATH", str(path))
    return path


class FakeChainClient(ingest.ChainClient):
    """ChainClient with mocked JSON-RPC transport: eth_call answers are
    keyed by function selector, eth_sendTransaction records hashes and
    can be made to fail (all sends, or after N successes)."""

    def __init__(
        self,
        eth_call_results=None,
        fail_sends=False,
        fail_after=None,
        fail_receipts=False,
    ):
        super().__init__(rpc_url="http://127.0.0.1:8545")
        self.results = eth_call_results or {}  # selector hex -> bytes
        self.calls = []  # (to, calldata hex) for eth_call
        self.sent = []  # (to, calldata hex) for eth_sendTransaction
        self.fail_sends = fail_sends
        self.fail_after = fail_after
        self.fail_receipts = fail_receipts

    def call_rpc(self, method, params):
        if method == "eth_chainId":
            return "0x7a69"
        if method == "eth_call":
            to, data = params[0]["to"], params[0]["data"]
            self.calls.append((to, data))
            payload = self.results[data[2:10]]
            return "0x" + payload.hex()
        if method == "eth_sendTransaction":
            if self.fail_sends or (
                self.fail_after is not None and len(self.sent) >= self.fail_after
            ):
                raise ChainUnavailable("RPC error calling eth_sendTransaction")
            self.sent.append((params[0]["to"], params[0]["data"]))
            return f"0x{len(self.sent):064x}"
        if method == "eth_getTransactionReceipt":
            # Successful by default; a reverted receipt must be treated as a
            # failed remediation, not as a resolved contradiction.
            return {"status": "0x0" if self.fail_receipts else "0x1"}
        raise AssertionError(f"unexpected RPC method {method}")


def selector_hex(signature):
    return ingest.selector(signature).hex()


def registry_results(summary=(4, 1900, 2)):
    return {
        selector_hex("totalAgents()"): ingest.abi_encode(["uint256"], [1]),
        selector_hex("agentURI(uint256)"): ingest.abi_encode(
            ["string"], ["https://example.com/agent.json"]
        ),
        selector_hex("agentWallet(uint256)"): ingest.abi_encode(["address"], [AGENT]),
        selector_hex("getSummary(uint256,address[],string,string)"): ingest.abi_encode(
            ["uint64", "int128", "uint8"], list(summary)
        ),
        selector_hex("getIdentityRegistry()"): ingest.abi_encode(
            ["address"], [IDENTITY]
        ),
    }


# -- G1: deployments fallback ------------------------------------------------


def test_deployments_fallback_for_zero_and_empty_env(tmp_path, clean_env):
    write_deployments(tmp_path, clean_env)
    for env_key in ADDRESS_ENVS:  # compose passes the zero address
        clean_env.setenv(env_key, ZERO)
    assert ingest.contract_addresses() == {
        "MOCK_USDC_ADDRESS": MOCK_USDC,
        "IDENTITY_REGISTRY_ADDRESS": IDENTITY,
        "REPUTATION_REGISTRY_ADDRESS": REPUTATION,
        "VALIDATION_REGISTRY_ADDRESS": VALIDATION,
        "ALLOWANCE_VAULT_ADDRESS": VAULT,
    }
    # Empty env falls back too; a real env value wins over the file.
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", "")
    assert ingest.resolve_contract_address("ALLOWANCE_VAULT_ADDRESS") == VAULT
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", SELLER)
    assert ingest.resolve_contract_address("ALLOWANCE_VAULT_ADDRESS") == SELLER


def test_deployments_fallback_missing_or_invalid_file(tmp_path, clean_env):
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", ZERO)
    clean_env.setenv("DEPLOYMENTS_PATH", str(tmp_path / "nope.json"))
    assert ingest.resolve_contract_address("ALLOWANCE_VAULT_ADDRESS") == ""
    bad = tmp_path / "bad.json"
    bad.write_text("{not json")
    clean_env.setenv("DEPLOYMENTS_PATH", str(bad))
    assert ingest.resolve_contract_address("ALLOWANCE_VAULT_ADDRESS") == ""
    # Zero/malformed values inside the file are not usable addresses.
    write_deployments(tmp_path, clean_env, allowanceVault=ZERO)
    assert ingest.resolve_contract_address("ALLOWANCE_VAULT_ADDRESS") == ""


# -- G2: reputation + validation chain reads ---------------------------------


def test_chain_ingest_reputation_summary_and_validation_skip(
    store, tmp_path, clean_env
):
    # All addresses come from the deployments file (env is zero, as in
    # compose); agentIds empty, so identity enumeration drives the reads.
    write_deployments(tmp_path, clean_env, allowanceVault=ZERO)
    for env_key in ADDRESS_ENVS:
        clean_env.setenv(env_key, ZERO)
    client = FakeChainClient(registry_results())
    counts = ingest.ingest_chain(store, [], [], [], client=client)
    assert counts["registryAgents"] == 1
    assert counts["reputation"] == 1
    assert counts["reputationFeedback"] == 4
    agent = store.get_node(f"agent:{AGENT}")
    assert agent["props"]["reputationCount"] == 4
    assert agent["props"]["reputationSummaryValue"] == 1900
    assert agent["props"]["reputationDecimals"] == 2
    assert agent["props"]["reputationAvg"] == pytest.approx(4.75)
    # getSummary calldata: agentId, then offsets to empty address[]/strings.
    summary_call = next(data for to, data in client.calls if to == REPUTATION)
    words = [int(summary_call[10 + i * 64 : 10 + (i + 1) * 64], 16) for i in range(7)]
    assert words == [1, 128, 160, 192, 0, 0, 0]
    # Validation has no enumeration API: skipped explicitly, wiring checked.
    assert counts["validation"] == 0
    assert counts["validationIdentityRegistry"] == IDENTITY
    assert any(
        s.startswith("validation:") and "no enumeration" in s
        for s in counts["skippedRegistries"]
    )


def test_chain_ingest_validation_by_request_id(store, tmp_path, clean_env):
    write_deployments(tmp_path, clean_env, allowanceVault=ZERO, reputationRegistry=ZERO)
    request_id = "0x" + "ab" * 32
    results = registry_results()
    results[selector_hex("getValidation(bytes32)")] = ingest.abi_encode(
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
        [
            1,
            SELLER,
            AGENT,
            "ipfs://req",
            "0x" + "01" * 32,
            True,
            True,
            "ipfs://resp",
            "0x" + "02" * 32,
            1000,
            2000,
        ],
    )
    client = FakeChainClient(results)
    counts = ingest.ingest_chain(
        store, [], [], [1], client=client, validation_request_ids=[request_id]
    )
    assert counts["validation"] == 1
    agent = store.get_node(f"agent:{AGENT}")
    assert agent["props"]["validationPassed"] is True
    assert agent["props"]["validationRequestId"] == request_id
    inbound, _ = store.edges_for(f"agent:{AGENT}")
    assert any(
        e["source"] == f"agent:{SELLER}" and e["type"] == "ENDORSES" for e in inbound
    )
    # Reputation registry unconfigured is reported, not silent.
    assert any(s.startswith("reputation:") for s in counts["skippedRegistries"])


def test_abi_dynamic_roundtrip_shapes():
    encoded = ingest.abi_encode(
        ["uint256", "address[]", "string", "string"], [7, [AGENT, SELLER], "tag", ""]
    )
    words = [int.from_bytes(encoded[i * 32 : (i + 1) * 32], "big") for i in range(4)]
    assert words == [7, 128, 128 + 96, 128 + 96 + 64]
    assert ingest.abi_decode(["bytes32"], bytes.fromhex("ab" * 32)) == [
        "0x" + "ab" * 32
    ]
    assert ingest.abi_decode(["int128"], ingest.abi_encode(["int128"], [-250])) == [
        -250
    ]


# -- G3/G4: remediation honesty + quarantine hashes --------------------------


def _drift_contradiction(store):
    store.upsert_node(
        f"agent:{AGENT}",
        "Agent",
        "agent",
        {"perTxCapAtomic": 500_000, "vaultPerTxCapAtomic": 5_000_000},
    )
    return store.upsert_contradiction(
        "policy_contract_drift",
        "high",
        "drift",
        {"perTxCapAtomic": 500_000},
        {"vaultPerTxCapAtomic": 5_000_000},
        "vault looser",
        [f"agent:{AGENT}"],
        "drift:test",
    )


def test_apply_onchain_failure_leaves_open_and_retryable(store, clean_env):
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", VAULT)
    contradiction = _drift_contradiction(store)
    result = remediation.apply_plan(
        store, contradiction, client=FakeChainClient(fail_sends=True)
    )
    assert result["status"] == "failed"
    assert result["retryable"] is True
    assert result["onChain"] is False and result["txHashes"] == []
    assert result["onChainErrors"]
    # Not resolved: still open, so a retry is allowed and succeeds.
    assert store.get_contradiction(contradiction["id"])["status"] == "open"
    retry = remediation.apply_plan(store, contradiction, client=FakeChainClient())
    assert retry["status"] == "resolved" and retry["retryable"] is False
    assert len(retry["txHashes"]) == 1
    assert store.get_contradiction(contradiction["id"])["status"] == "resolved"


def test_apply_partial_when_some_onchain_actions_land(store, clean_env):
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", VAULT)
    for addr in (AGENT, OTHER_AGENT):
        store.upsert_node(f"agent:{addr}", "Agent", addr, {})
    contradiction = store.upsert_contradiction(
        "reputation_behavior",
        "critical",
        "sybil",
        {},
        {},
        "ring",
        [f"agent:{AGENT}", f"agent:{OTHER_AGENT}"],
        "rep:test",
    )
    result = remediation.apply_plan(
        store, contradiction, client=FakeChainClient(fail_after=1)
    )
    assert result["status"] == "partial"
    assert result["retryable"] is True
    assert len(result["txHashes"]) == 1 and result["onChain"] is True
    assert store.get_contradiction(contradiction["id"])["status"] == "open"


def test_apply_resolves_when_onchain_unconfigured(store, clean_env):
    contradiction = _drift_contradiction(store)
    result = remediation.apply_plan(store, contradiction, client=FakeChainClient())
    assert result["status"] == "resolved" and result["onChain"] is False


def test_apply_reverted_receipt_leaves_open_and_retains_hash(store, clean_env):
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", VAULT)
    contradiction = _drift_contradiction(store)
    result = remediation.apply_plan(
        store, contradiction, client=FakeChainClient(fail_receipts=True)
    )
    assert result["status"] == "failed"
    assert result["retryable"] is True
    assert len(result["txHashes"]) == 1
    assert result["onChain"] is True
    assert result["onChainErrors"]
    assert store.get_contradiction(contradiction["id"])["status"] == "open"


def test_apply_missing_target_is_not_reported_as_resolved(store, clean_env):
    contradiction = store.upsert_contradiction(
        "policy_contract_drift",
        "high",
        "missing target",
        {},
        {},
        "drift",
        [f"agent:{OTHER_AGENT}"],
        "missing-target:test",
    )
    result = remediation.apply_plan(store, contradiction, client=FakeChainClient())
    assert result["status"] == "failed"
    assert result["retryable"] is True
    assert result["applied"][0]["appliedLocally"] is False
    assert result["onChainErrors"]
    assert store.get_contradiction(contradiction["id"])["status"] == "open"


def test_remediation_vault_from_deployments_fallback(store, tmp_path, clean_env):
    write_deployments(tmp_path, clean_env)
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", ZERO)
    contradiction = _drift_contradiction(store)
    client = FakeChainClient()
    result = remediation.apply_plan(store, contradiction, client=client)
    assert result["status"] == "resolved" and len(result["txHashes"]) == 1
    assert client.sent[0][0] == VAULT


def test_quarantine_returns_all_tx_hashes(store, clean_env):
    clean_env.setenv("ALLOWANCE_VAULT_ADDRESS", VAULT)
    store.upsert_node(f"seller:{SELLER}", "Seller", "shop", {})
    for addr in (AGENT, OTHER_AGENT):
        store.upsert_node(f"agent:{addr}", "Agent", addr, {})
        store.upsert_edge(f"agent:{addr}", f"seller:{SELLER}", "PAYS", 1.0, {})
    client = FakeChainClient()
    out = remediation.quarantine_seller(store, SELLER, client=client)
    assert out["quarantined"] is True and out["onChain"] is True
    assert len(out["txHashes"]) == 2
    assert len(set(out["txHashes"])) == 2
    assert all(to == VAULT for to, _ in client.sent)


# -- G6/G8: typed responses + DB path envs -----------------------------------


def test_openapi_typed_responses(client):
    spec = client.get("/openapi.json").json()
    expected = {
        "/health": "HealthResponse",
        "/stats": "StatsResponse",
        "/graph": "GraphResponse",
        "/graph/search": "GraphSearchResponse",
        "/graph/node/{node_id}": "NodeDetailResponse",
        "/graph/path": "GraphPathResponse",
        "/trust/{address}": "TrustResponse",
        "/contradictions": "ContradictionsResponse",
        "/remediation/plan": "RemediationPlanResponse",
        "/remediation/apply": "RemediationApplyResponse",
        "/admin/quarantine": "QuarantineResponse",
        "/admin/freeze": "FreezeResponse",
        "/admin/unfreeze": "FreezeResponse",
        "/ingest/policies": "IngestPoliciesResponse",
        "/ingest/events": "IngestEventsResponse",
        "/ingest/chain": "IngestChainResponse",
        "/analytics/recompute": "RecomputeResponse",
        "/stress/seed": "StressSeedResponse",
    }
    for path, schema in expected.items():
        ops = spec["paths"][path]
        op = next(iter(ops.values()))
        ref = op["responses"]["200"]["content"]["application/json"]["schema"]
        assert ref == {"$ref": f"#/components/schemas/{schema}"}, path
    # Response shapes are unchanged (no null-filled optional fields).
    quarantine = client.post(
        "/admin/quarantine", headers=ADMIN, json={"seller": SELLER}
    ).json()
    assert quarantine == {
        "seller": SELLER,
        "quarantined": True,
        "nodeId": f"seller:{SELLER}",
        "onChain": False,
        "txHashes": [],
    }


@pytest.mark.parametrize(
    "env_key", ["GRAPH_DB_PATH", "DB_PATH", "AEGIS_DB_PATH", "DATABASE_PATH"]
)
def test_default_db_path_env_spellings(monkeypatch, env_key):
    for key in ("GRAPH_DB_PATH", "DB_PATH", "AEGIS_DB_PATH", "DATABASE_PATH"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv(env_key, "/tmp/from-env.db")
    assert default_db_path() == "/tmp/from-env.db"
