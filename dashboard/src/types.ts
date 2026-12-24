export type NodeType =
  | 'Policy' | 'ContractRule' | 'Agent' | 'Seller' | 'Endpoint' | 'Voucher' | 'Contradiction';
export type EdgeType =
  | 'GOVERNS' | 'PAYS' | 'ENDORSES' | 'EXPOSES' | 'CONTRADICTS' | 'DEPENDS_ON';

export interface GraphNode {
  id: string;
  type: NodeType | string;
  label: string;
  props: Record<string, unknown>;
  trust: number | null;
  sybil: boolean;
  cluster: number | null;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType | string;
  weight: number;
  props: Record<string, unknown>;
}

export interface GraphResponse { nodes: GraphNode[]; edges: GraphEdge[] }
export interface SearchResult extends GraphNode { rank: number }
export interface NodeDetail {
  node: GraphNode;
  inbound: GraphEdge[];
  outbound: GraphEdge[];
  trust: number | null;
  cluster: number | null;
}
export interface PathResponse { path: string[]; distance: number | null }

export type ContradictionKind =
  | 'policy_contract_drift' | 'endpoint_mismatch' | 'orphaned_reference' | 'reputation_behavior';

export interface Contradiction {
  id: number;
  kind: ContradictionKind | string;
  severity: string;
  title: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
  diff: string;
  nodeIds: string[];
  status: string;
  createdAt: string;
}

export interface RemediationAction {
  type: 'tighten_cap' | 'quarantine_seller' | 'freeze_agent' | 'update_endpoint' | 'remove_orphan' | string;
  target: string;
  params: Record<string, unknown>;
  diff: string;
}
export interface RemediationPlan {
  contradictionId: number;
  actions: RemediationAction[];
  diff: string;
}
export interface RemediationApplyResult {
  applied: unknown[];
  onChain: boolean;
  txHashes: string[];
  /** 'resolved', or 'partial'/'failed' when on-chain actions errored and
   *  the contradiction was left open for retry. */
  status: string;
  onChainErrors?: string[];
  retryable?: boolean;
}

export interface GraphStats {
  nodes?: number;
  edges?: number;
  nodesByType?: Record<string, number>;
  edgesByType?: Record<string, number>;
  openContradictions?: number;
  sybilClusters?: unknown[];
  [key: string]: unknown;
}

export interface RecomputeResult {
  nodes: number;
  edges: number;
  sybilClusters: unknown[];
  durationMs: number;
}

export type ChaosScenario =
  | 'normal' | 'rogue-loop' | 'rogue-injection' | 'price-spike' | 'sybil-ring';

export interface ChaosReport {
  scenario: string;
  attempts: number;
  allowed: number;
  blocked: number;
  blocksByReason: Record<string, number>;
  details: unknown[];
}

/** Normalized view of gateway GET /admin/state (gateway shape is tolerant-parsed). */
export interface AgentBudget {
  address: string;
  frozen: boolean;
  spentHourlyUsd: number | null;
  hourlyCapUsd: number | null;
  spentDailyUsd: number | null;
  dailyCapUsd: number | null;
  perTxCapUsd: number | null;
  raw: Record<string, unknown>;
}

export interface VoucherEscrow {
  id: string;
  agent: string | null;
  seller: string | null;
  maxAmountUsd: number | null;
  settledAmountUsd: number | null;
  cumulativeAmountUsd: number | null;
  sequence: string | null;
  closed: boolean;
  raw: Record<string, unknown>;
}

export interface AdminState {
  agents: AgentBudget[];
  escrows: VoucherEscrow[];
  counters: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface HealthResponse {
  status: string;
  service?: string;
  [key: string]: unknown;
}

/* ---- Upgrade 3: Time-Travel Incident Replay (graph-engine /timeline/*) ---- */

export interface TimelineRange {
  /** ISO timestamps; null when the engine has recorded no events yet. */
  minTs: string | null;
  maxTs: string | null;
  eventCount: number;
}

export interface SybilCluster {
  id: string;
  nodeIds: string[];
  size: number;
}

export interface TimelineSnapshot {
  at: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Per-node trust as of `at`, keyed by node id (already merged into nodes). */
  trust: Record<string, number>;
  sybilClusters: SybilCluster[];
  contradictions: Contradiction[];
  counts: { nodes: number; edges: number; sybilClusters: number; contradictions: number };
}

export interface TimelineNodeRef { id: string; label: string; type: string }
export interface TimelineEdgeRef { id: string; source: string | null; target: string | null; type: string }
export interface TrustDelta {
  nodeId: string;
  label: string;
  from: number | null;
  to: number | null;
  delta: number;
}

export interface TimelineDiff {
  from: string | null;
  to: string | null;
  addedNodes: TimelineNodeRef[];
  removedNodes: TimelineNodeRef[];
  addedEdges: TimelineEdgeRef[];
  removedEdges: TimelineEdgeRef[];
  trustDeltas: TrustDelta[];
  newContradictions: Contradiction[];
  resolvedContradictions: Contradiction[];
  newSybilClusters: SybilCluster[];
}

export interface TimelineEvent {
  id: string;
  ts: string;
  type: string;
  summary: string;
  nodeIds: string[];
  raw: Record<string, unknown>;
}

/* ---- Upgrade 4: HITL Step-Up Approval Queue (gateway /admin/approvals) ---- */

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | string;

export interface ApprovalRequest {
  id: string;
  agent: string;
  seller: string;
  /** Normalized USD amount; null when the gateway sent no usable amount. */
  amountUsd: number | null;
  /** Raw amount exactly as sent (atomic string or USD), for display/audit. */
  amountRaw: string | null;
  resource: string | null;
  tool: string | null;
  trustScore: number | null;
  reason: string;
  createdAt: string | null;
  expiresAt: string | null;
  status: ApprovalStatus;
  raw: Record<string, unknown>;
}

export interface ApprovalAuditEntry {
  id: string;
  approvalId: string;
  decision: 'approved' | 'rejected' | 'expired' | string;
  reason: string | null;
  actor: string | null;
  agent: string | null;
  seller: string | null;
  amountUsd: number | null;
  resource: string | null;
  tool: string | null;
  decidedAt: string | null;
  raw: Record<string, unknown>;
}
