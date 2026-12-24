import type {
  AdminState, AgentBudget, ApprovalAuditEntry, ApprovalRequest, ChaosReport,
  ChaosScenario, Contradiction, GraphEdge, GraphNode, GraphResponse,
  GraphStats, HealthResponse, NodeDetail, PathResponse, RecomputeResult,
  RemediationApplyResult, RemediationPlan, SearchResult, SybilCluster,
  TimelineDiff, TimelineEdgeRef, TimelineEvent, TimelineNodeRef,
  TimelineRange, TimelineSnapshot, TrustDelta, VoucherEscrow,
} from './types';

export interface ApiConfig {
  gatewayUrl: string;
  graphUrl: string;
  adminToken: string;
  telemetryToken: string;
}

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

// WARNING: VITE_* values are baked into the browser bundle at build time.
// The admin/telemetry tokens below are therefore public to anyone who can
// load the dashboard — acceptable only for the local dev demo (loopback
// ports, well-known dev tokens). Production needs a backend-for-frontend
// with real session auth; never bake a real ADMIN_TOKEN into a bundle.
export const defaultConfig: ApiConfig = {
  // Same-origin reverse proxies keep the browser independent of the
  // sandbox/host port mapping. Explicit VITE_* URLs remain supported for
  // legacy deployments.
  gatewayUrl: (env.VITE_GATEWAY_URL || '/gateway').replace(/\/$/, ''),
  graphUrl: (env.VITE_GRAPH_URL || '/graph-engine').replace(/\/$/, ''),
  adminToken: env.VITE_ADMIN_TOKEN || 'aegis-dev-admin-token',
  telemetryToken: env.VITE_TELEMETRY_TOKEN || 'aegis-dev-telemetry-token',
};

export class ApiError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  constructor(status: number, url: string, body: string) {
    super(status === 0
      ? `Network error reaching ${url} — is the service running?`
      : `HTTP ${status} from ${url}${body ? `: ${body.slice(0, 300)}` : ''}`);
    this.name = 'ApiError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
  get isOffline(): boolean { return this.status === 0; }
}

type FetchFn = typeof fetch;

interface RequestOpts {
  method?: string;
  body?: unknown;
  admin?: boolean;
  signal?: AbortSignal;
}

/**
 * Money fields in gateway state may be USD numbers or atomic-unit strings
 * (USDC 6dp). Values above 1000 are treated as atomic units.
 */
export function toUsd(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.abs(n) > 1000 ? n / 1_000_000 : n;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function asArray(v: unknown): unknown[] { return Array.isArray(v) ? v : []; }
function pick(rec: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (rec[k] !== undefined && rec[k] !== null) return rec[k];
  return undefined;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asString(v: unknown): string | null {
  if (typeof v === 'string' && v !== '') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/**
 * Parse a timestamp that may be ISO, unix seconds, or unix milliseconds
 * (number or numeric string) into an ISO string. Null when unparseable.
 */
export function parseTimestampToIso(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    const ms = n < 1e12 ? n * 1000 : n; // seconds vs milliseconds
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

export function normalizeGraphNode(rawInput: unknown): GraphNode {
  const r = asRecord(rawInput);
  const id = String(pick(r, ['id', 'nodeId', 'address']) ?? 'unknown');
  return {
    id,
    type: String(r.type ?? 'Agent'),
    label: String(r.label ?? r.name ?? id),
    props: asRecord(r.props),
    trust: asNumber(r.trust),
    sybil: Boolean(r.sybil),
    cluster: asNumber(r.cluster),
  };
}

export function normalizeGraphEdge(rawInput: unknown): GraphEdge {
  const r = asRecord(rawInput);
  const source = String(pick(r, ['source', 'from', 'src']) ?? '');
  const target = String(pick(r, ['target', 'to', 'dst']) ?? '');
  return {
    id: String(r.id ?? `${source}->${target}:${String(r.type ?? 'PAYS')}`),
    source,
    target,
    type: String(r.type ?? 'PAYS'),
    weight: asNumber(r.weight) ?? 1,
    props: asRecord(r.props),
  };
}

/**
 * "showing X of N" label for the graph panel: the /graph snapshot is
 * capped by `limit`, so compare what came back against /stats totals
 * instead of presenting a truncated graph as the whole graph.
 */
export function graphCountsLabel(
  shownNodes: number, totalNodes: number | null | undefined,
  shownEdges: number, totalEdges: number | null | undefined,
): string {
  const nodes = totalNodes != null && totalNodes > shownNodes
    ? `showing ${shownNodes} of ${totalNodes} nodes (truncated)`
    : `${shownNodes} nodes`;
  const edges = totalEdges != null && totalEdges > shownEdges
    ? `showing ${shownEdges} of ${totalEdges} edges (truncated)`
    : `${shownEdges} edges`;
  return `${nodes} · ${edges}`;
}

export function normalizeContradiction(rawInput: unknown): Contradiction {
  const r = asRecord(rawInput);
  const nodeIdsRaw = pick(r, ['nodeIds', 'nodes', 'node_ids']);
  return {
    id: asNumber(r.id) ?? 0,
    kind: String(r.kind ?? 'unknown'),
    severity: String(r.severity ?? 'medium'),
    title: String(r.title ?? r.kind ?? `Contradiction ${String(r.id ?? '')}`),
    expected: asRecord(r.expected),
    actual: asRecord(r.actual),
    diff: String(r.diff ?? ''),
    nodeIds: asArray(nodeIdsRaw).map((n) => String(asRecord(n).id ?? n)),
    status: String(r.status ?? 'open'),
    createdAt: parseTimestampToIso(pick(r, ['createdAt', 'created_at', 'ts'])) ?? '',
  };
}

export function normalizeSybilClusters(rawInput: unknown): SybilCluster[] {
  return asArray(rawInput).map((entry, i) => {
    if (Array.isArray(entry)) {
      const nodeIds = entry.map((n) => String(asRecord(n).id ?? n));
      return { id: `cluster-${i}`, nodeIds, size: nodeIds.length };
    }
    const r = asRecord(entry);
    const members = pick(r, ['nodeIds', 'members', 'nodes', 'node_ids', 'agents']);
    const nodeIds = asArray(members).map((n) => String(asRecord(n).id ?? n));
    return {
      id: String(pick(r, ['id', 'cluster', 'clusterId', 'label']) ?? `cluster-${i}`),
      nodeIds,
      size: asNumber(pick(r, ['size', 'count'])) ?? nodeIds.length,
    };
  });
}

/* ---- Upgrade 3: timeline normalization (graph-engine /timeline/*) ---- */

export function normalizeTimelineRange(rawInput: unknown): TimelineRange {
  const r = asRecord(rawInput);
  return {
    minTs: parseTimestampToIso(pick(r, ['minTs', 'min', 'minAt', 'start', 'from', 'earliest'])),
    maxTs: parseTimestampToIso(pick(r, ['maxTs', 'max', 'maxAt', 'end', 'to', 'latest'])),
    eventCount: asNumber(pick(r, ['eventCount', 'events', 'count', 'total'])) ?? 0,
  };
}

export function normalizeTimelineSnapshot(rawInput: unknown, requestedAt?: string): TimelineSnapshot {
  const r = asRecord(rawInput);
  const at = parseTimestampToIso(pick(r, ['at', 'ts', 'timestamp'])) ?? requestedAt ?? new Date().toISOString();
  const nodes = asArray(r.nodes).map(normalizeGraphNode);
  const edges = asArray(r.edges).map(normalizeGraphEdge);
  const contradictions = asArray(r.contradictions).map(normalizeContradiction);
  const sybilClusters = normalizeSybilClusters(pick(r, ['sybilClusters', 'clusters', 'sybil_clusters']));

  // trust may be a {nodeId: score} map or a list of {id|nodeId, trust|score}.
  const trust: Record<string, number> = {};
  const trustRaw = pick(r, ['trust', 'trustScores', 'trustByNode']);
  if (Array.isArray(trustRaw)) {
    for (const entry of trustRaw) {
      const e = asRecord(entry);
      const id = asString(pick(e, ['id', 'nodeId', 'address']));
      const score = asNumber(pick(e, ['trust', 'score', 'value']));
      if (id && score !== null) trust[id] = score;
    }
  } else {
    for (const [id, v] of Object.entries(asRecord(trustRaw))) {
      const score = asNumber(asRecord(v).trust ?? v);
      if (score !== null) trust[id] = score;
    }
  }

  // Merge snapshot state into the nodes so the existing canvas renderer
  // (sybil hulls/rings, trust tooltip) shows the graph exactly as of T.
  const contradictedIds = new Set(contradictions.flatMap((c) => c.nodeIds));
  const clusterByNode = new Map<string, number>();
  sybilClusters.forEach((cluster, idx) => {
    const numeric = asNumber(cluster.id.replace(/^cluster-/, ''));
    for (const nodeId of cluster.nodeIds) clusterByNode.set(nodeId, numeric ?? idx);
  });
  for (const node of nodes) {
    if (trust[node.id] !== undefined) node.trust = trust[node.id];
    else if (node.trust !== null) trust[node.id] = node.trust;
    if (clusterByNode.has(node.id)) {
      node.sybil = true;
      if (node.cluster === null) node.cluster = clusterByNode.get(node.id) ?? null;
    }
    if (contradictedIds.has(node.id) || node.type === 'Contradiction') {
      node.props = { ...node.props, contradiction: true };
    }
  }

  const countsRaw = asRecord(pick(r, ['counts']) ?? {});
  return {
    at,
    nodes,
    edges,
    trust,
    sybilClusters,
    contradictions,
    counts: {
      nodes: asNumber(countsRaw.nodes) ?? nodes.length,
      edges: asNumber(countsRaw.edges) ?? edges.length,
      sybilClusters: asNumber(pick(countsRaw, ['sybilClusters', 'clusters'])) ?? sybilClusters.length,
      contradictions: asNumber(countsRaw.contradictions) ?? contradictions.length,
    },
  };
}

function normalizeNodeRefs(rawInput: unknown): TimelineNodeRef[] {
  return asArray(rawInput).map((entry) => {
    if (typeof entry === 'string') return { id: entry, label: entry, type: 'Agent' };
    const r = asRecord(entry);
    const id = String(pick(r, ['id', 'nodeId', 'address']) ?? 'unknown');
    return { id, label: String(r.label ?? r.name ?? id), type: String(r.type ?? 'Agent') };
  });
}

function normalizeEdgeRefs(rawInput: unknown): TimelineEdgeRef[] {
  return asArray(rawInput).map((entry) => {
    if (typeof entry === 'string') return { id: entry, source: null, target: null, type: 'PAYS' };
    const e = normalizeGraphEdge(entry);
    return { id: e.id, source: e.source || null, target: e.target || null, type: e.type };
  });
}

function normalizeTrustDeltas(rawInput: unknown): TrustDelta[] {
  const out: TrustDelta[] = [];
  const push = (nodeId: string, label: string, from: number | null, to: number | null, delta: number | null) => {
    const d = delta ?? (from !== null && to !== null ? to - from : null);
    if (d === null || !Number.isFinite(d)) return;
    out.push({ nodeId, label, from, to, delta: d });
  };
  if (Array.isArray(rawInput)) {
    for (const entry of rawInput) {
      const r = asRecord(entry);
      const nodeId = String(pick(r, ['nodeId', 'id', 'address']) ?? 'unknown');
      push(
        nodeId,
        String(r.label ?? r.name ?? nodeId),
        asNumber(pick(r, ['from', 'before', 'previous', 'oldTrust'])),
        asNumber(pick(r, ['to', 'after', 'current', 'newTrust'])),
        asNumber(r.delta),
      );
    }
  } else {
    for (const [nodeId, v] of Object.entries(asRecord(rawInput))) {
      if (typeof v === 'number') push(nodeId, nodeId, null, null, v);
      else {
        const r = asRecord(v);
        push(
          nodeId,
          String(r.label ?? nodeId),
          asNumber(pick(r, ['from', 'before', 'previous', 'oldTrust'])),
          asNumber(pick(r, ['to', 'after', 'current', 'newTrust'])),
          asNumber(r.delta),
        );
      }
    }
  }
  return out;
}

export function normalizeTimelineDiff(rawInput: unknown): TimelineDiff {
  const r = asRecord(rawInput);
  return {
    from: parseTimestampToIso(pick(r, ['from', 'fromTs', 'start'])),
    to: parseTimestampToIso(pick(r, ['to', 'toTs', 'end'])),
    addedNodes: normalizeNodeRefs(pick(r, ['addedNodes', 'nodesAdded'])),
    removedNodes: normalizeNodeRefs(pick(r, ['removedNodes', 'nodesRemoved'])),
    addedEdges: normalizeEdgeRefs(pick(r, ['addedEdges', 'edgesAdded'])),
    removedEdges: normalizeEdgeRefs(pick(r, ['removedEdges', 'edgesRemoved'])),
    trustDeltas: normalizeTrustDeltas(pick(r, ['trustDeltas', 'trustChanges', 'trust'])),
    newContradictions: asArray(pick(r, ['newContradictions', 'contradictionsAdded'])).map(normalizeContradiction),
    resolvedContradictions: asArray(pick(r, ['resolvedContradictions', 'contradictionsResolved'])).map(normalizeContradiction),
    newSybilClusters: normalizeSybilClusters(pick(r, ['newSybilClusters', 'sybilClustersAdded'])),
  };
}

export function normalizeTimelineEvents(rawInput: unknown): TimelineEvent[] {
  const list = Array.isArray(rawInput) ? rawInput : asArray(asRecord(rawInput).events);
  return list
    .map((entry, i) => {
      const r = asRecord(entry);
      const ts = parseTimestampToIso(pick(r, ['ts', 'at', 'timestamp', 'createdAt', 'time'])) ?? '';
      const type = String(pick(r, ['type', 'kind', 'event']) ?? 'event');
      const nodeIdsRaw = pick(r, ['nodeIds', 'nodes']);
      const summary = asString(pick(r, ['summary', 'title', 'description', 'message']))
        ?? [type, asString(pick(r, ['agent', 'seller', 'nodeId', 'id']))].filter(Boolean).join(' · ');
      return {
        id: String(pick(r, ['id', 'eventId', 'correlationId']) ?? `${ts}-${i}`),
        ts,
        type,
        summary,
        nodeIds: asArray(nodeIdsRaw).map((n) => String(asRecord(n).id ?? n)),
        raw: r,
      };
    })
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

/* ---- Upgrade 4: HITL approval normalization (gateway /admin/approvals) ---- */

/**
 * Amount precedence: explicit amountUsd > amountAtomic (USDC 6dp) >
 * amount. A bare integer-string `amount` follows the x402 wire format
 * (atomic units, e.g. "45000000" = $45); a decimal string or a plain
 * number is treated as USD (large numbers fall back to atomic via toUsd).
 */
function approvalAmountUsd(r: Record<string, unknown>): number | null {
  const usd = asNumber(pick(r, ['amountUsd', 'usdAmount', 'amountUSD']));
  if (usd !== null) return usd;
  const atomic = asNumber(pick(r, ['amountAtomic', 'atomicAmount']));
  if (atomic !== null) return atomic / 1_000_000;
  const amount = pick(r, ['amount', 'value']);
  if (typeof amount === 'string' && /^-?\d+$/.test(amount.trim())) {
    return Number(amount) / 1_000_000;
  }
  return toUsd(amount);
}

function approvalResource(r: Record<string, unknown>): string | null {
  const resource = pick(r, ['resource', 'resourceUrl', 'url', 'endpoint']);
  if (typeof resource === 'string') return resource;
  const rec = asRecord(resource);
  return asString(pick(rec, ['url', 'name', 'description']));
}

function approvalReason(r: Record<string, unknown>): string {
  const reason = pick(r, ['reason', 'trigger', 'detail']);
  if (typeof reason === 'string') return reason;
  const reasons = pick(r, ['reasons']);
  if (Array.isArray(reasons)) return reasons.map(String).join('; ');
  return 'Step-up approval required';
}

export function normalizeApproval(rawInput: unknown): ApprovalRequest {
  const r = asRecord(rawInput);
  return {
    id: String(pick(r, ['id', 'approvalId', 'requestId']) ?? 'unknown'),
    agent: String(pick(r, ['agent', 'agentAddress', 'payer', 'from']) ?? 'unknown agent'),
    seller: String(pick(r, ['seller', 'sellerAddress', 'payTo', 'to']) ?? 'unknown seller'),
    amountUsd: approvalAmountUsd(r),
    amountRaw: asString(pick(r, ['amount', 'amountAtomic', 'amountUsd'])),
    resource: approvalResource(r),
    tool: asString(pick(r, ['tool', 'toolName'])),
    trustScore: asNumber(pick(r, ['trustScore', 'trust', 'agentTrust', 'score'])),
    reason: approvalReason(r),
    createdAt: parseTimestampToIso(pick(r, ['createdAt', 'created_at', 'ts', 'requestedAt'])),
    expiresAt: parseTimestampToIso(pick(r, ['expiresAt', 'expires_at', 'expiry', 'validBefore', 'deadline'])),
    status: String(r.status ?? 'pending'),
    raw: r,
  };
}

export function normalizeApprovals(rawInput: unknown): ApprovalRequest[] {
  const r = asRecord(rawInput);
  const list = Array.isArray(rawInput)
    ? rawInput
    : asArray(pick(r, ['approvals', 'pending', 'items', 'queue', 'requests']));
  return list.map(normalizeApproval);
}

export function normalizeApprovalAudit(rawInput: unknown): ApprovalAuditEntry[] {
  const r = asRecord(rawInput);
  const list = Array.isArray(rawInput)
    ? rawInput
    : asArray(pick(r, ['audit', 'entries', 'decisions', 'log', 'items']));
  return list.map((entry, i) => {
    const e = asRecord(entry);
    const approval = asRecord(pick(e, ['approval', 'request']) ?? {});
    const merged = { ...approval, ...e };
    const rawDecision = String(pick(e, ['decision', 'action', 'status', 'outcome']) ?? '').toLowerCase();
    const decision = rawDecision.startsWith('approv') || rawDecision === 'allow' || rawDecision === 'allowed'
      ? 'approved'
      : rawDecision.startsWith('reject') || rawDecision.startsWith('den') || rawDecision === 'block' || rawDecision === 'blocked'
        ? 'rejected'
        : rawDecision.startsWith('expir') || rawDecision === 'timeout'
          ? 'expired'
          : rawDecision || 'unknown';
    return {
      id: String(pick(e, ['id', 'auditId', 'entryId']) ?? `audit-${i}`),
      approvalId: String(pick(e, ['approvalId', 'requestId']) ?? pick(approval, ['id', 'approvalId']) ?? 'unknown'),
      decision,
      reason: asString(pick(e, ['reason', 'decisionReason', 'note'])),
      actor: asString(pick(e, ['actor', 'decidedBy', 'operator', 'by'])),
      agent: asString(pick(merged, ['agent', 'agentAddress', 'payer', 'from'])),
      seller: asString(pick(merged, ['seller', 'sellerAddress', 'payTo', 'to'])),
      amountUsd: approvalAmountUsd(merged),
      resource: approvalResource(merged),
      tool: asString(pick(merged, ['tool', 'toolName'])),
      decidedAt: parseTimestampToIso(pick(e, ['decidedAt', 'at', 'ts', 'createdAt', 'timestamp'])),
      raw: e,
    };
  });
}

export function normalizeAdminState(rawInput: unknown): AdminState {
  const raw = asRecord(rawInput);
  // agents may be an array or a map keyed by address
  let agentList: Record<string, unknown>[] = [];
  // Live gateway shape: spend.agents map + ledger.escrows (see /admin/state).
  const spendAgents = asRecord(asRecord(raw.spend).agents);
  if (Object.keys(spendAgents).length) {
    agentList = Object.entries(spendAgents).map(([address, v]) => ({ address, ...asRecord(v) }));
  } else if (Array.isArray(raw.agents)) {
    agentList = raw.agents.map(asRecord);
  } else if (raw.agents && typeof raw.agents === 'object') {
    agentList = Object.entries(raw.agents as Record<string, unknown>).map(([address, v]) => ({
      address, ...asRecord(v),
    }));
  }
  const agents: AgentBudget[] = agentList.map((a) => {
    const caps = asRecord(pick(a, ['caps', 'limits']) ?? {});
    const spent = asRecord(pick(a, ['spent', 'spend', 'windows', 'spendWindows']) ?? {});
    return {
      address: String(pick(a, ['address', 'agent', 'wallet', 'id']) ?? 'unknown'),
      frozen: Boolean(pick(a, ['frozen', 'isFrozen']) ?? false),
      spentHourlyUsd: toUsd(pick(a, ['spentHourlyUsd', 'spentLastHourAtomic', 'spentLastHour', 'spentHourly', 'hourlySpent', 'hourlySpentAtomic']) ?? pick(spent, ['hourly', 'lastHour', 'hour'])),
      hourlyCapUsd: toUsd(pick(a, ['hourlyCapUsd', 'hourlyCap', 'hourlyCapAtomic']) ?? pick(caps, ['hourly', 'hourlyCap'])),
      spentDailyUsd: toUsd(pick(a, ['spentDailyUsd', 'spentLastDayAtomic', 'spentLastDay', 'spentDaily', 'dailySpent', 'dailySpentAtomic']) ?? pick(spent, ['daily', 'lastDay', 'day'])),
      dailyCapUsd: toUsd(pick(a, ['dailyCapUsd', 'dailyCap', 'dailyCapAtomic']) ?? pick(caps, ['daily', 'dailyCap'])),
      perTxCapUsd: toUsd(pick(a, ['perTxCapUsd', 'perTxCap', 'perTxCapAtomic']) ?? pick(caps, ['perTx', 'perTxCap'])),
      raw: a,
    };
  });

  const escrowSource = pick(raw, ['escrows', 'voucherEscrows', 'vouchers']) ?? asRecord(raw.ledger).escrows;
  let escrowList: Record<string, unknown>[] = [];
  if (Array.isArray(escrowSource)) escrowList = escrowSource.map(asRecord);
  else if (escrowSource && typeof escrowSource === 'object') {
    escrowList = Object.entries(escrowSource as Record<string, unknown>).map(([id, v]) => ({ id, ...asRecord(v) }));
  }
  const escrows: VoucherEscrow[] = escrowList.map((e) => ({
    id: String(pick(e, ['id', 'escrowId']) ?? '?'),
    agent: (pick(e, ['agent']) as string | undefined) ?? null,
    seller: (pick(e, ['seller']) as string | undefined) ?? null,
    maxAmountUsd: toUsd(pick(e, ['maxAmountUsd', 'maxAmount'])),
    settledAmountUsd: toUsd(pick(e, ['settledAmountUsd', 'settledAmount'])),
    cumulativeAmountUsd: toUsd(pick(e, ['cumulativeAmountUsd', 'cumulativeAmount', 'accumulated', 'settledAmount'])),
    sequence: pick(e, ['sequence', 'lastSequence']) !== undefined ? String(pick(e, ['sequence', 'lastSequence'])) : null,
    closed: Boolean(pick(e, ['closed']) ?? false),
    raw: e,
  }));

  return { agents, escrows, counters: asRecord(raw.counters ?? {}), raw };
}

export interface ApiClient {
  config: ApiConfig;
  graphHealth(signal?: AbortSignal): Promise<HealthResponse>;
  gatewayHealth(signal?: AbortSignal): Promise<HealthResponse>;
  graph(limit?: number, types?: string[], signal?: AbortSignal): Promise<GraphResponse>;
  search(q: string, limit?: number, signal?: AbortSignal): Promise<SearchResult[]>;
  node(id: string, signal?: AbortSignal): Promise<NodeDetail>;
  path(from: string, to: string, signal?: AbortSignal): Promise<PathResponse>;
  contradictions(status?: string, signal?: AbortSignal): Promise<Contradiction[]>;
  remediationPlan(contradictionId: number): Promise<RemediationPlan>;
  remediationApply(contradictionId: number): Promise<RemediationApplyResult>;
  stats(signal?: AbortSignal): Promise<GraphStats>;
  recompute(): Promise<RecomputeResult>;
  adminState(signal?: AbortSignal): Promise<AdminState>;
  freeze(agent: string): Promise<unknown>;
  unfreeze(agent: string): Promise<unknown>;
  settleBatch(escrowId: string): Promise<unknown>;
  chaos(scenario: ChaosScenario): Promise<ChaosReport>;
  // Upgrade 3 — time-travel replay (graph-engine)
  timelineRange(signal?: AbortSignal): Promise<TimelineRange>;
  timelineSnapshot(atIso: string, signal?: AbortSignal): Promise<TimelineSnapshot>;
  timelineDiff(fromIso: string, toIso: string, signal?: AbortSignal): Promise<TimelineDiff>;
  timelineEvents(fromIso: string, toIso: string, limit?: number, signal?: AbortSignal): Promise<TimelineEvent[]>;
  // Upgrade 4 — HITL step-up approvals (gateway, admin token)
  approvals(signal?: AbortSignal): Promise<ApprovalRequest[]>;
  approveApproval(id: string, reason?: string): Promise<unknown>;
  rejectApproval(id: string, reason?: string): Promise<unknown>;
  approvalAudit(signal?: AbortSignal): Promise<ApprovalAuditEntry[]>;
}

export function createApiClient(config: ApiConfig = defaultConfig, fetchFn: FetchFn = fetch): ApiClient {
  async function request<T>(base: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const url = `${base}${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.admin) headers['x-admin-token'] = config.adminToken;
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError(0, url, err instanceof Error ? err.message : String(err));
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new ApiError(res.status, url, text);
    if (!text) return undefined as T;
    try { return JSON.parse(text) as T; } catch { return text as T; }
  }

  const graph = (p: string, o?: RequestOpts) => request<never>(config.graphUrl, p, o);
  const gw = (p: string, o?: RequestOpts) => request<never>(config.gatewayUrl, p, o);

  return {
    config,
    graphHealth: (signal) => graph('/health', { signal }),
    gatewayHealth: (signal) => gw('/health', { signal }),
    graph: async (limit = 5000, types, signal) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (types && types.length) qs.set('types', types.join(','));
      const data = asRecord(await graph(`/graph?${qs.toString()}`, { signal }));
      return {
        nodes: asArray(data.nodes).map(normalizeGraphNode),
        edges: asArray(data.edges).map(normalizeGraphEdge),
      };
    },
    search: async (q, limit = 50, signal) => {
      const qs = new URLSearchParams({ q, limit: String(limit) });
      const data = asRecord(await graph(`/graph/search?${qs.toString()}`, { signal }));
      return asArray(data.results).map((n) => ({
        ...normalizeGraphNode(n),
        rank: asNumber(asRecord(n).rank) ?? 0,
      }));
    },
    node: async (id, signal) => {
      const data = asRecord(await graph(`/graph/node/${encodeURIComponent(id)}`, { signal }));
      // Engine may return {node, inbound, outbound} or a flat node with edges.
      const nodeRec = asRecord(data.node ?? data);
      const edgesOf = (v: unknown) => asArray(v).map(normalizeGraphEdge);
      const allEdges = edgesOf(data.edges);
      return {
        node: {
          id: String(nodeRec.id ?? id), type: String(nodeRec.type ?? 'Agent'),
          label: String(nodeRec.label ?? nodeRec.id ?? id), props: asRecord(nodeRec.props),
          trust: typeof (data.trust ?? nodeRec.trust) === 'number' ? (data.trust ?? nodeRec.trust) as number : null,
          sybil: Boolean(nodeRec.sybil),
          cluster: typeof (data.cluster ?? nodeRec.cluster) === 'number' ? (data.cluster ?? nodeRec.cluster) as number : null,
        },
        inbound: data.inbound ? edgesOf(data.inbound) : allEdges.filter((e) => e.target === id),
        outbound: data.outbound ? edgesOf(data.outbound) : allEdges.filter((e) => e.source === id),
        trust: typeof data.trust === 'number' ? data.trust : null,
        cluster: typeof data.cluster === 'number' ? data.cluster : null,
      };
    },
    path: async (from, to, signal) => {
      const qs = new URLSearchParams({ from, to });
      const data = asRecord(await graph(`/graph/path?${qs.toString()}`, { signal }));
      return {
        path: asArray(data.path).map(String),
        distance: typeof data.distance === 'number' ? data.distance : null,
      };
    },
    contradictions: async (status = 'open', signal) => {
      const qs = new URLSearchParams({ status });
      const data = asRecord(await graph(`/contradictions?${qs.toString()}`, { signal }));
      // Engine sends createdAt as epoch seconds (float); normalize to the
      // ISO string the UI types promise instead of casting raw JSON.
      return asArray(data.contradictions).map(normalizeContradiction);
    },
    remediationPlan: (contradictionId) =>
      graph('/remediation/plan', { method: 'POST', body: { contradictionId }, admin: true }),
    remediationApply: (contradictionId) =>
      graph('/remediation/apply', { method: 'POST', body: { contradictionId }, admin: true }),
    stats: (signal) => graph('/stats', { signal }),
    recompute: () => graph('/analytics/recompute', { method: 'POST', body: {}, admin: true }),
    adminState: async (signal) => normalizeAdminState(await gw('/admin/state', { admin: true, signal })),
    freeze: (agent) => gw('/admin/freeze', { method: 'POST', body: { agent }, admin: true }),
    unfreeze: (agent) => gw('/admin/unfreeze', { method: 'POST', body: { agent }, admin: true }),
    settleBatch: (escrowId) => gw('/admin/settle-batch', { method: 'POST', body: { escrowId }, admin: true }),
    chaos: (scenario) => gw(`/chaos/${scenario}`, { method: 'POST', body: {}, admin: true }),
    timelineRange: async (signal) => normalizeTimelineRange(await graph('/timeline/range', { signal })),
    timelineSnapshot: async (atIso, signal) => {
      const qs = new URLSearchParams({ at: atIso });
      return normalizeTimelineSnapshot(await graph(`/timeline/snapshot?${qs.toString()}`, { signal }), atIso);
    },
    timelineDiff: async (fromIso, toIso, signal) => {
      const qs = new URLSearchParams({ from: fromIso, to: toIso });
      return normalizeTimelineDiff(await graph(`/timeline/diff?${qs.toString()}`, { signal }));
    },
    timelineEvents: async (fromIso, toIso, limit = 50, signal) => {
      const qs = new URLSearchParams({ from: fromIso, to: toIso, limit: String(limit) });
      return normalizeTimelineEvents(await graph(`/timeline/events?${qs.toString()}`, { signal }));
    },
    approvals: async (signal) => normalizeApprovals(await gw('/admin/approvals', { admin: true, signal })),
    approveApproval: (id, reason) =>
      gw(`/admin/approvals/${encodeURIComponent(id)}/approve`, {
        method: 'POST', body: reason?.trim() ? { reason: reason.trim() } : {}, admin: true,
      }),
    rejectApproval: (id, reason) =>
      gw(`/admin/approvals/${encodeURIComponent(id)}/reject`, {
        method: 'POST', body: reason?.trim() ? { reason: reason.trim() } : {}, admin: true,
      }),
    approvalAudit: async (signal) =>
      normalizeApprovalAudit(await gw('/admin/approvals/audit', { admin: true, signal })),
  };
}

export const api: ApiClient = createApiClient();

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
