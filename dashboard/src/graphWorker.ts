/**
 * Force-layout Web Worker. Protocol (typed):
 *  in : {type:'init', nodes, edges, width, height}
 *       {type:'stop'} | {type:'reheat'} | {type:'pin', id, x, y} | {type:'unpin', id}
 *  out: {type:'positions', positions: {id,x,y}[], alpha}
 *       {type:'settled'}
 */
import {
  forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation,
  type Simulation, type SimulationLinkDatum, type SimulationNodeDatum,
} from 'd3';

export interface WorkerNodeInput { id: string; type: string; sybil: boolean }
export interface WorkerEdgeInput { source: string; target: string }
export type WorkerInbound =
  | { type: 'init'; nodes: WorkerNodeInput[]; edges: WorkerEdgeInput[]; width: number; height: number }
  | { type: 'stop' }
  | { type: 'reheat' }
  | { type: 'pin'; id: string; x: number; y: number }
  | { type: 'unpin'; id: string };
export type WorkerOutbound =
  | { type: 'positions'; positions: { id: string; x: number; y: number }[]; alpha: number }
  | { type: 'settled' };

interface SimNode extends SimulationNodeDatum { id: string }
type SimLink = SimulationLinkDatum<SimNode>;

const ctx = self as unknown as {
  postMessage: (msg: WorkerOutbound) => void;
  onmessage: ((ev: MessageEvent<WorkerInbound>) => void) | null;
};

let simulation: Simulation<SimNode, SimLink> | null = null;
let nodes: SimNode[] = [];

function emit(alpha: number): void {
  ctx.postMessage({
    type: 'positions',
    alpha,
    positions: nodes.map((n) => ({ id: n.id, x: n.x ?? 0, y: n.y ?? 0 })),
  });
}

ctx.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    simulation?.stop();
    const w = msg.width || 900;
    const h = msg.height || 600;
    // Deterministic-ish spiral seed so 1k nodes don't explode from one point.
    nodes = msg.nodes.map((n, i) => {
      const angle = i * 2.399963;
      const radius = 14 * Math.sqrt(i + 1);
      return { id: n.id, x: w / 2 + radius * Math.cos(angle), y: h / 2 + radius * Math.sin(angle) };
    });
    const ids = new Set(nodes.map((n) => n.id));
    const links: SimLink[] = msg.edges
      .filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
      .map((e) => ({ source: e.source, target: e.target }));
    simulation = forceSimulation<SimNode>(nodes)
      .force('link', forceLink<SimNode, SimLink>(links).id((d) => d.id).distance(70).strength(0.35))
      .force('charge', forceManyBody().strength(nodes.length > 400 ? -60 : -160))
      .force('center', forceCenter(w / 2, h / 2))
      .force('collide', forceCollide(11))
      .alphaDecay(nodes.length > 400 ? 0.035 : 0.022)
      .on('tick', () => emit(simulation?.alpha() ?? 0))
      .on('end', () => { emit(0); ctx.postMessage({ type: 'settled' }); });
    emit(1);
  } else if (msg.type === 'stop') {
    simulation?.stop();
  } else if (msg.type === 'reheat') {
    simulation?.alpha(0.6).restart();
  } else if (msg.type === 'pin') {
    const n = nodes.find((x) => x.id === msg.id);
    if (n) { n.fx = msg.x; n.fy = msg.y; simulation?.alpha(0.25).restart(); }
  } else if (msg.type === 'unpin') {
    const n = nodes.find((x) => x.id === msg.id);
    if (n) { n.fx = null; n.fy = null; simulation?.alpha(0.25).restart(); }
  }
};
