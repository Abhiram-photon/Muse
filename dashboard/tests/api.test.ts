import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, graphCountsLabel, normalizeAdminState, normalizeContradiction, toUsd } from '../src/api';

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

describe('api client URL/header construction', () => {
  it('supports same-origin gateway and graph proxy prefixes', async () => {
    const fetchFn = mockFetch({ status: 'ok' });
    const client = createApiClient({ ...config, gatewayUrl: '/gateway', graphUrl: '/graph-engine' }, fetchFn);
    await client.graphHealth();
    await client.gatewayHealth();
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])).toEqual([
      '/graph-engine/health', '/gateway/health',
    ]);
  });

  it('graph() builds limit/types query against graph-engine', async () => {
    const fetchFn = mockFetch({ nodes: [], edges: [] });
    const client = createApiClient(config, fetchFn);
    await client.graph(1000, ['Agent', 'Seller']);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://localhost:8000/graph?limit=1000&types=Agent%2CSeller');
    expect(init.method).toBe('GET');
    expect(init.headers['x-admin-token']).toBeUndefined();
  });

  it('search() URL-encodes the FTS query', async () => {
    const fetchFn = mockFetch({ results: [{ id: 'agent:0xabc', type: 'Agent', label: 'A', props: {}, trust: 0.5, sybil: false, cluster: null, rank: -1 }] });
    const client = createApiClient(config, fetchFn);
    const results = await client.search('rogue agent', 25);
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][0])
      .toBe('http://localhost:8000/graph/search?q=rogue+agent&limit=25');
    expect(results[0].rank).toBe(-1);
  });

  it('node() encodes ids containing colons', async () => {
    const fetchFn = mockFetch({ node: { id: 'agent:0xabc', type: 'Agent', label: 'A', props: {}, trust: 1, sybil: false, cluster: 2 }, inbound: [], outbound: [] });
    const client = createApiClient(config, fetchFn);
    const detail = await client.node('agent:0xabc');
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][0])
      .toBe('http://localhost:8000/graph/node/agent%3A0xabc');
    expect(detail.node.cluster).toBe(2);
  });

  it('remediationApply sends admin token and JSON body', async () => {
    const fetchFn = mockFetch({ applied: [], onChain: false, txHashes: [], status: 'resolved' });
    const client = createApiClient(config, fetchFn);
    const r = await client.remediationApply(7);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://localhost:8000/remediation/apply');
    expect(init.method).toBe('POST');
    expect(init.headers['x-admin-token']).toBe('test-admin');
    expect(JSON.parse(init.body)).toEqual({ contradictionId: 7 });
    expect(r.onChain).toBe(false);
  });

  it('remediationPlan/recompute send admin token (graph write endpoints)', async () => {
    const fetchFn = mockFetch({});
    const client = createApiClient(config, fetchFn);
    await client.remediationPlan(3);
    await client.recompute();
    const calls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe('http://localhost:8000/remediation/plan');
    expect(calls[1][0]).toBe('http://localhost:8000/analytics/recompute');
    for (const [, init] of calls) expect(init.headers['x-admin-token']).toBe('test-admin');
  });

  it('chaos/freeze/settle hit gateway with admin token', async () => {
    const fetchFn = mockFetch({ scenario: 'rogue-loop', attempts: 3, allowed: 1, blocked: 2, blocksByReason: {}, details: [] });
    const client = createApiClient(config, fetchFn);
    await client.chaos('rogue-loop');
    await client.freeze('0xabc');
    await client.settleBatch('1');
    const calls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe('http://localhost:4021/chaos/rogue-loop');
    expect(calls[1][0]).toBe('http://localhost:4021/admin/freeze');
    expect(JSON.parse(calls[1][1].body)).toEqual({ agent: '0xabc' });
    expect(calls[2][0]).toBe('http://localhost:4021/admin/settle-batch');
    for (const [, init] of calls) expect(init.headers['x-admin-token']).toBe('test-admin');
  });

  it('non-2xx throws ApiError with status; network failure is offline', async () => {
    const client401 = createApiClient(config, mockFetch('unauthorized', 401));
    await expect(client401.adminState()).rejects.toMatchObject({ status: 401 });
    const down = createApiClient(config, vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    const err = await down.graphHealth().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).isOffline).toBe(true);
  });
});

describe('admin state normalization', () => {
  it('toUsd converts atomic strings, leaves USD numbers', () => {
    expect(toUsd('5000000')).toBe(5);
    expect(toUsd(0.5)).toBe(0.5);
    expect(toUsd(null)).toBeNull();
    expect(toUsd('nope')).toBeNull();
  });

  it('parses agents map + escrows with atomic amounts', () => {
    const state = normalizeAdminState({
      agents: { '0xabc': { frozen: true, spentLastHour: '2500000', hourlyCap: '5000000', spentLastDay: 3, dailyCap: 20, perTxCap: '1000000' } },
      voucherEscrows: [{ escrowId: '1', agent: '0xabc', seller: '0xdef', maxAmount: '10000000', cumulativeAmount: '4000000', sequence: '3', closed: false }],
      counters: { settled: 9 },
    });
    expect(state.agents[0]).toMatchObject({ address: '0xabc', frozen: true, spentHourlyUsd: 2.5, hourlyCapUsd: 5, perTxCapUsd: 1 });
    expect(state.escrows[0]).toMatchObject({ id: '1', maxAmountUsd: 10, cumulativeAmountUsd: 4, sequence: '3' });
    expect(state.counters.settled).toBe(9);
  });

  it('parses the live gateway /admin/state shape (spend.agents + ledger.escrows)', () => {
    const state = normalizeAdminState({
      spend: { agents: { '0xabc': { frozen: false, spentLastHourAtomic: 15000, spentLastDayAtomic: 15000, hourlyCapAtomic: 5000000, dailyCapAtomic: 20000000, perTxCapAtomic: 1000000 } } },
      ledger: { escrows: [{ escrowId: '1', agent: '0xabc', seller: '0xdef', maxAmount: '100000', settledAmount: '10000', lastSequence: '1', closed: false }] },
      counters: {},
    });
    expect(state.agents).toHaveLength(1);
    expect(state.agents[0]).toMatchObject({ address: '0xabc', hourlyCapUsd: 5, dailyCapUsd: 20, perTxCapUsd: 1 });
    expect(state.escrows[0]).toMatchObject({ id: '1', sequence: '1', closed: false });
  });
});

describe('contradiction normalization + graph truncation', () => {
  it('contradictions() normalizes epoch-seconds createdAt to ISO', async () => {
    const fetchFn = mockFetch({
      contradictions: [{
        id: 3, kind: 'policy_contract_drift', severity: 'high', title: 'drift',
        expected: {}, actual: {}, diff: '', nodeIds: ['agent:0xabc'],
        status: 'open', createdAt: 1766534400,
      }],
    });
    const client = createApiClient(config, fetchFn);
    const list = await client.contradictions('open');
    expect(list[0].createdAt).toBe(new Date(1766534400 * 1000).toISOString());
    expect(normalizeContradiction({ id: 1, createdAt: '2026-01-01T00:00:00Z' }).createdAt)
      .toBe('2026-01-01T00:00:00.000Z');
  });

  it('graph() defaults to limit=5000', async () => {
    const fetchFn = mockFetch({ nodes: [], edges: [] });
    const client = createApiClient(config, fetchFn);
    await client.graph();
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][0])
      .toBe('http://localhost:8000/graph?limit=5000');
  });

  it('graphCountsLabel shows X of N only when truncated', () => {
    expect(graphCountsLabel(5000, 8123, 9000, 20000))
      .toBe('showing 5000 of 8123 nodes (truncated) · showing 9000 of 20000 edges (truncated)');
    expect(graphCountsLabel(42, 42, 10, 10)).toBe('42 nodes · 10 edges');
    expect(graphCountsLabel(42, null, 10, undefined)).toBe('42 nodes · 10 edges');
  });
});
