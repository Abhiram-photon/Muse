/**
 * Pure HITL approval-queue helpers: expiry countdown + urgency.
 * Kept out of the component so the ticking display is unit testable.
 */

export type ApprovalUrgency = 'expired' | 'critical' | 'soon' | 'normal' | 'none';

export function msRemaining(expiresAt: string | null, nowMs: number): number | null {
  if (!expiresAt) return null;
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return null;
  return t - nowMs;
}

export function approvalUrgency(expiresAt: string | null, nowMs: number): ApprovalUrgency {
  const left = msRemaining(expiresAt, nowMs);
  if (left === null) return 'none';
  if (left <= 0) return 'expired';
  if (left < 60_000) return 'critical';
  if (left < 5 * 60_000) return 'soon';
  return 'normal';
}

function humanDuration(absMs: number): string {
  const secs = Math.round(absMs / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${String(secs % 60).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, '0')}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** e.g. "expires in 2m 03s", "expired 45s ago", "no expiry". */
export function formatCountdown(expiresAt: string | null, nowMs: number): string {
  const left = msRemaining(expiresAt, nowMs);
  if (left === null) return 'no expiry';
  if (left <= 0) return `expired ${humanDuration(-left)} ago`;
  return `expires in ${humanDuration(left)}`;
}

export function isExpired(expiresAt: string | null, nowMs: number): boolean {
  const left = msRemaining(expiresAt, nowMs);
  return left !== null && left <= 0;
}

/** Shorten an address/id for dense lists while keeping it recognizable. */
export function shortId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}
