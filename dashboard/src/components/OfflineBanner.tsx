export function OfflineBanner({
  service, message, onRetry,
}: { service: string; message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded border border-amber-500/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
      <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-amber-400" />
      <p className="min-w-0 flex-1">
        <strong>{service} unreachable.</strong> <span className="break-words text-amber-200/80">{message}</span>
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded border border-amber-400/60 px-3 py-1 font-medium hover:bg-amber-400/10 focus:outline-none focus:ring-2 focus:ring-amber-300"
      >
        Retry
      </button>
    </div>
  );
}
