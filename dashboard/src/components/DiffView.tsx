export function diffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'text-cyan-300 bg-cyan-950/40';
  if (line.startsWith('+')) return 'text-emerald-300 bg-emerald-950/40';
  if (line.startsWith('-')) return 'text-rose-300 bg-rose-950/40';
  return 'text-slate-300';
}

export function DiffView({ diff, label }: { diff: string; label?: string }) {
  const lines = diff ? diff.split('\n') : [];
  if (!lines.length) {
    return <p className="text-sm text-slate-400">No diff provided.</p>;
  }
  return (
    <div
      role="region"
      aria-label={label ?? 'Diff'}
      className="overflow-auto rounded border border-line bg-black/40 font-mono text-xs leading-5"
    >
      {lines.map((line, i) => (
        <div key={i} data-diff-line className={`whitespace-pre px-3 ${diffLineClass(line)}`}>
          {line || ' '}
        </div>
      ))}
    </div>
  );
}
