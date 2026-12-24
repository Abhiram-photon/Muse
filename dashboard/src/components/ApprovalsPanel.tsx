import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, errorMessage, type ApiClient } from '../api';
import { approvalUrgency, formatCountdown, isExpired, shortId } from '../approvals';
import type { ApprovalAuditEntry, ApprovalRequest } from '../types';
import { fmtUsd } from './BudgetBar';
import { OfflineBanner } from './OfflineBanner';

type Decision = 'approve' | 'reject';

export interface ApprovalsPanelProps {
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  client?: ApiClient;
  /** Reports the pending count so the nav badge stays in sync. */
  onCountChange?: (count: number) => void;
  pollMs?: number;
}

const URGENCY_CLASS: Record<string, string> = {
  expired: 'border-rose-600 text-rose-300',
  critical: 'border-rose-600 text-rose-300',
  soon: 'border-amber-600 text-amber-300',
  normal: 'border-line text-slate-400',
  none: 'border-line text-slate-500',
};

function trustClass(trust: number | null): string {
  if (trust === null) return 'text-slate-400';
  if (trust >= 0.7) return 'text-emerald-300';
  if (trust >= 0.4) return 'text-amber-300';
  return 'text-rose-300';
}

export function ApprovalsPanel({
  onToast, client = api, onCountChange, pollMs = 5000,
}: ApprovalsPanelProps) {
  const [pending, setPending] = useState<ApprovalRequest[]>([]);
  const [audit, setAudit] = useState<ApprovalAuditEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; decision: Decision } | null>(null);
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busyRef = useRef<string | null>(null);
  /** Ids decided this session: filtered from polls so a lagging gateway
   *  response cannot resurrect an already-decided request. */
  const decidedRef = useRef<Set<string>>(new Set());
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;

  // 1s tick drives the expiry countdowns.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const load = useCallback(async () => {
    try {
      const [queue, log] = await Promise.all([
        client.approvals(),
        client.approvalAudit().catch(() => null),
      ]);
      // Don't clobber an optimistic removal still in flight.
      if (!busyRef.current) {
        const fresh = queue.filter((q) => !decidedRef.current.has(q.id));
        setPending(fresh);
        onCountChangeRef.current?.(fresh.length);
      }
      if (log) setAudit(log);
      setError(null);
      setUnauthorized(false);
    } catch (err) {
      setUnauthorized(err instanceof ApiError && (err.status === 401 || err.status === 403));
      setError(errorMessage(err));
    } finally {
      setLoaded(true);
    }
  }, [client]);

  // Poll like the telemetry budgets (5s); WS carries no approval events.
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), pollMs);
    return () => clearInterval(id);
  }, [load, pollMs]);

  const decide = async (item: ApprovalRequest, decision: Decision) => {
    const index = pending.findIndex((p) => p.id === item.id);
    const decisionReason = reason.trim() || undefined;
    // Optimistic removal; rolled back below if the gateway refuses.
    setPending((prev) => {
      const next = prev.filter((p) => p.id !== item.id);
      onCountChangeRef.current?.(next.length);
      return next;
    });
    setConfirm(null);
    setReason('');
    setBusyId(item.id);
    busyRef.current = item.id;
    try {
      if (decision === 'approve') await client.approveApproval(item.id, decisionReason);
      else await client.rejectApproval(item.id, decisionReason);
      decidedRef.current.add(item.id);
      onToast(
        `${decision === 'approve' ? 'Approved' : 'Rejected'} ${fmtUsd(item.amountUsd)} ` +
        `for agent ${shortId(item.agent)}${item.tool ? ` (${item.tool})` : ''}`,
        decision === 'approve' ? 'success' : 'info',
      );
      busyRef.current = null;
      setBusyId(null);
      await load(); // refresh queue + audit log with the recorded decision
    } catch (err) {
      // Roll back: restore the item at its original position.
      setPending((prev) => {
        if (prev.some((p) => p.id === item.id)) return prev;
        const next = [...prev];
        next.splice(Math.min(Math.max(index, 0), next.length), 0, item);
        onCountChangeRef.current?.(next.length);
        return next;
      });
      setUnauthorized(err instanceof ApiError && (err.status === 401 || err.status === 403));
      onToast(`${decision === 'approve' ? 'Approve' : 'Reject'} failed: ${errorMessage(err)}`, 'error');
      busyRef.current = null;
      setBusyId(null);
    }
  };

  return (
    <section aria-label="Human-in-the-loop step-up approvals" className="min-h-0 flex-1">
      {error && (
        <OfflineBanner
          service={unauthorized ? 'Gateway approvals (unauthorized)' : 'Gateway (:4021)'}
          message={unauthorized
            ? `${error} — check VITE_ADMIN_TOKEN matches the gateway ADMIN_TOKEN.`
            : error}
          onRetry={() => void load()}
        />
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Step-Up Approval Queue</h2>
        <span
          role="status"
          aria-label={`${pending.length} approval(s) pending`}
          className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${pending.length > 0 ? 'bg-amber-600 text-white' : 'bg-slate-800 text-slate-400'}`}
        >
          {pending.length} pending
        </span>
        <p className="w-full text-sm text-slate-400 sm:w-auto sm:flex-1">
          Payments the guardrail held for a human decision. Approving releases the
          payment; rejecting blocks it. Decisions are written to the audit log.
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="rounded border border-line bg-panel px-3 py-1.5 text-sm hover:bg-panel2 focus:outline-none focus:ring-2 focus:ring-cyan-400"
        >
          Refresh
        </button>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.3fr_1fr]">
        <div aria-live="polite" aria-label="Pending approvals" className="min-w-0 space-y-3">
          {loaded && pending.length === 0 && !error && (
            <p className="rounded border border-dashed border-line px-4 py-10 text-center text-sm text-slate-500">
              ✓ No pending approvals. Step-up requests from the guardrail will appear here
              (polling every {Math.round(pollMs / 1000)}s).
            </p>
          )}
          {!loaded && <p role="status" className="text-sm text-slate-400">Loading approval queue…</p>}
          {pending.map((item) => {
            const urgency = approvalUrgency(item.expiresAt, nowMs);
            const expired = isExpired(item.expiresAt, nowMs);
            const confirming = confirm?.id === item.id;
            return (
              <article
                key={item.id}
                aria-label={`Approval ${item.id}: ${fmtUsd(item.amountUsd)} from ${item.agent} to ${item.seller}`}
                className={`rounded border bg-panel p-4 ${urgency === 'critical' || urgency === 'expired' ? 'border-rose-700/70' : 'border-line'}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xl font-bold text-slate-50">{fmtUsd(item.amountUsd)}</span>
                  {item.amountRaw && item.amountUsd !== null && (
                    <span className="font-mono text-[11px] text-slate-500">raw {item.amountRaw}</span>
                  )}
                  <span
                    role="timer"
                    aria-label={`Time remaining: ${formatCountdown(item.expiresAt, nowMs)}`}
                    className={`rounded border px-2 py-0.5 font-mono text-xs ${URGENCY_CLASS[urgency]}`}
                  >
                    ⏳ {formatCountdown(item.expiresAt, nowMs)}
                  </span>
                  <span className="ml-auto text-xs text-slate-500">
                    trust{' '}
                    <span className={`font-mono font-semibold ${trustClass(item.trustScore)}`}>
                      {item.trustScore === null ? '—' : item.trustScore.toFixed(3)}
                    </span>
                  </span>
                </div>
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-slate-500">Agent</dt>
                    <dd className="break-all font-mono text-cyan-200" title={item.agent}>{shortId(item.agent)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-slate-500">Seller</dt>
                    <dd className="break-all font-mono text-emerald-200" title={item.seller}>{shortId(item.seller)}</dd>
                  </div>
                  {(item.tool || item.resource) && (
                    <div className="min-w-0 sm:col-span-2">
                      <dt className="text-slate-500">{item.tool ? 'Tool / resource' : 'Resource'}</dt>
                      <dd className="break-all font-mono text-slate-300">
                        {item.tool ?? ''}{item.tool && item.resource ? ' · ' : ''}{item.resource ?? ''}
                      </dd>
                    </div>
                  )}
                  <div className="min-w-0 sm:col-span-2">
                    <dt className="text-slate-500">Why it was held</dt>
                    <dd className="text-amber-200">{item.reason}</dd>
                  </div>
                  {item.createdAt && (
                    <div>
                      <dt className="text-slate-500">Requested</dt>
                      <dd className="font-mono text-slate-400">{item.createdAt.replace('T', ' ').replace(/\.\d{3}Z$/, 'Z')}</dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-slate-500">Approval id</dt>
                    <dd className="break-all font-mono text-slate-500">{item.id}</dd>
                  </div>
                </dl>

                {confirming ? (
                  <div
                    role="group"
                    aria-label={`Confirm ${confirm.decision} for approval ${item.id}`}
                    className={`mt-3 rounded border p-3 ${confirm.decision === 'approve' ? 'border-emerald-700 bg-emerald-950/30' : 'border-rose-700 bg-rose-950/30'}`}
                  >
                    <p className="text-sm font-medium">
                      {confirm.decision === 'approve'
                        ? `Approve ${fmtUsd(item.amountUsd)} to ${shortId(item.seller)}? The payment will be released.`
                        : `Reject ${fmtUsd(item.amountUsd)} to ${shortId(item.seller)}? The payment will stay blocked.`}
                    </p>
                    <label htmlFor={`reason-${item.id}`} className="mt-2 block text-xs text-slate-400">
                      Reason (optional, recorded in audit log)
                    </label>
                    <input
                      id={`reason-${item.id}`}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder={confirm.decision === 'approve' ? 'e.g. verified with agent owner' : 'e.g. seller not recognized'}
                      className="mt-1 w-full rounded border border-line bg-ink px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-cyan-400"
                    />
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={busyId !== null}
                        aria-busy={busyId === item.id}
                        onClick={() => void decide(item, confirm.decision)}
                        aria-label={`Confirm ${confirm.decision} approval ${item.id}`}
                        className={`rounded px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-40 focus:outline-none focus:ring-2 ${confirm.decision === 'approve' ? 'bg-emerald-600 hover:bg-emerald-500 focus:ring-emerald-300' : 'bg-rose-600 hover:bg-rose-500 focus:ring-rose-300'}`}
                      >
                        {busyId === item.id ? 'Sending…' : `Confirm ${confirm.decision}`}
                      </button>
                      <button
                        type="button"
                        disabled={busyId !== null}
                        onClick={() => { setConfirm(null); setReason(''); }}
                        className="rounded border border-line px-3 py-1.5 text-sm hover:bg-panel2 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-cyan-400"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={busyId !== null || expired}
                      onClick={() => { setConfirm({ id: item.id, decision: 'approve' }); setReason(''); }}
                      aria-label={`Approve ${fmtUsd(item.amountUsd)} payment from ${item.agent} to ${item.seller}`}
                      className="rounded bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-emerald-300"
                    >
                      ✓ Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId !== null || expired}
                      onClick={() => { setConfirm({ id: item.id, decision: 'reject' }); setReason(''); }}
                      aria-label={`Reject ${fmtUsd(item.amountUsd)} payment from ${item.agent} to ${item.seller}`}
                      className="rounded bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-rose-300"
                    >
                      ✕ Reject
                    </button>
                    {expired && (
                      <span role="status" className="self-center text-xs text-rose-300">
                        Expired — the gateway will drop this request; refresh to clear it.
                      </span>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>

        <div className="min-w-0 rounded border border-line bg-panel p-4">
          <h3 className="mb-3 font-semibold">Decision audit log</h3>
          {audit.length === 0 ? (
            <p className="text-sm text-slate-500">
              No decisions recorded yet. Approved, rejected, and expired requests will be listed here.
            </p>
          ) : (
            <ol aria-label="Approval decision audit log" className="max-h-[640px] space-y-2 overflow-auto pr-1">
              {audit.map((entry) => (
                <li key={entry.id} className="rounded border border-line bg-black/20 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded border px-1.5 py-0.5 font-semibold uppercase ${
                      entry.decision === 'approved'
                        ? 'border-emerald-700 text-emerald-300'
                        : entry.decision === 'rejected'
                          ? 'border-rose-700 text-rose-300'
                          : 'border-slate-600 text-slate-400'
                    }`}>
                      {entry.decision}
                    </span>
                    <span className="font-semibold text-slate-200">{fmtUsd(entry.amountUsd)}</span>
                    {entry.tool && <span className="font-mono text-slate-400">{entry.tool}</span>}
                    {entry.decidedAt && (
                      <time className="ml-auto font-mono text-[11px] text-slate-500">
                        {entry.decidedAt.replace('T', ' ').replace(/\.\d{3}Z$/, 'Z')}
                      </time>
                    )}
                  </div>
                  {(entry.agent || entry.seller) && (
                    <p className="mt-1 break-all font-mono text-[11px] text-slate-500">
                      {entry.agent ? shortId(entry.agent) : '?'} → {entry.seller ? shortId(entry.seller) : '?'}
                      {entry.resource ? ` · ${entry.resource}` : ''}
                    </p>
                  )}
                  {entry.reason && <p className="mt-1 text-slate-300">“{entry.reason}”</p>}
                  <p className="mt-1 font-mono text-[11px] text-slate-600">
                    approval {entry.approvalId}{entry.actor ? ` · by ${entry.actor}` : ''}
                  </p>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </section>
  );
}
