/** Hand-rolled Prometheus metrics: counters, latency histogram, gauges. */
export class Metrics {
  private counters = new Map<string, number>();
  private buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
  private histCounts = new Array(this.buckets.length + 1).fill(0) as number[];
  private histSum = 0;
  private histTotal = 0;

  private static esc(v: string): string {
    return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  }
  /**
   * Label-value allowlist: `reason` labels must be stable SCREAMING_SNAKE
   * codes; anything else (free-form errors, attacker-influenced strings)
   * collapses to OTHER so label cardinality stays bounded. Other label
   * values are length-capped.
   */
  private static sanitize(labels: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(labels)) {
      out[k] = k === "reason"
        ? (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) ? v.toUpperCase() : "OTHER")
        : String(v).slice(0, 128);
    }
    return out;
  }
  private static key(name: string, labels: Record<string, string>): string {
    const clean = Metrics.sanitize(labels);
    return `${name}|${Object.entries(clean).sort().map(([k, v]) => `${k}="${Metrics.esc(v)}"`).join(",")}`;
  }
  inc(name: string, labels: Record<string, string> = {}, by = 1): void {
    const key = Metrics.key(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }
  get(name: string, labels: Record<string, string> = {}): number {
    return this.counters.get(Metrics.key(name, labels)) ?? 0;
  }
  observeLatency(seconds: number): void {
    this.histTotal++; this.histSum += seconds;
    const i = this.buckets.findIndex(b => seconds <= b);
    this.histCounts[i === -1 ? this.buckets.length : i]++;
  }
  snapshot(): Record<string, number> { return Object.fromEntries(this.counters); }

  render(spendUtilization: number, gauges: Record<string, number> = {}): string {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const [key, value] of [...this.counters].sort()) {
      const [name, labels] = key.split("|");
      if (!seen.has(name)) { lines.push(`# TYPE ${name} counter`); seen.add(name); }
      lines.push(labels ? `${name}{${labels}} ${value}` : `${name} ${value}`);
    }
    // Ensure headline counters exist even before any traffic.
    for (const name of [
      "aegis_verify_total", "aegis_settle_total", "aegis_guardrail_blocked_total",
      "aegis_locks_total", "aegis_idempotency_total", "aegis_session_denied_total",
      "aegis_hitl_decisions_total",
    ]) {
      if (!seen.has(name)) lines.push(`# TYPE ${name} counter`, `${name} 0`);
    }
    lines.push("# TYPE aegis_http_request_duration_seconds histogram");
    let cumulative = 0;
    this.buckets.forEach((b, i) => {
      cumulative += this.histCounts[i];
      lines.push(`aegis_http_request_duration_seconds_bucket{le="${b}"} ${cumulative}`);
    });
    cumulative += this.histCounts[this.buckets.length];
    lines.push(`aegis_http_request_duration_seconds_bucket{le="+Inf"} ${cumulative}`);
    lines.push(`aegis_http_request_duration_seconds_sum ${this.histSum}`);
    lines.push(`aegis_http_request_duration_seconds_count ${this.histTotal}`);
    lines.push("# TYPE aegis_spend_hourly_utilization gauge");
    lines.push(`aegis_spend_hourly_utilization ${spendUtilization}`);
    for (const name of ["aegis_locks_active", "aegis_hitl_queue_depth"]) {
      lines.push(`# TYPE ${name} gauge`);
      lines.push(`${name} ${gauges[name] ?? 0}`);
    }
    return lines.join("\n") + "\n";
  }
}
