"""Pydantic request/response models matching docs/INTERFACES.md shapes.

Bounds here are security controls, not just validation: unbounded lists
(events, chain-ingest targets) and unbounded stress sizes are memory/RPC
amplification vectors, and amountAtomic must be a non-negative integer
string (a negative amount would slip past cap comparisons)."""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, Field

_ADDRESS = r"^0x[0-9a-fA-F]{40}$"


class IngestPoliciesRequest(BaseModel):
    path: Optional[str] = Field(None, max_length=512,
                                description="Policies directory; defaults to POLICIES_DIR")


class IngestEventsRequest(BaseModel):
    events: list[dict[str, Any]] = Field(default_factory=list, max_length=1000)


class IngestChainRequest(BaseModel):
    agents: list[str] = Field(default_factory=list, max_length=100,
                              description="Agent addresses to read agentState for")
    escrowIds: list[int] = Field(default_factory=list, max_length=100)
    agentIds: list[int] = Field(default_factory=list, max_length=100,
                               description="ERC-8004 agent ids for registry reads")
    validationRequestIds: list[str] = Field(
        default_factory=list, max_length=100,
        description="Known ValidationRegistry requestIds (bytes32 hex); the "
                    "registry has no enumeration API")


class GuardrailCheckRequest(BaseModel):
    agent: str = Field(pattern=_ADDRESS)
    seller: str = Field(pattern=_ADDRESS)
    amountAtomic: str = Field(default="0", pattern=r"^\d{1,30}$")
    resourceUrl: Optional[str] = Field(None, max_length=2048)
    correlationId: Optional[str] = Field(None, max_length=128)


class GuardrailCheckResponse(BaseModel):
    allowed: bool
    reasons: list[str]
    agentTrust: float
    sellerTrust: float
    sybilFlag: bool
    velocityAnomaly: bool
    contradictions: int
    riskDistance: Optional[float] = None


class RemediationPlanRequest(BaseModel):
    contradictionId: int


class RemediationApplyRequest(BaseModel):
    contradictionId: int


class QuarantineRequest(BaseModel):
    seller: str = Field(pattern=_ADDRESS)


class FreezeRequest(BaseModel):
    agent: str = Field(pattern=_ADDRESS)


class StressSeedRequest(BaseModel):
    nodes: int = Field(default=1000, ge=1, le=20000)
    events: int = Field(default=5000, ge=0, le=100000)
    seed: int = 42


class NodeOut(BaseModel):
    id: str
    type: str
    label: str
    props: dict[str, Any] = Field(default_factory=dict)
    trust: Optional[float] = None
    sybil: bool = False
    cluster: Optional[int] = None


class EdgeOut(BaseModel):
    id: str
    source: str
    target: str
    type: str
    weight: float
    props: dict[str, Any] = Field(default_factory=dict)


class GraphResponse(BaseModel):
    nodes: list[NodeOut]
    edges: list[EdgeOut]


class ContradictionOut(BaseModel):
    id: int
    kind: str
    severity: str
    title: str
    expected: dict[str, Any]
    actual: dict[str, Any]
    diff: str
    nodeIds: list[str]
    status: str
    createdAt: float


class ContradictionsResponse(BaseModel):
    contradictions: list[ContradictionOut]


class HealthResponse(BaseModel):
    status: str
    service: str
    nodes: int
    edges: int


class StatsResponse(BaseModel):
    nodes: int
    edges: int
    events: int
    nodesByType: dict[str, int]
    edgesByType: dict[str, int]
    openContradictions: int
    sybilClusters: int
    sybilNodes: int


class IngestPoliciesResponse(BaseModel):
    files: int
    policies: int
    agents: int
    sellers: int
    endpoints: int
    rules: int
    agentCards: int
    nodes: int
    edges: int


class IngestEventsResponse(BaseModel):
    events: int
    payments: int
    reputation: int
    validation: int
    agentCards: int
    skipped: int


class IngestChainResponse(BaseModel):
    agents: int
    escrows: int
    registryAgents: int
    reputation: int = Field(description="Reputation summaries read via getSummary")
    reputationFeedback: int = Field(
        description="Total non-revoked feedback entries across those summaries")
    validation: int = Field(description="Validation records read via getValidation")
    skippedRegistries: list[str] = Field(
        default_factory=list,
        description="Registries/records not read, with the reason (never silent)")
    validationIdentityRegistry: Optional[str] = Field(
        None, description="Identity registry the validation registry is wired "
                          "to, when checked without request ids")
    nodes: int
    edges: int


class SearchNodeOut(NodeOut):
    rank: float


class GraphSearchResponse(BaseModel):
    results: list[SearchNodeOut]


class NodeDetailResponse(NodeOut):
    riskDistance: Optional[float] = None
    inbound: list[EdgeOut]
    outbound: list[EdgeOut]


class GraphPathResponse(BaseModel):
    path: list[str]
    distance: Optional[float] = None


class TrustResponse(BaseModel):
    address: str
    nodeId: str
    trust: float
    sybil: bool
    cluster: Optional[int] = None
    riskDistance: Optional[float] = None


class RecomputeClusterOut(BaseModel):
    id: int
    size: int
    conductance: float
    avgTrust: float
    density: float
    members: list[str]


class RecomputeResponse(BaseModel):
    nodes: int
    edges: int
    sybilClusters: list[RecomputeClusterOut]
    contradictions: int
    durationMs: float


class RemediationActionOut(BaseModel):
    type: str
    target: str
    params: dict[str, Any] = Field(default_factory=dict)
    diff: str


class RemediationPlanResponse(BaseModel):
    contradictionId: int
    actions: list[RemediationActionOut]
    diff: str


class AppliedActionOut(RemediationActionOut):
    appliedLocally: bool


class RemediationApplyResponse(BaseModel):
    applied: list[AppliedActionOut]
    onChain: bool
    txHashes: list[str]
    status: str = Field(description="'resolved', or 'partial'/'failed' when "
                                    "applicable on-chain actions errored and "
                                    "the contradiction was left open")
    onChainErrors: Optional[list[str]] = None
    retryable: bool = Field(
        False, description="True when status is partial/failed: re-apply "
                           "is allowed and expected")


class QuarantineResponse(BaseModel):
    seller: str
    quarantined: bool
    nodeId: str
    onChain: bool
    txHashes: list[str] = Field(
        description="Every setSellerDenied tx (one per paying agent)")
    onChainErrors: Optional[list[str]] = None


class FreezeResponse(BaseModel):
    agent: str
    frozen: bool
    nodeId: str
    onChain: bool
    txHashes: list[str]
    onChainErrors: Optional[list[str]] = None


class StressSeedResponse(BaseModel):
    nodes: int
    edges: int
    events: int
    seed: int
    anchors: int
    agents: int
    sybilAgents: int
    sybilRings: int
    sellers: int
    sampleAgent: str
    sampleSeller: str
    sampleSybilAgent: str
    sampleSybilSeller: str
    rogueAgent: str
    attackerSeller: str
    timelineStart: float
    timelineEnd: float
    ringFormationStart: float
    rogueAttackStart: float
    sybilClusters: list[RecomputeClusterOut]
    openContradictions: int
    recomputeMs: float


# -- Time-Travel Incident Replay (/timeline/*) ------------------------------
class TimelineRangeResponse(BaseModel):
    minTs: Optional[str] = Field(None, description="Earliest recorded timestamp (ISO-8601 UTC), null when empty")
    maxTs: Optional[str] = Field(None, description="Latest recorded timestamp (ISO-8601 UTC), null when empty")
    minTsMs: Optional[int] = Field(None, description="minTs as epoch milliseconds")
    maxTsMs: Optional[int] = Field(None, description="maxTs as epoch milliseconds")
    eventCount: int = Field(description="Payment/reputation/etc. events recorded")
    timelineEntries: int = Field(description="eventCount + graph-mutation log entries")


class SybilClusterOut(BaseModel):
    id: int
    size: int
    sybil: bool = True
    conductance: float
    avgTrust: float
    density: float
    members: list[str]


class TimelineContradictionOut(ContradictionOut):
    createdAtMs: Optional[int] = None


class TimelineCounts(BaseModel):
    nodes: int
    edges: int
    events: int
    sybilClusters: int
    contradictions: int


class TimelineSnapshotResponse(BaseModel):
    at: str = Field(description="Snapshot instant (ISO-8601 UTC)")
    atMs: int = Field(description="Snapshot instant as epoch milliseconds")
    nodes: list[NodeOut]
    edges: list[EdgeOut]
    trust: dict[str, float] = Field(description="Trust score by node id, as of `at`")
    sybilClusters: list[SybilClusterOut]
    contradictions: list[TimelineContradictionOut]
    counts: TimelineCounts


class TrustDeltaOut(BaseModel):
    nodeId: str
    label: str
    before: float
    after: float
    delta: float


class TimelineDiffResponse(BaseModel):
    model_config = {"populate_by_name": True}

    from_: str = Field(alias="from")
    to: str
    fromMs: int
    toMs: int
    addedNodes: list[NodeOut]
    removedNodes: list[NodeOut]
    addedEdges: list[EdgeOut]
    removedEdges: list[EdgeOut]
    trustDeltas: list[TrustDeltaOut]
    newContradictions: list[TimelineContradictionOut]
    resolvedContradictions: list[TimelineContradictionOut]
    newSybilClusters: list[SybilClusterOut]


class TimelineEventOut(BaseModel):
    id: str = Field(description="'event:<id>' for payment/reputation events, 'log:<id>' for graph mutations")
    ts: str
    tsMs: int
    kind: str
    type: str = Field(description="Alias of kind")
    entityId: Optional[str] = None
    summary: str
    nodeIds: list[str] = Field(default_factory=list)
    agent: Optional[str] = None
    seller: Optional[str] = None
    amountAtomic: Optional[int] = None
    resourceUrl: Optional[str] = None
    correlationId: Optional[str] = None
    props: dict[str, Any] = Field(default_factory=dict)


class TimelineEventsResponse(BaseModel):
    model_config = {"populate_by_name": True}

    events: list[TimelineEventOut]
    count: int
    total: int
    truncated: bool
    from_: Optional[str] = Field(None, alias="from")
    to: Optional[str] = None
    fromMs: Optional[int] = None
    toMs: Optional[int] = None
