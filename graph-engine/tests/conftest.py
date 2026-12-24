import pytest
from fastapi.testclient import TestClient

from app.db import GraphStore
from app.main import create_app

ADMIN = {"x-admin-token": "aegis-dev-admin-token"}
OPERATOR = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
AGENT = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
SELLER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"
ROGUE = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"
ATTACKER = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65"


@pytest.fixture()
def store(tmp_path):
    return GraphStore(tmp_path / "test.db")


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(str(tmp_path / "api.db")))


def seed_basic_graph(client: TestClient) -> None:
    """Verified operator endorses AGENT; AGENT pays SELLER."""
    resp = client.post(
        "/ingest/events",
        headers=ADMIN,
        json={
            "events": [
                {
                    "kind": "validation",
                    "agent": AGENT,
                    "validator": OPERATOR,
                    "passed": True,
                    "humanVerified": False,
                },
                {
                    "kind": "agent-card",
                    "wallet": OPERATOR,
                    "name": "operator",
                    "verified": True,
                    "endpoints": [],
                },
                {
                    "kind": "payment",
                    "agent": AGENT,
                    "seller": SELLER,
                    "amountAtomic": "2000",
                    "resourceUrl": "http://localhost:4021/api/market-alpha",
                },
            ]
        },
    )
    assert resp.status_code == 200, resp.text
