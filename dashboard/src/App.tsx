import { useCallback, useEffect, useRef, useState } from 'react';
import { api, defaultConfig } from './api';
import { TelemetryClient, type TelemetryEvent, type WsStatus } from './telemetry';
import { shortcutForKey } from './shortcuts';
import { GraphPanel } from './components/GraphPanel';
import { ContradictionsPanel } from './components/ContradictionsPanel';
import { TelemetryPanel } from './components/TelemetryPanel';
import { ChaosPanel } from './components/ChaosPanel';
import { ApprovalsPanel } from './components/ApprovalsPanel';

const PANELS = [
  { id: 'graph', label: 'Graph' },
  { id: 'contradictions', label: 'Contradictions' },
  { id: 'telemetry', label: 'Telemetry' },
  { id: 'chaos', label: 'Chaos' },
  { id: 'approvals', label: 'Approvals' },
] as const;

interface Toast { id: number; msg: string; kind: 'info' | 'error' | 'success' }

export default function App() {
  const [panel, setPanel] = useState(0);
  const [wsStatus, setWsStatus] = useState<WsStatus>('closed');
  const [graphOk, setGraphOk] = useState<boolean | null>(null);
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const fitRef = useRef<(() => void) | null>(null);
  const closeDrawerRef = useRef<(() => void) | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const toastId = useRef(0);

  const onToast = useCallback((msg: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastId.current;
    setToasts((prev) => (prev.some((t) => t.msg === msg) ? prev : [...prev.slice(-2), { id, msg, kind }]));
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 7000);
  }, []);

  // Telemetry WebSocket (auto-reconnecting) — lives for the whole session so
  // events keep buffering while other panels are shown.
  useEffect(() => {
    const client = new TelemetryClient(defaultConfig.gatewayUrl, defaultConfig.telemetryToken, {
      onStatus: setWsStatus,
      onEvent: (ev) => {
        setEvents((prev) => [...prev.slice(-299), ev]);
        if (ev.type === 'guardrail.blocked') {
          const reasons = Array.isArray(ev.data.reasons) ? ev.data.reasons.map(String).join('; ') : '';
          onToast(`Guardrail blocked a payment${reasons ? `: ${reasons}` : ''}`, 'error');
        }
      },
    });
    client.connect();
    return () => client.disconnect();
  }, [onToast]);

  // Graph-engine health poll.
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const h = await api.graphHealth();
        if (alive) setGraphOk(h.status === 'ok' || Boolean(h.status));
      } catch {
        if (alive) setGraphOk(false);
      }
    };
    void check();
    const id = setInterval(() => void check(), 5000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Pending HITL approvals badge: poll the gateway queue (admin token).
  // Errors are silent here — the Approvals panel surfaces them with retry.
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const queue = await api.approvals();
        if (alive) setPendingApprovals(queue.length);
      } catch {
        if (alive) setPendingApprovals(null);
      }
    };
    void check();
    const id = setInterval(() => void check(), 10000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Keyboard shortcuts: / f Esc 1-5 (ignored while typing, except Esc).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const action = shortcutForKey(e);
      if (!action) return;
      if (action.kind === 'focus-search') {
        e.preventDefault();
        setPanel(0);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
      } else if (action.kind === 'fit-graph') {
        if (panel === 0) fitRef.current?.();
      } else if (action.kind === 'close-drawer') {
        closeDrawerRef.current?.();
      } else if (action.kind === 'panel') {
        setPanel(action.index);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [panel]);

  const dot = (ok: boolean | null, label: string) => (
    <span className="flex items-center gap-1.5 text-xs text-slate-400" role="status" aria-label={`${label}: ${ok === null ? 'checking' : ok ? 'connected' : 'unreachable'}`}>
      <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${ok === null ? 'bg-slate-500' : ok ? 'bg-emerald-400' : 'bg-rose-500'}`} />
      {label}
    </span>
  );

  return (
    <div className="flex min-h-screen flex-col bg-ink font-sans text-slate-100">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-panel2 focus:px-3 focus:py-2">
        Skip to main content
      </a>
      <header className="border-b border-line bg-panel/80 px-4 py-3">
        <div className="mx-auto flex w-full max-w-[1600px] flex-wrap items-center gap-x-5 gap-y-2">
          <div>
            <h1 className="text-lg font-bold tracking-tight">
              <span className="text-cyan-300">Aegis</span>Graph
              <span className="ml-2 hidden text-xs font-normal uppercase tracking-widest text-slate-500 sm:inline">
                x402 agent-payment firewall
              </span>
            </h1>
          </div>
          <div className="flex items-center gap-4" aria-label="Connection status">
            {dot(wsStatus === 'open' ? true : wsStatus === 'connecting' ? null : false, `Gateway WS ${wsStatus}`)}
            {dot(graphOk, 'Graph engine')}
          </div>
          <nav aria-label="Panels" className="ml-auto">
            <div role="tablist" aria-label="Dashboard panels" className="flex flex-wrap gap-1">
              {PANELS.map((p, i) => (
                <button
                  key={p.id}
                  role="tab"
                  id={`tab-${p.id}`}
                  aria-selected={panel === i}
                  aria-controls={`panel-${p.id}`}
                  onClick={() => setPanel(i)}
                  className={`rounded px-3 py-1.5 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-cyan-400 ${
                    panel === i ? 'bg-cyan-600 text-white' : 'bg-panel2 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {p.label}
                  {p.id === 'approvals' && pendingApprovals !== null && pendingApprovals > 0 && (
                    <span
                      role="status"
                      aria-label={`${pendingApprovals} approval(s) pending`}
                      className="ml-1.5 rounded-full bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-black"
                    >
                      {pendingApprovals}
                    </span>
                  )}
                  <kbd aria-hidden="true" className="ml-1 text-[10px] opacity-60">{i + 1}</kbd>
                </button>
              ))}
            </div>
          </nav>
        </div>
      </header>

      <main id="main" className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col px-4 py-4">
        <div role="tabpanel" id={`panel-${PANELS[panel].id}`} aria-labelledby={`tab-${PANELS[panel].id}`} className="flex min-h-0 flex-1 flex-col">
          {panel === 0 && (
            <GraphPanel onToast={onToast} fitRef={fitRef} searchRef={searchRef} closeDrawerRef={closeDrawerRef} />
          )}
          {panel === 1 && <ContradictionsPanel onToast={onToast} />}
          {panel === 2 && <TelemetryPanel events={events} wsStatus={wsStatus} onToast={onToast} />}
          {panel === 3 && <ChaosPanel onToast={onToast} />}
          {panel === 4 && <ApprovalsPanel onToast={onToast} onCountChange={setPendingApprovals} />}
        </div>
      </main>

      <footer className="border-t border-line px-4 py-2 text-center text-[11px] text-slate-500">
        Shortcuts: <kbd>/</kbd> search · <kbd>f</kbd> fit graph · <kbd>Esc</kbd> close drawer · <kbd>1</kbd>–<kbd>5</kbd> panels
        {' '}· gateway {defaultConfig.gatewayUrl} · graph {defaultConfig.graphUrl}
      </footer>

      {/* Toasts + screen-reader live region */}
      <div aria-live="polite" aria-atomic="false" className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0">
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto break-all rounded border px-4 py-3 text-sm shadow-2xl ${
              t.kind === 'error'
                ? 'border-rose-600 bg-rose-950 text-rose-100'
                : t.kind === 'success'
                  ? 'border-emerald-600 bg-emerald-950 text-emerald-100'
                  : 'border-line bg-panel2 text-slate-100'
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
