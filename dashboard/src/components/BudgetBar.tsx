export function budgetPercent(spent: number | null, cap: number | null): number | null {
  if (spent === null || cap === null || cap <= 0) return null;
  return Math.min(100, Math.max(0, (spent / cap) * 100));
}

export function fmtUsd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `$${v.toFixed(v < 0.01 && v > 0 ? 4 : 2)}`;
}

export function BudgetBar({
  label, spent, cap,
}: { label: string; spent: number | null; cap: number | null }) {
  const pct = budgetPercent(spent, cap);
  const color = pct === null ? 'bg-slate-600' : pct >= 90 ? 'bg-rose-500' : pct >= 70 ? 'bg-amber-400' : 'bg-emerald-400';
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-xs">
        <span className="text-slate-300">{label}</span>
        <span className="font-mono text-slate-400">
          {fmtUsd(spent)} / {fmtUsd(cap)}{pct !== null ? ` (${pct.toFixed(0)}%)` : ''}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct)}
        aria-valuetext={pct === null ? 'unknown' : `${pct.toFixed(0)} percent of cap used`}
        className="h-2.5 overflow-hidden rounded bg-slate-800"
      >
        <div data-testid="budget-fill" className={`h-full rounded ${color} transition-all`} style={{ width: `${pct ?? 0}%` }} />
      </div>
    </div>
  );
}
