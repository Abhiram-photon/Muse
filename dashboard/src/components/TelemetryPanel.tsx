import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage, type ApiClient } from '../api';
import type { AdminState } from '../types';
import type { TelemetryEvent, WsStatus } from '../telemetry';
import { BudgetBar, fmtUsd } from './BudgetBar';
import { OfflineBanner } from './OfflineBanner';

const TYPE_CLASS: Record<string, string> = {
  'payment.required': 'text-amber-300 border-amber-700',
  'payment.verified': 'text-cyan-300 border-cyan-700',
  'payment.settled': 'text-emerald-300 border-emerald-700',
  'guardrail.blocked': 'text-rose-300 border-rose-700',
  'voucher.accumulated': 'text-pink-300 border-pink-700',
  'batch.settled': 'text-violet-300 border-violet-700',
  'agent.frozen': 'text-sky-300 border-sky-700',
  'chaos.report': 'text-orange-300 border-orange-700',
};

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function describeEvent(ev: TelemetryEvent): string[] {
  const lines: string[] = [];
  const d = ev.data;
  const required = rec(d.paymentRequired);
  if (Object.keys(required).length) {
    const accepts = Array.isArray(required.accepts) ? required.accepts.map(rec) : [];
    lines.push(`PAYMENT-REQUIRED x402Version=${String(required.x402Version ?? '?')} resource=${String(rec(required.resource).url ?? '')}`);
    for (const a of accepts) {
      lines.push(`  accepts ${String(a.scheme)} ${String(a.network)} amount=${String(a.amount)} payTo=${String(a.payTo)} asset=${String(a.asset)}`);
    }
  }
  const payload = rec(d.paymentPayload);
  if (Object.keys(payload).length) {
    const inner = rec(payload.payload);
    const sig = String(inner.signature ?? '');
    lines.push(`PAYMENT-SIGNATURE sig=${sig ? `${sig.slice(0, 18)}…` : '(none)'}`);
    const auth = rec(inner.authorization);
    if (Object.keys(auth).length) {
      lines.push(`  authorization from=${String(auth.from)} to=${String(auth.to)} value=${String(auth.value)} nonce=${String(auth.nonce).slice(0, 18)}…`);
    }
    const voucher = rec(inner.voucher);
    if (Object.keys(voucher).length) {
      lines.push(`  voucher escrowId=${String(voucher.escrowId)} seq=${String(voucher.sequence)} cumulative=${String(voucher.cumulativeAmount)}`);
    }
  }
  const settlement = rec(d.settlement);
  if (Object.keys(settlement).length) {
    lines.push(`PAYMENT-RESPONSE success=${String(settlement.success)} tx=${String(settlement.transaction)} amount=${String(settlement.amount)} payer=${String(settlement.payer)}`);
  }
  const reasons = d.reasons;
  if (Array.isArray(reasons) && reasons.length) {
    lines.push(`GUARDRAIL BLOCKED reasons: ${reasons.map(String).join('; ')}`);
  }
  if (!lines.length) {
    const summary = Object.entries(d)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .slice(0, 6)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ');
    lines.push(summary || JSON.stringify(d).slice(0, 240));
  }
  return lines;
}

export function TelemetryPanel({
  events, wsStatus, onToast, client = api,
}: {
  events: TelemetryEvent[];
  wsStatus: WsStatus;
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  client?: ApiClient;
}) {
  const [state, setState] = useState<AdminState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [manualAgent, setManualAgent] = useState('');

  const load = useCallback(async () => {
    try {
      setState(await client.adminState());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [client]);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [load]);

  const act = async (key: string, label: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      onToast(`${label} succeeded`, 'success');
      await load();
    } catch (err) {
      onToast(`${label} failed: ${errorMessage(err)}`, 'error');
    } finally { setBusy(null); }
  };

  const counters = state
    ? Object.entries(state.counters)
        .filter(([k, v]) => ['string', 'number', 'boolean'].includes(typeof v) && !k.includes('|') && k.length <= 40)
        .slice(0, 8)
    : [];

  return (
    <section aria-label="Telemetry and budgets" className="min-h-0 flex-1">
      {error && <OfflineBanner service="Gateway (:4021)" message={error} onRetry={() => void load()} />}
      <div className="grid gap-4 xl:grid-cols-[1.2fr_1fr]">
        <div className="min-w-0 rounded border border-line bg-panel p-4">
          <div className="mb-2 flex items-center gap-2">
            <h2 className="font-semibold">Live wire log</h2>
            <span
              role="status"
              aria-label={`Telemetry WebSocket ${wsStatus}`}
              className={`rounded border px-2 py-0.5 text-xs ${wsStatus === 'open' ? 'border-emerald-700 text-emerald-300' : 'border-amber-700 text-amber-300'}`}
            >
              WS {wsStatus}
            </span>
            <span className="text-xs text-slate-500">{events.length} event(s) buffered</span>
          </div>
          <div
            role="log"
            aria-label="Decoded x402 telemetry events"
            aria-live="polite"
            className="max-h-[560px] space-y-2 overflow-auto pr-1"
          >
            {events.length === 0 && (
              <p className="py-8 text-center text-sm text-slate-400">
                No telemetry yet. Run a chaos scenario (panel 4) or pay a gateway API —
                decoded PAYMENT-REQUIRED / SIGNATURE / RESPONSE headers will stream here.
              </p>
            )}
            {[...events].reverse().map((ev, i) => (
              <article key={`${ev.ts}-${ev.correlationId}-${i}`} className="rounded border border-line bg-black/30 px-3 py-2 font-mono text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded border px-1.5 py-0.5 font-semibold ${TYPE_CLASS[ev.type] ?? 'text-slate-300 border-slate-600'}`}>
                    {ev.type}
                  </span>
                  <time className="text-slate-500">{ev.ts}</time>
                  {ev.correlationId && <span className="truncate text-slate-500">{ev.correlationId}</span>}
                </div>
                {describeEvent(ev).map((line, j) => (
                  <div key={j} className={`mt-1 break-all ${line.startsWith('GUARDRAIL') ? 'font-semibold text-rose-300' : 'text-slate-300'}`}>
                    {line}
                  </div>
                ))}
              </article>
            ))}
          </div>
        </div>

        <div className="min-w-0 space-y-4">
          <div className="rounded border border-line bg-panel p-4">
            <div className="mb-3 flex items-center gap-2">
              <h2 className="font-semibold">Agent budgets</h2>
              <button type="button" onClick={() => void load()} className="ml-auto rounded border border-line px-2.5 py-1 text-xs hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400">
                Refresh state
              </button>
            </div>
            {counters.length > 0 && (
              <dl className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                {counters.map(([k, v]) => (
                  <span key={k}>{k}: <span className="font-mono text-slate-200">{String(v)}</span></span>
                ))}
              </dl>
            )}
            <div className="space-y-4">
              {(state?.agents ?? []).map((a) => (
                <div key={a.address} className="rounded border border-line bg-black/20 p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <span className="break-all font-mono text-xs text-cyan-200">{a.address}</span>
                    {a.frozen && <span className="rounded bg-sky-950 px-1.5 py-0.5 text-[11px] font-semibold text-sky-300">FROZEN</span>}
                    <span className="text-[11px] text-slate-500">per-tx cap {fmtUsd(a.perTxCapUsd)}</span>
                    <span className="ml-auto flex gap-1.5">
                      <button
                        type="button"
                        disabled={busy !== null || a.frozen}
                        onClick={() => void act(`freeze-${a.address}`, `Freeze ${a.address}`, () => client.freeze(a.address))}
                        aria-label={`Freeze agent ${a.address}`}
                        className="rounded bg-sky-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-sky-600 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-sky-300"
                      >
                        Freeze
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null || !a.frozen}
                        onClick={() => void act(`unfreeze-${a.address}`, `Unfreeze ${a.address}`, () => client.unfreeze(a.address))}
                        aria-label={`Unfreeze agent ${a.address}`}
                        className="rounded border border-sky-700 px-2.5 py-1 text-xs text-sky-200 hover:bg-sky-950 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-sky-300"
                      >
                        Unfreeze
                      </button>
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    <BudgetBar label="Hourly spend" spent={a.spentHourlyUsd} cap={a.hourlyCapUsd} />
                    <BudgetBar label="Daily spend" spent={a.spentDailyUsd} cap={a.dailyCapUsd} />
                  </div>
                </div>
              ))}
              {state && state.agents.length === 0 && (
                <p className="text-sm text-slate-400">Gateway reports no agents yet.</p>
              )}
              {!state && !error && <p className="text-sm text-slate-400">Loading gateway state…</p>}
            </div>
            <form
              className="mt-4 flex flex-wrap gap-2 border-t border-line pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (manualAgent.trim()) void act('freeze-manual', `Freeze ${manualAgent.trim()}`, () => client.freeze(manualAgent.trim()));
              }}
            >
              <label htmlFor="freeze-agent" className="sr-only">Agent address to freeze</label>
              <input
                id="freeze-agent"
                value={manualAgent}
                onChange={(e) => setManualAgent(e.target.value)}
                placeholder="0x… agent address"
                className="min-w-[200px] flex-1 rounded border border-line bg-ink px-3 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-cyan-400"
              />
              <button type="submit" disabled={busy !== null || !manualAgent.trim()} className="rounded bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-600 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-sky-300">
                Freeze agent
              </button>
              <button
                type="button"
                disabled={busy !== null || !manualAgent.trim()}
                onClick={() => void act('unfreeze-manual', `Unfreeze ${manualAgent.trim()}`, () => client.unfreeze(manualAgent.trim()))}
                className="rounded border border-sky-700 px-3 py-1.5 text-xs text-sky-200 hover:bg-sky-950 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-sky-300"
              >
                Unfreeze
              </button>
            </form>
          </div>

          <div className="rounded border border-line bg-panel p-4">
            <h2 className="mb-3 font-semibold">Upto voucher escrows</h2>
            <div className="space-y-4">
              {(state?.escrows ?? []).map((e) => {
                const accumulated = e.cumulativeAmountUsd ?? e.settledAmountUsd;
                return (
                  <div key={e.id} className="rounded border border-line bg-black/20 p-3">
                    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono text-pink-200">escrow #{e.id}</span>
                      {e.closed && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">CLOSED</span>}
                      {e.sequence !== null && <span className="text-slate-500">seq {e.sequence}</span>}
                      <button
                        type="button"
                        disabled={busy !== null || e.closed}
                        onClick={() => void act(`settle-${e.id}`, `Settle batch escrow ${e.id}`, () => client.settleBatch(e.id))}
                        aria-label={`Settle batch for escrow ${e.id}`}
                        className="ml-auto rounded bg-violet-700 px-2.5 py-1 font-semibold text-white hover:bg-violet-600 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-violet-300"
                      >
                        {busy === `settle-${e.id}` ? 'Settling…' : 'Settle Batch'}
                      </button>
                    </div>
                    {(e.agent || e.seller) && (
                      <p className="mb-2 break-all font-mono text-[11px] text-slate-500">
                        {e.agent ?? '?'} → {e.seller ?? '?'}
                      </p>
                    )}
                    <BudgetBar label="Escrow accumulated vs max" spent={accumulated} cap={e.maxAmountUsd} />
                    {e.settledAmountUsd !== null && (
                      <p className="mt-1 text-[11px] text-slate-500">already settled {fmtUsd(e.settledAmountUsd)}</p>
                    )}
                  </div>
                );
              })}
              {state && state.escrows.length === 0 && (
                <p className="text-sm text-slate-400">No upto voucher escrows open. Pay with scheme=upto to create one.</p>
              )}
              {!state && !error && <p className="text-sm text-slate-400">Loading escrows…</p>}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
