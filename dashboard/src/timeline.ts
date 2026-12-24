import type { TimelineDiff, TrustDelta } from './types';

/**
 * Pure replay-scrubber logic for Time-Travel Incident Replay.
 * Kept out of the component so play/pause/speed/step behaviour is unit
 * testable without timers or a DOM.
 *
 * Playback speed semantics: 1x traverses the whole recorded range in
 * FULL_RANGE_MS (60s) of wall time — replaying an hour-long incident at
 * literal real-time speed would be useless. 0.5x/2x/4x scale that rate.
 */
export const REPLAY_SPEEDS = [0.5, 1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];
export const FULL_RANGE_MS = 60_000;
/** One step (button or arrow-key nudge) moves 1% of the range. */
export const STEP_FRACTION = 0.01;

export function clampTime(ms: number, minMs: number, maxMs: number): number {
  if (!Number.isFinite(ms)) return minMs;
  return Math.min(maxMs, Math.max(minMs, ms));
}

export function stepMs(minMs: number, maxMs: number): number {
  const range = Math.max(0, maxMs - minMs);
  return Math.max(1000, range * STEP_FRACTION);
}

export function stepTime(currentMs: number, minMs: number, maxMs: number, dir: 1 | -1): number {
  return clampTime(currentMs + dir * stepMs(minMs, maxMs), minMs, maxMs);
}

/** Advance the playhead. `ended` is true once it reaches (or passes) maxMs. */
export function advanceTime(
  currentMs: number,
  minMs: number,
  maxMs: number,
  elapsedWallMs: number,
  speed: ReplaySpeed,
): { positionMs: number; ended: boolean } {
  const range = Math.max(0, maxMs - minMs);
  if (range === 0 || elapsedWallMs <= 0) {
    return { positionMs: clampTime(currentMs, minMs, maxMs), ended: currentMs >= maxMs };
  }
  const delta = elapsedWallMs * speed * (range / FULL_RANGE_MS);
  const next = currentMs + delta;
  return { positionMs: clampTime(next, minMs, maxMs), ended: next >= maxMs };
}

export function scrubPercent(positionMs: number, minMs: number, maxMs: number): number {
  const range = maxMs - minMs;
  if (range <= 0) return 100;
  return Math.min(100, Math.max(0, ((positionMs - minMs) / range) * 100));
}

export function formatReplayTime(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
}

export function formatRangeDuration(minMs: number, maxMs: number): string {
  const secs = Math.max(0, Math.round((maxMs - minMs) / 1000));
  if (secs < 60) return `${secs}s of history`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${secs % 60}s of history`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m of history`;
  return `${Math.floor(secs / 86400)}d ${Math.floor((secs % 86400) / 3600)}h of history`;
}

export interface DiffSummary {
  addedNodes: number;
  removedNodes: number;
  addedEdges: number;
  removedEdges: number;
  newContradictions: number;
  resolvedContradictions: number;
  newSybilClusters: number;
  /** Largest trust moves first (by |delta|), capped at `limit`. */
  topMovers: TrustDelta[];
  isEmpty: boolean;
}

export function summarizeDiff(diff: TimelineDiff, limit = 5): DiffSummary {
  const topMovers = [...diff.trustDeltas]
    .filter((d) => Number.isFinite(d.delta) && d.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, Math.max(0, limit));
  const counts = {
    addedNodes: diff.addedNodes.length,
    removedNodes: diff.removedNodes.length,
    addedEdges: diff.addedEdges.length,
    removedEdges: diff.removedEdges.length,
    newContradictions: diff.newContradictions.length,
    resolvedContradictions: diff.resolvedContradictions.length,
    newSybilClusters: diff.newSybilClusters.length,
  };
  return {
    ...counts,
    topMovers,
    isEmpty: Object.values(counts).every((n) => n === 0) && topMovers.length === 0,
  };
}
