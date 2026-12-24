import { useState } from 'react';
import { api, errorMessage, type ApiClient } from '../api';
import type { ChaosReport, ChaosScenario } from '../types';
import { OfflineBanner } from './OfflineBanner';

export const SCENARIOS: { id: ChaosScenario; label: string; blurb: string }[] = [
  { id: 'normal', label: 'Normal traffic', blurb: 'Well-behaved agent pays for market-alpha / contract-audit / deep-scrape.' },
  { id: 'rogue-loop', label: 'Rogue loop', blurb: 'Agent hammers paid APIs in a tight loop — velocity + budget caps should trip.' },
  { id: 'rogue-injection', label: 'Rogue injection', blurb: 'Prompt-injected agent tries to pay an attacker payTo / denied seller.' },
  { id: 'price-spike', label: 'Price spike', blurb: 'Seller price jumps to $45.00 — per-tx cap should block the payment.' },
  { id: 'sybil-ring', label: 'Sybil ring', blurb: 'Ring of fake agents endorses/pays each other — sybil detection should flag it.' },
];

export function ChaosPanel({
  onToast, client = api,
}: {
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  client?: ApiClient;
}) {
  const [running, setRunning] = useState<ChaosScenario | null>(null);
  const [report, setReport] = useState<ChaosReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastScenario, setLastScenario] = useState<ChaosScenario | null>(null);

  const run = async (scenario: ChaosScenario) => {
    setRunning(scenario);
    setLastScenario(scenario);
    setError(null);
    try {
      const r = await client.chaos(scenario);
      setReport(r);
      onToast(`Chaos ${r.scenario}: ${r.allowed} allowed, ${r.blocked} blocked of ${r.attempts} attempts`,
        r.blocked > 0 || scenario === 'normal' ? 'success' : 'info');
    } catch (err) {
      setError(errorMessage(err));
      onToast(`Chaos ${scenario} failed: ${errorMessage(err)}`, 'error');
    } finally { setRunning(null); }
  };

  return (
    <section aria-label="Chaos scenarios" className="min-h-0 flex-1">
      {error && (
        <OfflineBanner
          service="Gateway (:4021)"
          message={error}
          onRetry={() => { if (lastScenario) void run(lastScenario); }}
        />
      )}
      <h2 className="mb-1 text-lg font-semibold">Chaos scenarios</h2>
      <p className="mb-4 text-sm text-slate-400">
        Each scenario runs against the gateway&apos;s own paid APIs (admin token) and returns a report.
        Watch the Telemetry panel for the live wire log while it runs.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5" role="group" aria-label="Scenario buttons">
        {SCENARIOS.map((s) => (
          <div key={s.id} className="flex flex-col rounded border border-line bg-panel p-4">
            <h3 className="font-semibold text-slate-100">{s.label}</h3>
            <p className="mt-1 flex-1 text-xs leading-5 text-slate-400">{s.blurb}</p>
            <button
              type="button"
              disabled={running !== null}
              aria-busy={running === s.id}
              onClick={() => void run(s.id)}
              className="mt-3 rounded bg-orange-600 px-3 py-2 text-sm font-semibold text-white hover:bg-orange-500 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-orange-300"
            >
              {running === s.id ? 'Running…' : `Run ${s.id}`}
            </button>
          </div>
        ))}
      </div>

      <div aria-live="polite" className="mt-4">
        {running && <p role="status" className="text-sm text-amber-300">Running {running} against the gateway…</p>}
        {report && !running && (
          <div className="rounded border border-line bg-panel p-4">
            <h3 className="font-semibold">
              Report: <span className="font-mono text-orange-300">{report.scenario}</span>
            </h3>
            <dl className="mt-3 grid grid-cols-3 gap-3 text-center">
              <div className="rounded border border-line bg-black/30 py-3">
                <dt className="text-xs uppercase tracking-wide text-slate-500">Attempts</dt>
                <dd className="text-2xl font-bold">{report.attempts}</dd>
              </div>
              <div className="rounded border border-emerald-900 bg-emerald-950/30 py-3">
                <dt className="text-xs uppercase tracking-wide text-emerald-400">Allowed</dt>
                <dd className="text-2xl font-bold text-emerald-300">{report.allowed}</dd>
              </div>
              <div className="rounded border border-rose-900 bg-rose-950/30 py-3">
                <dt className="text-xs uppercase tracking-wide text-rose-400">Blocked</dt>
                <dd className="text-2xl font-bold text-rose-300">{report.blocked}</dd>
              </div>
            </dl>

            <h4 className="mb-1 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">Blocks by reason</h4>
            {Object.keys(report.blocksByReason ?? {}).length === 0
              ? <p className="text-sm text-slate-400">Nothing was blocked.</p>
              : (
                <ul className="space-y-1 text-sm">
                  {Object.entries(report.blocksByReason).map(([reason, count]) => (
                    <li key={reason} className="flex gap-2">
                      <span className="font-mono font-semibold text-rose-300">{count}×</span>
                      <span className="text-slate-300">{reason}</span>
                    </li>
                  ))}
                </ul>
              )}

            <h4 className="mb-1 mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">
              Details ({report.details?.length ?? 0})
            </h4>
            <ol className="max-h-80 space-y-1.5 overflow-auto font-mono text-xs">
              {(report.details ?? []).map((d, i) => (
                <li key={i} className="break-all rounded border border-line bg-black/30 px-3 py-1.5 text-slate-300">
                  {typeof d === 'string' ? d : JSON.stringify(d)}
                </li>
              ))}
              {(report.details ?? []).length === 0 && <li className="text-slate-500">No detail rows.</li>}
            </ol>
          </div>
        )}
        {!report && !running && !error && (
          <p className="rounded border border-dashed border-line px-4 py-8 text-center text-sm text-slate-500">
            No report yet — run a scenario above.
          </p>
        )}
      </div>
    </section>
  );
}
