import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage, type ApiClient } from '../api';
import type { Contradiction, RemediationPlan } from '../types';
import { DiffView } from './DiffView';
import { OfflineBanner } from './OfflineBanner';

const SEVERITY_CLASS: Record<string, string> = {
  critical: 'bg-rose-600 text-white',
  high: 'bg-rose-950 text-rose-300 border border-rose-700',
  medium: 'bg-amber-950 text-amber-300 border border-amber-700',
  low: 'bg-slate-800 text-slate-300 border border-slate-600',
};

export function ContradictionsPanel({
  onToast, client = api,
}: {
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  client?: ApiClient;
}) {
  const [items, setItems] = useState<Contradiction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [plan, setPlan] = useState<RemediationPlan | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [statusFilter, setStatusFilter] = useState('open');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await client.contradictions(statusFilter);
      setItems(list);
      setSelectedId((prev) => (prev !== null && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? null));
    } catch (err) {
      setError(errorMessage(err));
    } finally { setLoading(false); }
  }, [client, statusFilter]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPlan(null); setConfirming(false); }, [selectedId]);

  const selected = items.find((c) => c.id === selectedId) ?? null;

  const fetchPlan = async () => {
    if (!selected) return;
    setPlanLoading(true);
    try {
      setPlan(await client.remediationPlan(selected.id));
    } catch (err) {
      onToast(`Remediation plan failed: ${errorMessage(err)}`, 'error');
    } finally { setPlanLoading(false); }
  };

  const apply = async () => {
    if (!selected) return;
    setApplying(true);
    try {
      const r = await client.remediationApply(selected.id);
      const tx = r.txHashes.length ? ` tx: ${r.txHashes.join(', ')}` : '';
      if (r.status === 'resolved') {
        onToast(
          `Self-heal resolved: ${r.applied.length} action(s) applied, onChain=${r.onChain}.${tx}`,
          'success',
        );
      } else {
        // On-chain action failed: contradiction stays open, apply is retryable.
        const errs = r.onChainErrors?.length ? ` ${r.onChainErrors.join('; ')}` : '';
        onToast(
          `Self-heal ${r.status} (left open, retryable): onChain=${r.onChain}.${tx}${errs}`,
          'error',
        );
      }
      setConfirming(false);
      setPlan(null);
      await load();
    } catch (err) {
      onToast(`Apply self-heal failed: ${errorMessage(err)}`, 'error');
    } finally { setApplying(false); }
  };

  return (
    <section aria-label="Contradictions" className="min-h-0 flex-1">
      {error && <OfflineBanner service="Graph engine (:8000)" message={error} onRetry={() => void load()} />}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Contradictions</h2>
        <span aria-live="polite" className="text-sm text-slate-400">
          {loading ? 'Loading…' : `${items.length} ${statusFilter}`}
        </span>
        <label className="ml-auto flex items-center gap-2 text-sm text-slate-300">
          Status
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded border border-line bg-panel px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-cyan-400"
          >
            <option value="open">open</option>
            <option value="resolved">resolved</option>
            <option value="all">all</option>
          </select>
        </label>
        <button type="button" onClick={() => void load()} className="rounded border border-line bg-panel px-3 py-1.5 text-sm hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400">
          Refresh
        </button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(280px,380px)_1fr]">
        <ul aria-label="Contradiction list" className="space-y-2">
          {items.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                aria-pressed={c.id === selectedId}
                onClick={() => setSelectedId(c.id)}
                className={`w-full rounded border px-3 py-2.5 text-left focus:outline-none focus:ring-2 focus:ring-cyan-400 ${
                  c.id === selectedId ? 'border-cyan-500 bg-panel2' : 'border-line bg-panel hover:bg-panel2'
                }`}
              >
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase ${SEVERITY_CLASS[c.severity.toLowerCase()] ?? SEVERITY_CLASS.low}`}>
                    {c.severity}
                  </span>
                  <span className="rounded border border-line px-1.5 py-0.5 font-mono text-[11px] text-cyan-300">{c.kind}</span>
                  <span className="text-[11px] text-slate-500">#{c.id} · {c.status}</span>
                </span>
                <span className="mt-1 block break-all text-sm font-medium text-slate-100">{c.title}</span>
                <span className="mt-0.5 block truncate text-xs text-slate-500">{c.nodeIds.join(', ')}</span>
              </button>
            </li>
          ))}
          {!loading && !error && items.length === 0 && (
            <li className="rounded border border-line bg-panel px-4 py-6 text-center text-sm text-slate-400">
              No {statusFilter} contradictions. Policy, contracts and behaviour agree.
            </li>
          )}
        </ul>

        <div className="min-w-0 rounded border border-line bg-panel p-4">
          {!selected ? (
            <p className="text-sm text-slate-400">Select a contradiction to inspect the expected-vs-actual diff.</p>
          ) : (
            <div className="space-y-4">
              <div>
                <h3 className="break-all font-semibold text-slate-100">{selected.title}</h3>
                <p className="text-xs text-slate-500">
                  #{selected.id} · {selected.kind} · severity {selected.severity} · {selected.status}
                  {selected.createdAt ? ` · ${selected.createdAt}` : ''}
                </p>
                <p className="mt-1 break-all font-mono text-xs text-slate-400">{selected.nodeIds.join('  ')}</p>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-emerald-300">Expected (policy)</h4>
                  <pre className="max-h-64 overflow-auto rounded border border-line bg-black/40 p-3 font-mono text-xs text-slate-200">
                    {JSON.stringify(selected.expected, null, 2)}
                  </pre>
                </div>
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-rose-300">Actual (observed)</h4>
                  <pre className="max-h-64 overflow-auto rounded border border-line bg-black/40 p-3 font-mono text-xs text-slate-200">
                    {JSON.stringify(selected.actual, null, 2)}
                  </pre>
                </div>
              </div>

              <div>
                <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Diff</h4>
                <DiffView diff={selected.diff} label={`Diff for contradiction ${selected.id}`} />
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  disabled={planLoading}
                  onClick={() => void fetchPlan()}
                  className="rounded border border-line bg-panel2 px-3 py-2 text-sm hover:bg-slate-800 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-cyan-400"
                >
                  {planLoading ? 'Fetching plan…' : 'Fetch remediation plan'}
                </button>
                {!confirming ? (
                  <button
                    type="button"
                    disabled={applying || selected.status === 'resolved'}
                    onClick={() => setConfirming(true)}
                    className="rounded bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-rose-300"
                  >
                    Apply Self-Heal
                  </button>
                ) : (
                  <span role="alert" className="flex flex-wrap items-center gap-2 text-sm text-amber-200">
                    Apply remediation for #{selected.id} with the admin token?
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => void apply()}
                      className="rounded bg-rose-600 px-3 py-1.5 font-semibold text-white hover:bg-rose-500 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-rose-300"
                    >
                      {applying ? 'Applying…' : 'Confirm apply'}
                    </button>
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => setConfirming(false)}
                      className="rounded border border-line px-3 py-1.5 hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400"
                    >
                      Cancel
                    </button>
                  </span>
                )}
              </div>

              {plan && (
                <div aria-live="polite" className="space-y-3">
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                    Remediation plan ({plan.actions.length} action(s))
                  </h4>
                  <ul className="space-y-2">
                    {plan.actions.map((a, i) => (
                      <li key={i} className="rounded border border-line bg-black/30 p-3 text-sm">
                        <span className="font-mono text-cyan-300">{a.type}</span>{' '}
                        <span className="break-all text-slate-300">{a.target}</span>
                        {Object.keys(a.params ?? {}).length > 0 && (
                          <pre className="mt-1 overflow-auto font-mono text-xs text-slate-400">{JSON.stringify(a.params, null, 2)}</pre>
                        )}
                        {a.diff && <div className="mt-2"><DiffView diff={a.diff} label={`Action ${i + 1} diff`} /></div>}
                      </li>
                    ))}
                    {plan.actions.length === 0 && <li className="text-sm text-slate-400">Plan has no actions.</li>}
                  </ul>
                  {plan.diff && <DiffView diff={plan.diff} label="Remediation plan diff" />}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
