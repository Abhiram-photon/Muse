import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ApiError, createApiClient, normalizeApprovalAudit, normalizeApprovals,
  normalizeTimelineDiff, normalizeTimelineRange, normalizeTimelineSnapshot,
  parseTimestampToIso, type ApiClient,
} from '../src/api';
import { advanceTime, clampTime, scrubPercent, stepTime, summarizeDiff } from '../src/timeline';
import { approvalUrgency, formatCountdown, isExpired } from '../src/approvals';
import { TimelinePanel } from '../src/components/TimelinePanel';
import { ApprovalsPanel } from '../src/components/ApprovalsPanel';
import type { ApprovalRequest, TimelineSnapshot } from '../src/types';

const config = {
  gatewayUrl: 'http://localhost:4021',
  graphUrl: 'http://localhost:8000',
  adminToken: 'test-admin',
  telemetryToken: 'test-telemetry',
};

function mockFetch(body: unknown, status = 200) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  })) as unknown as typeof fetch;
}

/* ---------- scrubber state / play-pause / speed logic ---------- */

describe('replay scrubber logic', () => {
  const min = 1_000_000;
  const max = min + 3_600_000; // 1h of history

  it('clamps and steps by 1% of range', () => {
    expect(clampTime(min - 5, min, max)).toBe(min);
    expect(clampTime(max + 5, min, max)).toBe(max);
    expect(stepTime(min, min, max, 1)).toBe(min + 36_000);
    expect(stepTime(min, min, max, -1)).toBe(min);
    expect(stepTime(max, min, max, 1)).toBe(max);
    expect(scrubPercent(min + 1_800_000, min, max)).toBe(50);
  });

  it('1x traverses the full range in 60s; speed scales the rate', () => {
    // 30s wall at 1x = half the range
    expect(advanceTime(min, min, max, 30_000, 1)).toEqual({ positionMs: min + 1_800_000, ended: false });
    // 15s wall at 2x = same distance; 60s at 0.5x too; 7.5s at 4x too
    expect(advanceTime(min, min, max, 15_000, 2).positionMs).toBe(min + 1_800_000);
    expect(advanceTime(min, min, max, 60_000, 0.5).positionMs).toBe(min + 1_800_000);
    expect(advanceTime(min, min, max, 7_500, 4).positionMs).toBe(min + 1_800_000);
  });

  it('reports ended and clamps at max', () => {
    const r = advanceTime(max - 1000, min, max, 60_000, 4);
    expect(r).toEqual({ positionMs: max, ended: true });
    expect(advanceTime(min, min, min, 1000, 1).ended).toBe(true);
  });
});

/* ---------- timeline API mapping ---------- */

describe('timeline normalization', () => {
  it('parses range with ISO or unix timestamps', () => {
    expect(normalizeTimelineRange({ minTs: '2026-01-01T00:00:00Z', maxTs: '2026-01-01T01:00:00Z', eventCount: 42 }))
      .toEqual({ minTs: '2026-01-01T00:00:00.000Z', maxTs: '2026-01-01T01:00:00.000Z', eventCount: 42 });
    expect(parseTimestampToIso(1767225600)).toBe('2026-01-01T00:00:00.000Z');
    expect(parseTimestampToIso(1767225600000)).toBe('2026-01-01T00:00:00.000Z');
    expect(normalizeTimelineRange({})).toEqual({ minTs: null, maxTs: null, eventCount: 0 });
  });

  it('snapshot merges trust map, sybil clusters and contradiction flags into nodes', () => {
    const snap = normalizeTimelineSnapshot({
      at: '2026-01-01T00:30:00Z',
      nodes: [
        { id: 'agent:0xa', type: 'Agent', label: 'A', props: {}, trust: null, sybil: false, cluster: null },
        { id: 'agent:0xb', type: 'Agent', label: 'B', props: {}, trust: 0.9, sybil: false, cluster: null },
        { id: 'seller:0xc', type: 'Seller', label: 'C', props: {}, trust: null, sybil: false, cluster: null },
      ],
      edges: [{ id: 'e1', source: 'agent:0xa', target: 'seller:0xc', type: 'PAYS', weight: 2, props: {} }],
      trust: { 'agent:0xa': 0.12 },
      sybilClusters: [{ id: 3, nodeIds: ['agent:0xa', 'agent:0xb'] }],
      contradictions: [{
        id: 7, kind: 'reputation_behavior', severity: 'high', title: 'Sybil rep',
        expected: {}, actual: {}, diff: '', nodeIds: ['agent:0xa'], status: 'open', createdAt: '2026-01-01T00:10:00Z',
      }],
      counts: { nodes: 3, edges: 1 },
    });
    const a = snap.nodes.find((n) => n.id === 'agent:0xa')!;
    expect(a.trust).toBe(0.12);
    expect(a.sybil).toBe(true);
    expect(a.cluster).toBe(3);
    expect(a.props.contradiction).toBe(true);
    expect(snap.nodes.find((n) => n.id === 'agent:0xb')!.sybil).toBe(true);
    expect(snap.counts).toEqual({ nodes: 3, edges: 1, sybilClusters: 1, contradictions: 1 });
    expect(snap.trust['agent:0xb']).toBe(0.9);
  });

  it('snapshot tolerates missing optional fields', () => {
    const snap = normalizeTimelineSnapshot({ nodes: [], edges: [] }, '2026-01-01T00:00:00.000Z');
    expect(snap.at).toBe('2026-01-01T00:00:00.000Z');
    expect(snap.counts).toEqual({ nodes: 0, edges: 0, sybilClusters: 0, contradictions: 0 });
  });

  it('diff normalization handles id lists, trust record and summary top movers', () => {
    const diff = normalizeTimelineDiff({
      from: '2026-01-01T00:00:00Z', to: '2026-01-01T01:00:00Z',
      addedNodes: ['agent:0xnew', { id: 'seller:0xs', label: 'S', type: 'Seller' }],
      removedNodes: [],
      addedEdges: [{ id: 'e9', source: 'agent:0xnew', target: 'seller:0xs', type: 'PAYS' }],
      removedEdges: ['e1'],
      trustDeltas: [
        { nodeId: 'agent:0xa', label: 'A', from: 0.8, to: 0.2 },
        { nodeId: 'agent:0xb', label: 'B', delta: 0.05 },
        { nodeId: 'agent:0xc', label: 'C', from: 0.5, to: 0.5 },
      ],
      newContradictions: [{ id: 1, kind: 'endpoint_mismatch', severity: 'medium', title: 'Stale', nodeIds: [] }],
      resolvedContradictions: [],
      newSybilClusters: [['agent:0xa', 'agent:0xb']],
    });
    expect(diff.addedNodes).toHaveLength(2);
    expect(diff.addedNodes[0].id).toBe('agent:0xnew');
    expect(diff.removedEdges[0].id).toBe('e1');
    expect(diff.newSybilClusters[0]).toEqual({ id: 'cluster-0', nodeIds: ['agent:0xa', 'agent:0xb'], size: 2 });
    const summary = summarizeDiff(diff);
    expect(summary.addedNodes).toBe(2);
    expect(summary.newContradictions).toBe(1);
    expect(summary.isEmpty).toBe(false);
    expect(summary.topMovers.map((m) => m.nodeId)).toEqual(['agent:0xa', 'agent:0xb']);
    expect(summary.topMovers[0].delta).toBeCloseTo(-0.6);
    expect(summarizeDiff(normalizeTimelineDiff({})).isEmpty).toBe(true);
  });

  it('timeline endpoints hit graph-engine with encoded params, no admin token', async () => {
    const fetchFn = mockFetch({ minTs: null, maxTs: null, eventCount: 0 });
    const client = createApiClient(config, fetchFn);
    await client.timelineRange();
    await client.timelineSnapshot('2026-01-01T00:30:00.000Z');
    await client.timelineDiff('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z');
    await client.timelineEvents('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', 25);
    const calls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe('http://localhost:8000/timeline/range');
    expect(calls[1][0]).toBe('http://localhost:8000/timeline/snapshot?at=2026-01-01T00%3A30%3A00.000Z');
    expect(calls[2][0]).toContain('/timeline/diff?from=');
    expect(calls[3][0]).toContain('/timeline/events?');
    expect(calls[3][0]).toContain('limit=25');
    for (const [, init] of calls) expect(init.headers['x-admin-token']).toBeUndefined();
  });
});

/* ---------- TimelinePanel component ---------- */

const MIN = Date.parse('2026-01-01T00:00:00.000Z');
const MAX = MIN + 3_600_000;

function timelineClient(overrides: Partial<ApiClient> = {}): ApiClient {
  const snapshot: TimelineSnapshot = {
    at: new Date(MIN + 1_800_000).toISOString(),
    nodes: [{ id: 'agent:0xa', type: 'Agent', label: 'A', props: {}, trust: 0.5, sybil: true, cluster: 1 }],
    edges: [],
    trust: { 'agent:0xa': 0.5 },
    sybilClusters: [{ id: 'cluster-1', nodeIds: ['agent:0xa'], size: 1 }],
    contradictions: [],
    counts: { nodes: 1, edges: 0, sybilClusters: 1, contradictions: 0 },
  };
  return {
    timelineRange: vi.fn(async () => ({
      minTs: new Date(MIN).toISOString(), maxTs: new Date(MAX).toISOString(), eventCount: 99,
    })),
    timelineSnapshot: vi.fn(async () => snapshot),
    timelineDiff: vi.fn(async () => normalizeTimelineDiff({
      addedNodes: [{ id: 'agent:0xa', label: 'A', type: 'Agent' }],
      addedEdges: [{ id: 'e1', source: 'agent:0xa', target: 'seller:0xc', type: 'PAYS' }],
      trustDeltas: [{ nodeId: 'agent:0xa', label: 'A', from: 0.9, to: 0.5 }],
      newContradictions: [{ id: 2, kind: 'reputation_behavior', severity: 'high', title: 'Rep drift', nodeIds: ['agent:0xa'] }],
    })),
    timelineEvents: vi.fn(async () => [{
      id: 'ev1', ts: new Date(MIN + 900_000).toISOString(), type: 'payment.settled',
      summary: 'payment.settled · agent:0xa', nodeIds: ['agent:0xa'], raw: {},
    }]),
    ...overrides,
  } as unknown as ApiClient;
}

describe('TimelinePanel', () => {
  it('scrubbing fetches a snapshot, renders counts/diff/events, Live exits', async () => {
    const client = timelineClient();
    const onSnapshot = vi.fn();
    const onLive = vi.fn();
    render(<TimelinePanel onToast={vi.fn()} client={client} onSnapshot={onSnapshot} onLive={onLive} />);

    const slider = await screen.findByRole('slider', { name: /scrubber/i });
    expect(screen.getByText(/99 event\(s\)/)).toBeTruthy();
    expect(screen.getByText('LIVE')).toBeTruthy();

    fireEvent.change(slider, { target: { value: String(MIN + 1_800_000) } });
    await waitFor(() => expect(onSnapshot).toHaveBeenCalled());
    expect(client.timelineSnapshot).toHaveBeenCalledWith(new Date(MIN + 1_800_000).toISOString(), expect.anything());
    expect(await screen.findByText('REPLAY')).toBeTruthy();
    expect(screen.getByText(/As of 2026-01-01 00:30:00Z/)).toBeTruthy();
    expect(await screen.findByText(/node\(s\) added/)).toBeTruthy();
    expect(screen.getByText(/new contradiction/)).toBeTruthy();
    expect(screen.getByText(/Top trust movers/)).toBeTruthy();
    expect(screen.getAllByText(/payment\.settled/).length).toBeGreaterThan(0);
    expect(screen.getByText(/cluster-1: 1 node/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /exit replay/i }));
    expect(onLive).toHaveBeenCalled();
    expect(screen.getByText('LIVE')).toBeTruthy();
  });

  it('play/pause toggles, speed buttons select, step moves the playhead', async () => {
    vi.useFakeTimers();
    try {
      const client = timelineClient();
      render(<TimelinePanel onToast={vi.fn()} client={client} onSnapshot={vi.fn()} onLive={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const play = screen.getByRole('button', { name: /play replay/i });
      fireEvent.click(play);
      expect(screen.getByRole('button', { name: /pause replay/i })).toBeTruthy();
      // 30s wall at 1x over a 1h range => halfway
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByText(/As of 2026-01-01 00:30:/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /pause replay/i }));
      expect(screen.getByRole('button', { name: /play replay/i })).toBeTruthy();

      const speed4 = screen.getByRole('button', { name: /speed 4x/i });
      fireEvent.click(speed4);
      expect(speed4.getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByRole('button', { name: /speed 1x/i }).getAttribute('aria-pressed')).toBe('false');

      fireEvent.click(screen.getByRole('button', { name: /step forward/i }));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      // +1% of 1h = +36s past ~00:30
      expect(screen.getByText(/As of 2026-01-01 00:3[01]:/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('space on the focused scrubber toggles play', async () => {
    render(<TimelinePanel onToast={vi.fn()} client={timelineClient()} onSnapshot={vi.fn()} onLive={vi.fn()} />);
    const slider = await screen.findByRole('slider', { name: /scrubber/i });
    fireEvent.keyDown(slider, { key: ' ' });
    expect(screen.getByRole('button', { name: /pause replay/i })).toBeTruthy();
    fireEvent.keyDown(slider, { key: ' ' });
    expect(screen.getByRole('button', { name: /play replay/i })).toBeTruthy();
  });

  it('offline timeline shows banner + retry, empty history shows empty state', async () => {
    const down = timelineClient({
      timelineRange: vi.fn(async () => { throw new ApiError(0, 'http://localhost:8000/timeline/range', 'fetch failed'); }),
    } as Partial<ApiClient>);
    const { unmount } = render(<TimelinePanel onToast={vi.fn()} client={down} onSnapshot={vi.fn()} onLive={vi.fn()} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByText(/live graph above is unaffected/)).toBeTruthy();
    unmount();

    const empty = timelineClient({
      timelineRange: vi.fn(async () => ({ minTs: null, maxTs: null, eventCount: 0 })),
    } as Partial<ApiClient>);
    render(<TimelinePanel onToast={vi.fn()} client={empty} onSnapshot={vi.fn()} onLive={vi.fn()} />);
    expect(await screen.findByText(/No recorded history yet/)).toBeTruthy();
  });
});

/* ---------- approvals API mapping ---------- */

describe('approval normalization', () => {
  it('maps amount variants, resource/tool, reasons and expiry', () => {
    const [a, b, c] = normalizeApprovals({
      approvals: [
        {
          id: 'ap1', agent: '0xagent', seller: '0xseller', amount: '45000000',
          resource: { url: 'http://localhost:4021/api/market-alpha' }, tool: 'market_alpha',
          trustScore: 0.31, reasons: ['amount above step-up threshold', 'low trust'],
          createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T00:05:00Z', status: 'pending',
        },
        { approvalId: 'ap2', payer: '0xa2', payTo: '0xs2', amountUsd: 12.5, resourceUrl: '/api/deep-scrape', trust: 0.8, reason: 'new seller', validBefore: 1767225900 },
        { id: 'ap3', agent: '0xa3', seller: '0xs3', amount: 2.5 },
      ],
    });
    expect(a.amountUsd).toBe(45);
    expect(a.resource).toContain('market-alpha');
    expect(a.tool).toBe('market_alpha');
    expect(a.reason).toContain('low trust');
    expect(b.id).toBe('ap2');
    expect(b.agent).toBe('0xa2');
    expect(b.amountUsd).toBe(12.5);
    expect(b.expiresAt).toBe(new Date(1767225900 * 1000).toISOString());
    expect(c.amountUsd).toBe(2.5);
    expect(c.reason).toBe('Step-up approval required');
    expect(normalizeApprovals([])).toEqual([]);
    expect(normalizeApprovals({ pending: [{ id: 'x' }] })[0].id).toBe('x');
  });

  it('maps audit decisions from varied field names', () => {
    const [approved, rejected] = normalizeApprovalAudit({
      audit: [
        { id: 'au1', approvalId: 'ap1', decision: 'approved', reason: 'verified', actor: 'operator', agent: '0xa', seller: '0xs', amount: '45000000', decidedAt: '2026-01-01T00:02:00Z' },
        { approvalId: 'ap2', action: 'reject', ts: '2026-01-01T00:03:00Z', approval: { agent: '0xa2', amountUsd: 3 } },
      ],
    });
    expect(approved.decision).toBe('approved');
    expect(approved.amountUsd).toBe(45);
    expect(rejected.decision).toBe('rejected');
    expect(rejected.agent).toBe('0xa2');
    expect(rejected.amountUsd).toBe(3);
  });

  it('approval endpoints hit gateway with admin token; reason body optional', async () => {
    const fetchFn = mockFetch({ approvals: [] });
    const client = createApiClient(config, fetchFn);
    await client.approvals();
    await client.approveApproval('ap 1', ' verified ');
    await client.rejectApproval('ap2');
    await client.approvalAudit();
    const calls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe('http://localhost:4021/admin/approvals');
    expect(calls[1][0]).toBe('http://localhost:4021/admin/approvals/ap%201/approve');
    expect(JSON.parse(calls[1][1].body)).toEqual({ reason: 'verified' });
    expect(calls[2][0]).toBe('http://localhost:4021/admin/approvals/ap2/reject');
    expect(JSON.parse(calls[2][1].body)).toEqual({});
    expect(calls[3][0]).toBe('http://localhost:4021/admin/approvals/audit');
    for (const [, init] of calls) expect(init.headers['x-admin-token']).toBe('test-admin');
  });

  it('401 surfaces as ApiError with status', async () => {
    const client = createApiClient(config, mockFetch('unauthorized', 401));
    await expect(client.approvals()).rejects.toMatchObject({ status: 401 });
  });
});

/* ---------- countdown / expiry ---------- */

describe('approval countdown', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  it('formats remaining and expired durations', () => {
    expect(formatCountdown(new Date(now + 125_000).toISOString(), now)).toBe('expires in 2m 05s');
    expect(formatCountdown(new Date(now + 45_000).toISOString(), now)).toBe('expires in 45s');
    expect(formatCountdown(new Date(now - 45_000).toISOString(), now)).toBe('expired 45s ago');
    expect(formatCountdown(null, now)).toBe('no expiry');
    expect(formatCountdown('not-a-date', now)).toBe('no expiry');
  });
  it('classifies urgency', () => {
    expect(approvalUrgency(new Date(now - 1).toISOString(), now)).toBe('expired');
    expect(approvalUrgency(new Date(now + 30_000).toISOString(), now)).toBe('critical');
    expect(approvalUrgency(new Date(now + 180_000).toISOString(), now)).toBe('soon');
    expect(approvalUrgency(new Date(now + 3_600_000).toISOString(), now)).toBe('normal');
    expect(approvalUrgency(null, now)).toBe('none');
    expect(isExpired(new Date(now - 1).toISOString(), now)).toBe(true);
    expect(isExpired(null, now)).toBe(false);
  });
});

/* ---------- ApprovalsPanel component ---------- */

function approvalItem(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'ap1',
    agent: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    seller: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    amountUsd: 45,
    amountRaw: '45000000',
    resource: 'http://localhost:4021/api/market-alpha',
    tool: 'market_alpha',
    trustScore: 0.31,
    reason: 'amount above step-up threshold',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 125_000).toISOString(),
    status: 'pending',
    raw: {},
    ...overrides,
  };
}

function approvalsClient(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    approvals: vi.fn(async () => [approvalItem()]),
    approvalAudit: vi.fn(async () => []),
    approveApproval: vi.fn(async () => ({ ok: true })),
    rejectApproval: vi.fn(async () => ({ ok: true })),
    ...overrides,
  } as unknown as ApiClient;
}

describe('ApprovalsPanel', () => {
  it('renders queue item with amount, tool, trust, reason and countdown', async () => {
    render(<ApprovalsPanel onToast={vi.fn()} client={approvalsClient()} pollMs={60_000} />);
    expect(await screen.findByText('$45.00')).toBeTruthy();
    expect(screen.getByText(/market_alpha/)).toBeTruthy();
    expect(screen.getByText(/amount above step-up threshold/)).toBeTruthy();
    expect(screen.getByText('0.310')).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toMatch(/expires in 2m 0[45]s/);
    expect(screen.getByText(/1 pending/)).toBeTruthy();
    expect(screen.getByText(/No decisions recorded yet/)).toBeTruthy();
  });

  it('approve flow: confirm with reason, optimistic removal, audit refresh', async () => {
    const auditEntry = {
      id: 'au1', approvalId: 'ap1', decision: 'approved', reason: 'verified with owner',
      actor: 'operator', agent: '0x7099', seller: '0x3C44', amountUsd: 45,
      resource: null, tool: 'market_alpha', decidedAt: new Date().toISOString(), raw: {},
    };
    const client = approvalsClient({
      approvals: vi.fn()
        .mockResolvedValueOnce([approvalItem()])
        .mockResolvedValue([]),
      approvalAudit: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([auditEntry]),
    } as Partial<ApiClient>);
    const onToast = vi.fn();
    const onCountChange = vi.fn();
    render(<ApprovalsPanel onToast={onToast} client={client} onCountChange={onCountChange} pollMs={60_000} />);

    fireEvent.click(await screen.findByRole('button', { name: /^approve/i }));
    const reasonInput = await screen.findByLabelText(/reason \(optional/i);
    fireEvent.change(reasonInput, { target: { value: 'verified with owner' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm approve/i }));

    await waitFor(() => expect(screen.queryByText('$45.00')).toBeNull());
    expect(client.approveApproval).toHaveBeenCalledWith('ap1', 'verified with owner');
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('Approved $45.00'), 'success');
    expect(onCountChange).toHaveBeenCalledWith(0);
    expect(await screen.findByText(/verified with owner/)).toBeTruthy();
    expect(screen.getByText(/No pending approvals/)).toBeTruthy();
  });

  it('reject failure rolls the item back and toasts the error', async () => {
    const client = approvalsClient({
      rejectApproval: vi.fn(async () => { throw new ApiError(500, 'http://localhost:4021/admin/approvals/ap1/reject', 'boom'); }),
    } as Partial<ApiClient>);
    const onToast = vi.fn();
    render(<ApprovalsPanel onToast={onToast} client={client} pollMs={60_000} />);

    fireEvent.click(await screen.findByRole('button', { name: /^reject/i }));
    fireEvent.click(await screen.findByRole('button', { name: /confirm reject/i }));

    await waitFor(() => expect(onToast).toHaveBeenCalledWith(expect.stringContaining('Reject failed'), 'error'));
    // Rolled back: item is visible again with its actions.
    expect(screen.getByText('$45.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^approve/i })).toBeTruthy();
  });

  it('cancel returns from confirm state without calling the gateway', async () => {
    const client = approvalsClient();
    render(<ApprovalsPanel onToast={vi.fn()} client={client} pollMs={60_000} />);
    fireEvent.click(await screen.findByRole('button', { name: /^approve/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^approve/i })).toBeTruthy();
    expect(client.approveApproval).not.toHaveBeenCalled();
  });

  it('empty queue and unauthorized states', async () => {
    const empty = approvalsClient({ approvals: vi.fn(async () => []) } as Partial<ApiClient>);
    const { unmount } = render(<ApprovalsPanel onToast={vi.fn()} client={empty} pollMs={60_000} />);
    expect(await screen.findByText(/No pending approvals/)).toBeTruthy();
    expect(screen.getByText(/0 pending/)).toBeTruthy();
    unmount();

    const denied = approvalsClient({
      approvals: vi.fn(async () => { throw new ApiError(401, 'http://localhost:4021/admin/approvals', 'unauthorized'); }),
    } as Partial<ApiClient>);
    render(<ApprovalsPanel onToast={vi.fn()} client={denied} pollMs={60_000} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getAllByText(/unauthorized/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/VITE_ADMIN_TOKEN/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('expired items show expired countdown and disable decisions', async () => {
    const client = approvalsClient({
      approvals: vi.fn(async () => [approvalItem({ expiresAt: new Date(Date.now() - 30_000).toISOString() })]),
    } as Partial<ApiClient>);
    render(<ApprovalsPanel onToast={vi.fn()} client={client} pollMs={60_000} />);
    expect(await screen.findByText(/expired 30s ago/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^approve/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /^reject/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
