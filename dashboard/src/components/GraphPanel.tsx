import {
  useCallback, useEffect, useMemo, useRef, useState,
  type MutableRefObject, type RefObject,
} from 'react';
import * as d3 from 'd3';
import { api, errorMessage, graphCountsLabel } from '../api';
import type { GraphEdge, GraphNode, NodeDetail, SearchResult, TimelineSnapshot } from '../types';
import type { WorkerInbound, WorkerOutbound } from '../graphWorker';
import { OfflineBanner } from './OfflineBanner';
import { TimelinePanel } from './TimelinePanel';

export const NODE_COLORS: Record<string, string> = {
  Agent: '#22d3ee',
  Seller: '#34d399',
  Policy: '#a78bfa',
  ContractRule: '#f59e0b',
  Endpoint: '#60a5fa',
  Voucher: '#f472b6',
  Contradiction: '#f43f5e',
};
export const EDGE_COLORS: Record<string, string> = {
  GOVERNS: '#a78bfa',
  PAYS: '#34d399',
  ENDORSES: '#22d3ee',
  EXPOSES: '#60a5fa',
  CONTRADICTS: '#f43f5e',
  DEPENDS_ON: '#f59e0b',
};
const ALL_NODE_TYPES = Object.keys(NODE_COLORS);
const ALL_EDGE_TYPES = Object.keys(EDGE_COLORS);

interface Pos { x: number; y: number }

export interface GraphPanelProps {
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  fitRef: MutableRefObject<(() => void) | null>;
  searchRef: RefObject<HTMLInputElement>;
  closeDrawerRef: MutableRefObject<(() => void) | null>;
}

export function GraphPanel({ onToast, fitRef, searchRef, closeDrawerRef }: GraphPanelProps) {
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nodeTypes, setNodeTypes] = useState<Set<string>>(new Set(ALL_NODE_TYPES));
  const [edgeTypes, setEdgeTypes] = useState<Set<string>>(new Set(ALL_EDGE_TYPES));
  const [showHull, setShowHull] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [pathIds, setPathIds] = useState<string[]>([]);
  const [pathNote, setPathNote] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [hover, setHover] = useState<{ node: GraphNode; x: number; y: number } | null>(null);
  const [statsLine, setStatsLine] = useState<string>('');
  const [recomputing, setRecomputing] = useState(false);
  /** Non-null while time-travel replay is showing a historical snapshot. */
  const [replayAt, setReplayAt] = useState<string | null>(null);
  const liveGraphRef = useRef<{ nodes: GraphNode[]; edges: GraphEdge[] }>({ nodes: [], edges: [] });

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const positionsRef = useRef<Map<string, Pos>>(new Map());
  const transformRef = useRef<d3.ZoomTransform>(d3.zoomIdentity);
  const zoomRef = useRef<d3.ZoomBehavior<HTMLCanvasElement, unknown> | null>(null);
  const sizeRef = useRef({ width: 900, height: 600 });
  const workerRef = useRef<Worker | null>(null);
  const simRef = useRef<d3.Simulation<d3.SimulationNodeDatum & { id: string }, undefined> | null>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const lastFocusRef = useRef<HTMLElement | null>(null);

  const visibleNodes = useMemo(() => nodes.filter((n) => nodeTypes.has(n.type)), [nodes, nodeTypes]);
  const visibleIds = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);
  const visibleEdges = useMemo(
    () => edges.filter((e) => edgeTypes.has(e.type) && visibleIds.has(e.source) && visibleIds.has(e.target)),
    [edges, edgeTypes, visibleIds],
  );
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // Keep latest render inputs in a ref so the draw loop stays stable.
  const drawStateRef = useRef({ visibleNodes, visibleEdges, selectedId, pathIds, showHull });
  drawStateRef.current = { visibleNodes, visibleEdges, selectedId, pathIds, showHull };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    const dpr = window.devicePixelRatio || 1;
    const t = transformRef.current;
    const { visibleNodes: vn, visibleEdges: ve, selectedId: sel, pathIds: path, showHull: hull } = drawStateRef.current;
    const pos = positionsRef.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#070b14';
    ctx.fillRect(0, 0, width, height);
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.scale(t.k, t.k);

    if (hull) {
      const byCluster = new Map<string, [number, number][]>();
      for (const n of vn) {
        if (!n.sybil) continue;
        const p = pos.get(n.id);
        if (!p) continue;
        const key = n.cluster !== null ? `cluster-${n.cluster}` : 'sybil';
        const arr = byCluster.get(key) ?? [];
        arr.push([p.x, p.y]);
        byCluster.set(key, arr);
      }
      for (const pts of byCluster.values()) {
        if (pts.length < 3) continue;
        const hullPts = d3.polygonHull(pts);
        if (!hullPts) continue;
        const [cx, cy] = d3.polygonCentroid(hullPts);
        const padded = hullPts.map(([x, y]) => {
          const dx = x - cx; const dy = y - cy;
          const len = Math.hypot(dx, dy) || 1;
          return [x + (dx / len) * 26, y + (dy / len) * 26] as [number, number];
        });
        ctx.beginPath();
        padded.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.fillStyle = 'rgba(244,63,94,0.10)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(244,63,94,0.55)';
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1.5 / t.k;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(251,113,133,0.9)';
        ctx.font = `${11 / t.k}px ui-monospace, monospace`;
        ctx.fillText('SYBIL CLUSTER', cx - 34 / t.k, Math.min(...padded.map((p) => p[1])) - 6 / t.k);
      }
    }

    const pathSet = new Set(path);
    const pathPairs = new Set<string>();
    for (let i = 0; i + 1 < path.length; i++) {
      pathPairs.add(`${path[i]}|${path[i + 1]}`);
      pathPairs.add(`${path[i + 1]}|${path[i]}`);
    }
    for (const e of ve) {
      const a = pos.get(e.source); const b = pos.get(e.target);
      if (!a || !b) continue;
      const onPath = pathPairs.has(`${e.source}|${e.target}`);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = onPath ? '#facc15' : (EDGE_COLORS[e.type] ?? '#475569');
      ctx.globalAlpha = onPath ? 1 : 0.4;
      ctx.lineWidth = (onPath ? 3 : Math.min(2.5, 0.6 + (e.weight || 1) * 0.3)) / Math.sqrt(t.k);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    const showLabels = vn.length <= 160 || t.k > 1.4;
    for (const n of vn) {
      const p = pos.get(n.id);
      if (!p) continue;
      const r = n.id === sel ? 9 : pathSet.has(n.id) ? 8 : 6;
      if (n.sybil) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 2 / t.k;
        ctx.stroke();
      }
      if (n.props.contradiction === true) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 8, 0, Math.PI * 2);
        ctx.strokeStyle = '#f59e0b';
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.5 / t.k;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#fbbf24';
        ctx.font = `bold ${11 / t.k}px ui-sans-system, sans-serif`;
        ctx.fillText('⚠', p.x + r + 2, p.y - r - 2);
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = NODE_COLORS[n.type] ?? '#94a3b8';
      ctx.fill();
      if (pathSet.has(n.id) || n.id === sel) {
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 2 / t.k;
        ctx.stroke();
      }
      if (showLabels) {
        ctx.fillStyle = 'rgba(226,232,240,0.85)';
        ctx.font = `${10 / Math.sqrt(t.k)}px ui-sans-system, sans-serif`;
        ctx.fillText(n.label.length > 28 ? `${n.label.slice(0, 27)}…` : n.label, p.x + r + 3, p.y + 3);
      }
    }
    ctx.restore();
  }, []);

  const startLayout = useCallback((ns: GraphNode[], es: GraphEdge[]) => {
    const { width, height } = sizeRef.current;
    const onPositions = (list: { id: string; x: number; y: number }[]) => {
      for (const p of list) positionsRef.current.set(p.id, { x: p.x, y: p.y });
      draw();
    };
    // Stop any previous layout.
    workerRef.current?.postMessage({ type: 'stop' } satisfies WorkerInbound);
    simRef.current?.stop();
    simRef.current = null;

    let workerOk = false;
    try {
      if (!workerRef.current) {
        workerRef.current = new Worker(new URL('../graphWorker.ts', import.meta.url), { type: 'module' });
      }
      const worker = workerRef.current;
      worker.onmessage = (ev: MessageEvent<WorkerOutbound>) => {
        if (ev.data.type === 'positions') onPositions(ev.data.positions);
      };
      worker.onerror = () => { /* fall through handled by timeout check below */ };
      worker.postMessage({
        type: 'init',
        nodes: ns.map((n) => ({ id: n.id, type: n.type, sybil: n.sybil })),
        edges: es.map((e) => ({ source: e.source, target: e.target })),
        width, height,
      } satisfies WorkerInbound);
      workerOk = true;
    } catch {
      workerOk = false;
    }
    if (!workerOk) {
      // Main-thread fallback simulation.
      type SN = d3.SimulationNodeDatum & { id: string };
      const simNodes: SN[] = ns.map((n, i) => {
        const angle = i * 2.399963; const radius = 14 * Math.sqrt(i + 1);
        return { id: n.id, x: width / 2 + radius * Math.cos(angle), y: height / 2 + radius * Math.sin(angle) };
      });
      const ids = new Set(simNodes.map((n) => n.id));
      const links = es.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
        .map((e) => ({ source: e.source, target: e.target }));
      const sim = d3.forceSimulation<SN>(simNodes)
        .force('link', d3.forceLink<SN, d3.SimulationLinkDatum<SN>>(links).id((d) => d.id).distance(70).strength(0.35))
        .force('charge', d3.forceManyBody().strength(ns.length > 400 ? -60 : -160))
        .force('center', d3.forceCenter(width / 2, height / 2))
        .force('collide', d3.forceCollide(11))
        .on('tick', () => onPositions(simNodes.map((n) => ({ id: n.id, x: n.x ?? 0, y: n.y ?? 0 }))));
      simRef.current = sim as unknown as typeof simRef.current;
    }
  }, [draw]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [g, stats] = await Promise.all([
        api.graph(5000),
        api.stats().catch(() => null),
      ]);
      liveGraphRef.current = { nodes: g.nodes, edges: g.edges };
      setNodes(g.nodes);
      setEdges(g.edges);
      if (stats) {
        const byType = stats.nodesByType
          ? Object.entries(stats.nodesByType).map(([k, v]) => `${k}:${v}`).join(' · ')
          : '';
        setStatsLine(
          graphCountsLabel(g.nodes.length, stats.nodes, g.edges.length, stats.edges) +
          (stats.openContradictions !== undefined ? ` · ${stats.openContradictions} open contradictions` : '') +
          (byType ? ` · ${byType}` : ''),
        );
      } else {
        setStatsLine(graphCountsLabel(g.nodes.length, null, g.edges.length, null));
      }
      startLayout(g.nodes, g.edges);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [startLayout]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    simRef.current?.stop();
  }, []);
  useEffect(() => { draw(); }, [draw, visibleNodes, visibleEdges, selectedId, pathIds, showHull]);

  // Canvas sizing (DPR aware) + zoom/pan.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const resize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(320, rect.width);
      const height = Math.max(380, rect.height);
      sizeRef.current = { width, height };
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      draw();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    const zoom = d3.zoom<HTMLCanvasElement, unknown>()
      .scaleExtent([0.05, 8])
      .on('zoom', (event: d3.D3ZoomEvent<HTMLCanvasElement, unknown>) => {
        transformRef.current = event.transform;
        draw();
      });
    zoomRef.current = zoom;
    d3.select(canvas).call(zoom);
    return () => { ro.disconnect(); d3.select(canvas).on('.zoom', null); };
  }, [draw]);

  const fit = useCallback(() => {
    const canvas = canvasRef.current;
    const zoom = zoomRef.current;
    if (!canvas || !zoom) return;
    const pts = drawStateRef.current.visibleNodes
      .map((n) => positionsRef.current.get(n.id))
      .filter((p): p is Pos => Boolean(p));
    if (!pts.length) return;
    const { width, height } = sizeRef.current;
    const minX = Math.min(...pts.map((p) => p.x)); const maxX = Math.max(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y)); const maxY = Math.max(...pts.map((p) => p.y));
    const bw = Math.max(1, maxX - minX); const bh = Math.max(1, maxY - minY);
    const k = Math.min(1.2, 0.92 * Math.min(width / bw, height / bh));
    const tx = width / 2 - k * ((minX + maxX) / 2);
    const ty = height / 2 - k * ((minY + maxY) / 2);
    d3.select(canvas).transition().duration(450).call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(k));
  }, []);
  useEffect(() => { fitRef.current = fit; }, [fit, fitRef]);

  const closeDrawer = useCallback(() => {
    setSelectedId(null);
    setDetail(null);
    setPathIds([]);
    setPathNote(null);
    lastFocusRef.current?.focus?.();
  }, []);
  useEffect(() => { closeDrawerRef.current = closeDrawer; }, [closeDrawer, closeDrawerRef]);

  const selectNode = useCallback(async (id: string) => {
    lastFocusRef.current = document.activeElement as HTMLElement | null;
    setSelectedId(id);
    setDetail(null);
    setDetailError(null);
    setPathIds([]);
    setPathNote(null);
    requestAnimationFrame(() => drawerCloseRef.current?.focus());
    if (replayAt) {
      // Replay: detail comes from the snapshot, never from live endpoints.
      const node = nodes.find((n) => n.id === id);
      if (node) {
        setDetail({
          node,
          inbound: edges.filter((e) => e.target === id),
          outbound: edges.filter((e) => e.source === id),
          trust: node.trust,
          cluster: node.cluster,
        });
      }
      setPathNote(`Replay mode: showing snapshot state as of ${replayAt}. Exit replay (Live) for live detail and path lookup.`);
      return;
    }
    try {
      const d = await api.node(id);
      setDetail(d);
    } catch (err) {
      setDetailError(errorMessage(err));
    }
    // Shortest path to nearest contradicted / denied node.
    const candidates = nodes.filter((n) => n.id !== id && (
      n.type === 'Contradiction'
      || n.props.denied === true || n.props.quarantined === true
      || String(n.props.status ?? '').toLowerCase() === 'denied'
      || String(n.props.status ?? '').toLowerCase() === 'quarantined'
    )).slice(0, 6);
    if (!candidates.length) {
      setPathNote('No contradicted or denied node in the current graph to path to.');
      return;
    }
    try {
      const results = await Promise.all(candidates.map(async (c) => {
        try { return { c, r: await api.path(id, c.id) }; } catch { return { c, r: null }; }
      }));
      const reachable = results.filter((x) => x.r && x.r.distance !== null && x.r.path.length > 1)
        .sort((a, b) => (a.r!.distance ?? Infinity) - (b.r!.distance ?? Infinity));
      if (reachable.length) {
        setPathIds(reachable[0].r!.path);
        setPathNote(`Shortest path to ${reachable[0].c.label} (${reachable[0].c.type}): ${reachable[0].r!.distance} hop(s) — highlighted in yellow.`);
      } else {
        setPathNote('No path to a contradicted/denied node from here.');
      }
    } catch (err) {
      setPathNote(`Path lookup failed: ${errorMessage(err)}`);
    }
  }, [nodes, edges, replayAt]);

  // Time-travel replay: swap the rendered graph for a historical snapshot,
  // and restore + refresh the live graph on exit.
  const applySnapshot = useCallback((snapshot: TimelineSnapshot) => {
    setReplayAt(snapshot.at);
    setSelectedId(null);
    setDetail(null);
    setPathIds([]);
    setPathNote(null);
    setHover(null);
    setNodes(snapshot.nodes);
    setEdges(snapshot.edges);
    setStatsLine(
      `REPLAY as of ${snapshot.at} · ${snapshot.counts.nodes} nodes · ${snapshot.counts.edges} edges` +
      ` · ${snapshot.counts.sybilClusters} sybil cluster(s) · ${snapshot.counts.contradictions} contradiction(s)`,
    );
    startLayout(snapshot.nodes, snapshot.edges);
  }, [startLayout]);

  const exitReplay = useCallback(() => {
    setReplayAt(null);
    setSelectedId(null);
    setDetail(null);
    setPathIds([]);
    setPathNote(null);
    const live = liveGraphRef.current;
    if (live.nodes.length) {
      setNodes(live.nodes);
      setEdges(live.edges);
      startLayout(live.nodes, live.edges);
    }
    void load(); // refresh to current live state
  }, [load, startLayout]);

  // Debounced FTS search.
  useEffect(() => {
    if (!query.trim()) { setResults([]); return; }
    setSearching(true);
    const ctrl = new AbortController();
    const id = setTimeout(() => {
      api.search(query.trim(), 50, ctrl.signal)
        .then(setResults)
        .catch((err) => { if (!(err instanceof DOMException && err.name === 'AbortError')) onToast(`Search failed: ${errorMessage(err)}`, 'error'); })
        .finally(() => setSearching(false));
    }, 300);
    return () => { clearTimeout(id); ctrl.abort(); };
  }, [query, onToast]);

  const pickAt = (clientX: number, clientY: number): GraphNode | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const t = transformRef.current;
    const gx = (clientX - rect.left - t.x) / t.k;
    const gy = (clientY - rect.top - t.y) / t.k;
    let best: GraphNode | null = null;
    let bestDist = 14 / t.k + 6;
    for (const n of drawStateRef.current.visibleNodes) {
      const p = positionsRef.current.get(n.id);
      if (!p) continue;
      const d = Math.hypot(p.x - gx, p.y - gy);
      if (d < bestDist) { bestDist = d; best = n; }
    }
    return best;
  };

  const toggle = (set: Set<string>, value: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value); else next.add(value);
    apply(next);
  };

  const recompute = async () => {
    setRecomputing(true);
    try {
      const r = await api.recompute();
      onToast(`Recompute done: ${r.nodes} nodes, ${r.edges} edges, ${r.sybilClusters.length} sybil cluster(s) in ${r.durationMs}ms`, 'success');
      await load();
    } catch (err) {
      onToast(`Recompute failed: ${errorMessage(err)}`, 'error');
    } finally { setRecomputing(false); }
  };

  const selected = selectedId ? nodeById.get(selectedId) : undefined;
  const selectedPos = selectedId ? positionsRef.current.get(selectedId) : undefined;
  const t = transformRef.current;

  return (
    <section aria-label="Trust graph" className="flex min-h-0 flex-1 flex-col">
      {error && <OfflineBanner service="Graph engine (:8000)" message={error} onRetry={() => void load()} />}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1 sm:max-w-sm">
          <label htmlFor="graph-search" className="sr-only">Search graph (full-text)</label>
          <input
            id="graph-search"
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={replayAt ? 'Search disabled during replay — exit to Live' : 'Search nodes…  ( / )'}
            disabled={replayAt !== null}
            className="w-full rounded border border-line bg-panel px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-cyan-400"
          />
          {(results.length > 0 || searching) && query.trim() && (
            <ul aria-label="Search results" className="absolute z-20 mt-1 max-h-72 w-full overflow-auto rounded border border-line bg-panel2 shadow-xl">
              {searching && <li className="px-3 py-2 text-sm text-slate-400">Searching…</li>}
              {results.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-800 focus:bg-slate-800 focus:outline-none"
                    onClick={() => { setQuery(''); setResults([]); void selectNode(r.id); }}
                  >
                    <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: NODE_COLORS[r.type] ?? '#94a3b8' }} />
                    <span className="min-w-0 flex-1 truncate">{r.label}</span>
                    <span className="text-xs text-slate-400">{r.type}</span>
                  </button>
                </li>
              ))}
              {!searching && results.length === 0 && <li className="px-3 py-2 text-sm text-slate-400">No matches.</li>}
            </ul>
          )}
        </div>
        <button type="button" onClick={fit} className="rounded border border-line bg-panel px-3 py-2 text-sm hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400">
          Fit to view <kbd className="text-slate-500">f</kbd>
        </button>
        <button type="button" disabled={replayAt !== null} title={replayAt ? 'Exit replay (Live) to reload the live graph' : undefined} onClick={() => void load()} className="rounded border border-line bg-panel px-3 py-2 text-sm hover:bg-panel2 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-cyan-400">
          Reload graph
        </button>
        <button type="button" disabled={recomputing || replayAt !== null} title={replayAt ? 'Exit replay (Live) to recompute analytics' : undefined} onClick={() => void recompute()} className="rounded border border-cyan-700 bg-cyan-950 px-3 py-2 text-sm text-cyan-200 hover:bg-cyan-900 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-cyan-400">
          {recomputing ? 'Recomputing…' : 'Recompute analytics'}
        </button>
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={showHull} onChange={(e) => setShowHull(e.target.checked)} className="h-4 w-4 accent-rose-500" />
          Sybil hulls
        </label>
        <span aria-live="polite" className="text-xs text-slate-400">{loading ? 'Loading graph…' : statsLine}</span>
      </div>

      <fieldset className="mb-2 flex flex-wrap gap-x-4 gap-y-1">
        <legend className="sr-only">Node type filters</legend>
        {ALL_NODE_TYPES.map((type) => (
          <label key={type} className="flex items-center gap-1.5 text-xs text-slate-300">
            <input type="checkbox" checked={nodeTypes.has(type)} onChange={() => toggle(nodeTypes, type, setNodeTypes)} className="h-3.5 w-3.5" style={{ accentColor: NODE_COLORS[type] }} />
            <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: NODE_COLORS[type] }} />
            {type}
          </label>
        ))}
      </fieldset>
      <fieldset className="mb-3 flex flex-wrap gap-x-4 gap-y-1">
        <legend className="sr-only">Edge type filters</legend>
        {ALL_EDGE_TYPES.map((type) => (
          <label key={type} className="flex items-center gap-1.5 text-xs text-slate-400">
            <input type="checkbox" checked={edgeTypes.has(type)} onChange={() => toggle(edgeTypes, type, setEdgeTypes)} className="h-3.5 w-3.5" style={{ accentColor: EDGE_COLORS[type] }} />
            {type}
          </label>
        ))}
      </fieldset>

      <div className="relative flex min-h-0 flex-1 gap-3">
        <div ref={containerRef} className="relative h-[62vh] min-h-[420px] flex-1 overflow-hidden rounded border border-line bg-ink">
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={`Force-directed trust graph with ${visibleNodes.length} visible nodes and ${visibleEdges.length} visible edges${replayAt ? `, replay snapshot as of ${replayAt}` : ''}. Use search to select a node by keyboard.`}
            className="block cursor-grab active:cursor-grabbing"
            onClick={(e) => { const n = pickAt(e.clientX, e.clientY); if (n) void selectNode(n.id); }}
            onMouseMove={(e) => {
              const n = pickAt(e.clientX, e.clientY);
              const rect = canvasRef.current?.getBoundingClientRect();
              setHover(n && rect ? { node: n, x: e.clientX - rect.left, y: e.clientY - rect.top } : null);
            }}
            onMouseLeave={() => setHover(null)}
          />
          {/* SVG overlay: selection ring only */}
          {selected && selectedPos && (
            <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full">
              <circle
                cx={selectedPos.x * t.k + t.x}
                cy={selectedPos.y * t.k + t.y}
                r={16}
                fill="none"
                stroke="#facc15"
                strokeWidth={2}
                strokeDasharray="4 3"
              />
            </svg>
          )}
          {hover && (
            <div
              role="tooltip"
              className="pointer-events-none absolute z-10 max-w-xs rounded border border-line bg-panel2/95 px-3 py-2 text-xs shadow-xl"
              style={{ left: Math.min(hover.x + 14, (sizeRef.current.width || 600) - 220), top: hover.y + 14 }}
            >
              <div className="font-semibold text-slate-100">{hover.node.label}</div>
              <div className="text-slate-400">{hover.node.type} · {hover.node.id}</div>
              <div className="text-slate-400">
                trust {hover.node.trust === null ? '—' : hover.node.trust.toFixed(3)}
                {hover.node.sybil ? ' · SYBIL' : ''}
                {hover.node.cluster !== null ? ` · cluster ${hover.node.cluster}` : ''}
              </div>
            </div>
          )}
          {replayAt && (
            <div role="status" className="pointer-events-none absolute left-3 top-3 z-10 rounded border border-amber-500/70 bg-amber-950/85 px-3 py-1.5 font-mono text-xs font-semibold text-amber-200">
              ⏪ REPLAY · graph as of {replayAt.replace('T', ' ').replace(/\.\d{3}Z$/, 'Z')}
            </div>
          )}
          {!loading && !error && nodes.length === 0 && (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-slate-400">
              Graph engine returned no nodes yet. Seed policies/events, then Reload graph.
            </div>
          )}
        </div>

        {selectedId && (
          <aside
            role="dialog"
            aria-modal="false"
            aria-label={`Node detail: ${selected?.label ?? selectedId}`}
            className="absolute right-0 top-0 z-20 flex max-h-full w-full max-w-sm flex-col overflow-auto rounded border border-line bg-panel shadow-2xl sm:relative sm:w-80"
          >
            <div className="flex items-start gap-2 border-b border-line px-4 py-3">
              <span aria-hidden="true" className="mt-1 h-3 w-3 shrink-0 rounded-full" style={{ background: NODE_COLORS[selected?.type ?? ''] ?? '#94a3b8' }} />
              <div className="min-w-0 flex-1">
                <h2 className="truncate font-semibold text-slate-100">{detail?.node.label ?? selected?.label ?? selectedId}</h2>
                <p className="break-all text-xs text-slate-400">{selectedId}</p>
              </div>
              <button
                ref={drawerCloseRef}
                type="button"
                onClick={closeDrawer}
                aria-label="Close node detail (Esc)"
                className="rounded border border-line px-2 py-1 text-sm hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400"
              >
                ✕
              </button>
            </div>
            <div className="space-y-4 px-4 py-3 text-sm">
              {detailError && <p role="alert" className="text-amber-300">Detail fetch failed: {detailError}</p>}
              {!detail && !detailError && <p className="text-slate-400">Loading detail…</p>}
              {detail && (
                <>
                  <dl className="grid grid-cols-2 gap-2 text-xs">
                    <div><dt className="text-slate-500">Type</dt><dd>{detail.node.type}</dd></div>
                    <div><dt className="text-slate-500">Trust</dt><dd>{detail.trust ?? detail.node.trust ?? '—'}</dd></div>
                    <div><dt className="text-slate-500">Cluster</dt><dd>{detail.cluster ?? detail.node.cluster ?? '—'}</dd></div>
                    <div><dt className="text-slate-500">Sybil</dt><dd>{detail.node.sybil ? 'YES — ringed red' : 'no'}</dd></div>
                  </dl>
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Properties</h3>
                    {Object.keys(detail.node.props).length === 0
                      ? <p className="text-slate-500">No properties.</p>
                      : (
                        <dl className="space-y-1 font-mono text-xs">
                          {Object.entries(detail.node.props).map(([k, v]) => (
                            <div key={k} className="flex gap-2">
                              <dt className="shrink-0 text-cyan-300">{k}</dt>
                              <dd className="min-w-0 break-all text-slate-300">{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                  </div>
                  {(['outbound', 'inbound'] as const).map((dir) => (
                    <div key={dir}>
                      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                        {dir === 'outbound' ? 'Outbound' : 'Inbound'} edges ({detail[dir].length})
                      </h3>
                      <ul className="space-y-1 text-xs">
                        {detail[dir].slice(0, 40).map((e) => {
                          const other = dir === 'outbound' ? e.target : e.source;
                          return (
                            <li key={e.id}>
                              <button type="button" onClick={() => void selectNode(other)} className="w-full truncate rounded px-1 py-0.5 text-left hover:bg-panel2 focus:outline-none focus:ring-1 focus:ring-cyan-400">
                                <span style={{ color: EDGE_COLORS[e.type] ?? '#94a3b8' }}>{e.type}</span>{' '}
                                <span className="text-slate-300">{nodeById.get(other)?.label ?? other}</span>
                              </button>
                            </li>
                          );
                        })}
                        {detail[dir].length === 0 && <li className="text-slate-500">None.</li>}
                      </ul>
                    </div>
                  ))}
                </>
              )}
              {pathNote && (
                <p aria-live="polite" className="rounded border border-yellow-500/40 bg-yellow-950/30 px-3 py-2 text-xs text-yellow-200">
                  {pathNote}
                </p>
              )}
            </div>
          </aside>
        )}
      </div>
      <TimelinePanel onToast={onToast} onSnapshot={applySnapshot} onLive={exitReplay} />
      <p className="mt-2 text-xs text-slate-500">
        Drag to pan, scroll to zoom, click a node for detail + shortest path to the nearest contradicted/denied node.
        Layout runs in a Web Worker; rendering is canvas (DPR-aware), so 1,000 nodes stay interactive.
        Amber ⚠ rings mark contradicted nodes; red hulls mark Sybil clusters (both as of T during replay).
      </p>
    </section>
  );
}
