import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, type ApiClient } from '../api';
import {
  REPLAY_SPEEDS, advanceTime, clampTime, formatRangeDuration, formatReplayTime,
  scrubPercent, stepTime, summarizeDiff, type ReplaySpeed,
} from '../timeline';
import type { TimelineDiff, TimelineEvent, TimelineRange, TimelineSnapshot } from '../types';
import { OfflineBanner } from './OfflineBanner';

export type DiffMode = 'previous' | 'live';

export interface TimelinePanelProps {
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  client?: ApiClient;
  /** Called with each fetched snapshot; the graph view renders it as of T. */
  onSnapshot: (snapshot: TimelineSnapshot) => void;
  /** Called when the operator exits replay back to the live graph. */
  onLive: () => void;
}

const btn = 'rounded border border-line bg-panel px-3 py-1.5 text-sm hover:bg-panel2 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-cyan-400';

export function TimelinePanel({ onToast, client = api, onSnapshot, onLive }: TimelinePanelProps) {
  const [range, setRange] = useState<TimelineRange | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [rangeLoading, setRangeLoading] = useState(true);
  /** Playhead in epoch ms; null = live mode (not replaying). */
  const [positionMs, setPositionMs] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [snapshot, setSnapshot] = useState<TimelineSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [diff, setDiff] = useState<TimelineDiff | null>(null);
  const [diffMode, setDiffMode] = useState<DiffMode>('previous');
  const [diffLabel, setDiffLabel] = useState('');
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [retryNonce, setRetryNonce] = useState(0);

  const lastFetchedMsRef = useRef<number | null>(null);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  const minMs = range?.minTs ? Date.parse(range.minTs) : null;
  const maxMs = range?.maxTs ? Date.parse(range.maxTs) : null;
  const hasHistory = minMs !== null && maxMs !== null && maxMs > minMs;
  const replaying = positionMs !== null;

  const loadRange = useCallback(async () => {
    setRangeLoading(true);
    try {
      const r = await client.timelineRange();
      setRange(r);
      setRangeError(null);
    } catch (err) {
      setRangeError(errorMessage(err));
    } finally {
      setRangeLoading(false);
    }
  }, [client]);

  useEffect(() => { void loadRange(); }, [loadRange]);

  // Playback clock: advance the playhead; snapshot fetching below debounces.
  useEffect(() => {
    if (!playing || positionMs === null || minMs === null || maxMs === null) return;
    let last = Date.now();
    const id = setInterval(() => {
      const now = Date.now();
      const elapsed = now - last;
      last = now;
      setPositionMs((prev) => {
        if (prev === null) return prev;
        const { positionMs: next, ended } = advanceTime(prev, minMs, maxMs, elapsed, speed);
        if (ended) setPlaying(false);
        return next;
      });
    }, 200);
    return () => clearInterval(id);
  }, [playing, positionMs === null, minMs, maxMs, speed]); // eslint-disable-line react-hooks/exhaustive-deps

  // Debounced snapshot + diff + nearby-events fetch for the playhead.
  useEffect(() => {
    if (positionMs === null || minMs === null || maxMs === null) return;
    const ctrl = new AbortController();
    const atIso = new Date(positionMs).toISOString();
    const id = setTimeout(() => {
      setFetching(true);
      const previousMs = lastFetchedMsRef.current;
      const diffFromMs = diffMode === 'live' ? positionMs : (previousMs ?? minMs);
      const diffToMs = diffMode === 'live' ? maxMs : positionMs;
      const windowMs = Math.max(60_000, (maxMs - minMs) / 20);
      const eventsFromIso = new Date(Math.max(minMs, positionMs - windowMs)).toISOString();
      void (async () => {
        try {
          const snap = await client.timelineSnapshot(atIso, ctrl.signal);
          if (ctrl.signal.aborted) return;
          setSnapshot(snap);
          setSnapshotError(null);
          onSnapshotRef.current(snap);
          lastFetchedMsRef.current = positionMs;
        } catch (err) {
          if (ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
          setSnapshotError(errorMessage(err));
        } finally {
          if (!ctrl.signal.aborted) setFetching(false);
        }
        // Diff + events are supporting context: failures degrade quietly.
        if (diffFromMs !== diffToMs) {
          try {
            const d = await client.timelineDiff(
              new Date(diffFromMs).toISOString(), new Date(diffToMs).toISOString(), ctrl.signal,
            );
            if (!ctrl.signal.aborted) {
              setDiff(d);
              setDiffLabel(diffMode === 'live'
                ? `Changes from ${formatReplayTime(positionMs)} up to live`
                : `Changes from ${formatReplayTime(diffFromMs)} to ${formatReplayTime(positionMs)}`);
            }
          } catch { if (!ctrl.signal.aborted) setDiff(null); }
        } else if (!ctrl.signal.aborted) {
          setDiff(null);
          setDiffLabel('');
        }
        try {
          const evs = await client.timelineEvents(eventsFromIso, atIso, 50, ctrl.signal);
          if (!ctrl.signal.aborted) setEvents(evs.slice(-8));
        } catch { if (!ctrl.signal.aborted) setEvents([]); }
      })();
    }, 250);
    return () => { clearTimeout(id); ctrl.abort(); };
  }, [positionMs, minMs, maxMs, diffMode, client, retryNonce]);

  const enterReplay = (atMs: number) => {
    if (minMs === null || maxMs === null) return;
    setPositionMs(clampTime(atMs, minMs, maxMs));
  };

  const exitReplay = useCallback(() => {
    setPlaying(false);
    setPositionMs(null);
    setSnapshot(null);
    setDiff(null);
    setEvents([]);
    setSnapshotError(null);
    lastFetchedMsRef.current = null;
    onLive();
    onToast('Returned to the live graph', 'info');
  }, [onLive, onToast]);

  const togglePlay = () => {
    if (!hasHistory || minMs === null || maxMs === null) return;
    if (playing) { setPlaying(false); return; }
    if (positionMs === null || positionMs >= maxMs) setPositionMs(minMs);
    setPlaying(true);
  };

  const step = (dir: 1 | -1) => {
    if (!hasHistory || minMs === null || maxMs === null) return;
    setPlaying(false);
    setPositionMs(stepTime(positionMs ?? maxMs, minMs, maxMs, dir));
  };

  const summary = diff ? summarizeDiff(diff) : null;
  const sliderValue = positionMs ?? maxMs ?? 0;

  return (
    <section
      aria-label="Time-travel incident replay"
      className={`mt-3 rounded border p-4 ${replaying ? 'border-amber-600/60 bg-amber-950/20' : 'border-line bg-panel'}`}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Time-Travel Incident Replay</h2>
        <span
          role="status"
          aria-label={replaying ? 'Replay mode: showing historical graph state' : 'Live mode'}
          className={`rounded border px-2 py-0.5 text-xs font-semibold ${replaying ? 'border-amber-500 text-amber-300' : 'border-emerald-700 text-emerald-300'}`}
        >
          {replaying ? 'REPLAY' : 'LIVE'}
        </span>
        {range && hasHistory && (
          <span className="text-xs text-slate-400">
            {range.eventCount} event(s) · {formatRangeDuration(minMs!, maxMs!)}
          </span>
        )}
        {fetching && <span role="status" className="text-xs text-amber-300">Loading snapshot…</span>}
        <span className="ml-auto flex gap-1.5">
          <button type="button" onClick={() => void loadRange()} className={btn}>Refresh range</button>
          <button
            type="button"
            onClick={exitReplay}
            disabled={!replaying}
            aria-label="Exit replay and return to the live graph"
            className="rounded bg-emerald-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-600 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-emerald-300"
          >
            ● Live
          </button>
        </span>
      </div>

      {rangeError && (
        <OfflineBanner
          service="Graph engine timeline (:8000)"
          message={`${rangeError} — live graph above is unaffected.`}
          onRetry={() => void loadRange()}
        />
      )}
      {snapshotError && (
        <OfflineBanner
          service="Timeline snapshot"
          message={snapshotError}
          onRetry={() => setRetryNonce((n) => n + 1)}
        />
      )}

      {!rangeError && rangeLoading && !range && (
        <p role="status" className="text-sm text-slate-400">Checking recorded timeline…</p>
      )}
      {!rangeError && !rangeLoading && !hasHistory && (
        <p className="rounded border border-dashed border-line px-4 py-6 text-center text-sm text-slate-500">
          No recorded history yet — the timeline is empty. Run traffic or a chaos scenario,
          then Refresh range to scrub back through the incident.
        </p>
      )}

      {hasHistory && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => step(-1)} aria-label="Step back" className={btn}>⏮ Step back</button>
            <button
              type="button"
              onClick={togglePlay}
              aria-label={playing ? 'Pause replay' : 'Play replay'}
              aria-pressed={playing}
              className="rounded bg-amber-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-300"
            >
              {playing ? '⏸ Pause' : '▶ Play'}
            </button>
            <button type="button" onClick={() => step(1)} aria-label="Step forward" className={btn}>Step forward ⏭</button>
            <div role="group" aria-label="Playback speed" className="flex gap-1">
              {REPLAY_SPEEDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={speed === s}
                  aria-label={`Playback speed ${s}x`}
                  onClick={() => setSpeed(s)}
                  className={`rounded border px-2 py-1.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-cyan-400 ${speed === s ? 'border-cyan-500 bg-cyan-950 text-cyan-200' : 'border-line text-slate-400 hover:bg-panel2'}`}
                >
                  {s}x
                </button>
              ))}
            </div>
            <label className="ml-auto flex items-center gap-2 text-xs text-slate-400">
              Diff against
              <select
                value={diffMode}
                onChange={(e) => setDiffMode(e.target.value as DiffMode)}
                aria-label="Diff comparison target"
                className="rounded border border-line bg-panel px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-cyan-400"
              >
                <option value="previous">previous position</option>
                <option value="live">live (latest)</option>
              </select>
            </label>
          </div>

          <label htmlFor="timeline-scrubber" className="sr-only">
            Replay timeline scrubber. Arrow keys scrub, space plays or pauses.
          </label>
          <input
            id="timeline-scrubber"
            type="range"
            min={minMs!}
            max={maxMs!}
            step={Math.max(1, Math.round((maxMs! - minMs!) / 1000))}
            value={sliderValue}
            aria-label="Replay timeline scrubber"
            aria-valuetext={replaying
              ? `Graph as of ${formatReplayTime(sliderValue)}, ${scrubPercent(sliderValue, minMs!, maxMs!).toFixed(0)} percent through recorded history`
              : 'Live graph; scrub left to enter replay'}
            onChange={(e) => { setPlaying(false); enterReplay(Number(e.target.value)); }}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Spacebar') {
                e.preventDefault();
                togglePlay();
              }
            }}
            className="mt-3 w-full accent-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-slate-500">
            <span>{formatReplayTime(minMs!)}</span>
            <span
              aria-live={playing ? 'off' : 'polite'}
              aria-atomic="true"
              className={replaying ? 'font-semibold text-amber-200' : 'text-emerald-300'}
            >
              {replaying
                ? `As of ${formatReplayTime(positionMs!)} (${scrubPercent(positionMs!, minMs!, maxMs!).toFixed(1)}%)`
                : 'Live — scrub or press Play to replay history'}
            </span>
            <span>{formatReplayTime(maxMs!)}</span>
          </div>

          {replaying && snapshot && (
            <div className="mt-3 grid gap-3 lg:grid-cols-[1fr_1.2fr_1fr]">
              <div className="rounded border border-line bg-black/20 p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Graph as of T
                </h3>
                <dl className="grid grid-cols-2 gap-2 text-center">
                  {([
                    ['Nodes', snapshot.counts.nodes],
                    ['Edges', snapshot.counts.edges],
                    ['Sybil clusters', snapshot.counts.sybilClusters],
                    ['Contradictions', snapshot.counts.contradictions],
                  ] as const).map(([label, value]) => (
                    <div key={label} className="rounded border border-line bg-panel px-2 py-2">
                      <dt className="text-[11px] uppercase tracking-wide text-slate-500">{label}</dt>
                      <dd className={`text-lg font-bold ${label === 'Sybil clusters' && value > 0 ? 'text-rose-300' : label === 'Contradictions' && value > 0 ? 'text-amber-300' : ''}`}>
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
                {snapshot.sybilClusters.length > 0 && (
                  <ul aria-label="Sybil clusters as of T" className="mt-2 space-y-1 text-xs text-rose-300">
                    {snapshot.sybilClusters.map((c) => (
                      <li key={c.id}>⚠ {c.id}: {c.size} node(s) — hull drawn on graph</li>
                    ))}
                  </ul>
                )}
                {snapshot.contradictions.length > 0 && (
                  <ul aria-label="Contradictions as of T" className="mt-2 space-y-1 text-xs text-amber-200">
                    {snapshot.contradictions.slice(0, 5).map((c) => (
                      <li key={c.id}>⚠ [{c.severity}] {c.title}</li>
                    ))}
                    {snapshot.contradictions.length > 5 && (
                      <li className="text-slate-500">…and {snapshot.contradictions.length - 5} more</li>
                    )}
                  </ul>
                )}
              </div>

              <div className="rounded border border-line bg-black/20 p-3" aria-live="polite">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Diff summary
                </h3>
                {summary && diff ? (
                  <>
                    <p className="mb-2 text-[11px] text-slate-500">{diffLabel}</p>
                    {summary.isEmpty
                      ? <p className="text-sm text-slate-400">No changes in this window.</p>
                      : (
                        <ul className="space-y-1 text-sm text-slate-300">
                          {summary.addedNodes > 0 && <li><span className="font-mono text-emerald-300">+{summary.addedNodes}</span> node(s) added{diff.addedNodes.length ? `: ${diff.addedNodes.slice(0, 4).map((n) => n.label).join(', ')}${diff.addedNodes.length > 4 ? '…' : ''}` : ''}</li>}
                          {summary.removedNodes > 0 && <li><span className="font-mono text-rose-300">−{summary.removedNodes}</span> node(s) removed</li>}
                          {summary.addedEdges > 0 && <li><span className="font-mono text-emerald-300">+{summary.addedEdges}</span> edge(s) added</li>}
                          {summary.removedEdges > 0 && <li><span className="font-mono text-rose-300">−{summary.removedEdges}</span> edge(s) removed</li>}
                          {summary.newContradictions > 0 && <li className="text-amber-200">⚠ {summary.newContradictions} new contradiction(s): {diff.newContradictions.slice(0, 3).map((c) => c.title).join('; ')}</li>}
                          {summary.resolvedContradictions > 0 && <li className="text-emerald-300">✓ {summary.resolvedContradictions} contradiction(s) resolved</li>}
                          {summary.newSybilClusters > 0 && <li className="text-rose-300">⚠ {summary.newSybilClusters} new Sybil cluster(s)</li>}
                        </ul>
                      )}
                    {summary.topMovers.length > 0 && (
                      <>
                        <h4 className="mb-1 mt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                          Top trust movers
                        </h4>
                        <ul className="space-y-1 font-mono text-xs">
                          {summary.topMovers.map((m) => (
                            <li key={m.nodeId} className="flex flex-wrap gap-x-2">
                              <span className="min-w-0 flex-1 truncate text-slate-300">{m.label}</span>
                              <span className="text-slate-500">
                                {m.from !== null ? m.from.toFixed(3) : '—'} → {m.to !== null ? m.to.toFixed(3) : '—'}
                              </span>
                              <span className={m.delta >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                                {m.delta >= 0 ? '+' : ''}{m.delta.toFixed(3)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </>
                ) : (
                  <p className="text-sm text-slate-500">Scrub to another position to compute a diff.</p>
                )}
              </div>

              <div className="rounded border border-line bg-black/20 p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  Events leading up to T
                </h3>
                {events.length === 0
                  ? <p className="text-sm text-slate-500">No events in the window before T.</p>
                  : (
                    <ol aria-label="Timeline events before T" className="space-y-1.5 font-mono text-[11px]">
                      {events.map((ev) => (
                        <li key={ev.id} className="rounded border border-line bg-panel px-2 py-1.5">
                          <span className="text-cyan-300">{ev.type}</span>{' '}
                          <time className="text-slate-500">{formatReplayTime(Date.parse(ev.ts))}</time>
                          <div className="break-all text-slate-400">{ev.summary}</div>
                        </li>
                      ))}
                    </ol>
                  )}
              </div>
            </div>
          )}
          {replaying && !snapshot && !snapshotError && (
            <p role="status" className="mt-3 text-sm text-slate-400">Loading graph state as of T…</p>
          )}
          <p className="mt-2 text-[11px] text-slate-500">
            Keyboard: focus the scrubber, ←/→ scrub, Space play/pause. 1x plays the full
            recorded range in 60s. Snapshot Sybil hulls and contradiction rings (amber ⚠)
            are drawn on the graph above.
          </p>
        </>
      )}
    </section>
  );
}
