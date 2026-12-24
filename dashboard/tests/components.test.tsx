import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DiffView, diffLineClass } from '../src/components/DiffView';
import { BudgetBar, budgetPercent } from '../src/components/BudgetBar';
import { ChaosPanel } from '../src/components/ChaosPanel';
import { describeEvent } from '../src/components/TelemetryPanel';
import type { ApiClient } from '../src/api';

describe('DiffView', () => {
  it('colors +/-/@@ lines', () => {
    expect(diffLineClass('+ per_tx_cap_usd: 0.50')).toContain('emerald');
    expect(diffLineClass('- per_tx_cap_usd: 5.00')).toContain('rose');
    expect(diffLineClass('@@ policy @@')).toContain('cyan');
    expect(diffLineClass(' context')).toContain('slate');
  });

  it('renders each diff line', () => {
    const { container } = render(<DiffView diff={'@@ cap @@\n- old: 5\n+ new: 0.5'} label="test diff" />);
    const lines = container.querySelectorAll('[data-diff-line]');
    expect(lines).toHaveLength(3);
    expect(lines[1].className).toContain('rose');
    expect(lines[2].className).toContain('emerald');
    expect(screen.getByRole('region', { name: 'test diff' })).toBeTruthy();
  });
});

describe('BudgetBar', () => {
  it('computes clamped percent', () => {
    expect(budgetPercent(2.5, 5)).toBe(50);
    expect(budgetPercent(10, 5)).toBe(100);
    expect(budgetPercent(null, 5)).toBeNull();
    expect(budgetPercent(1, 0)).toBeNull();
  });

  it('renders progressbar ARIA + width, red near cap', () => {
    render(<BudgetBar label="Hourly spend" spent={4.75} cap={5} />);
    const bar = screen.getByRole('progressbar', { name: 'Hourly spend' });
    expect(bar.getAttribute('aria-valuenow')).toBe('95');
    const fill = screen.getByTestId('budget-fill');
    expect(fill.style.width).toBe('95%');
    expect(fill.className).toContain('rose');
    expect(screen.getByText(/\$4\.75 \/ \$5\.00/)).toBeTruthy();
  });
});

describe('ChaosPanel wiring', () => {
  it('runs a scenario via mocked api and renders the report', async () => {
    const chaos = vi.fn(async () => ({
      scenario: 'rogue-loop', attempts: 20, allowed: 4, blocked: 16,
      blocksByReason: { 'hourly cap exceeded': 16 },
      details: [{ attempt: 5, blocked: true }],
    }));
    const client = { chaos } as unknown as ApiClient;
    const onToast = vi.fn();
    render(<ChaosPanel onToast={onToast} client={client} />);

    for (const id of ['normal', 'rogue-loop', 'rogue-injection', 'price-spike', 'sybil-ring']) {
      expect(screen.getByRole('button', { name: `Run ${id}` })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Run rogue-loop' }));
    await waitFor(() => expect(screen.getByText(/Report:/)).toBeTruthy());
    expect(chaos).toHaveBeenCalledWith('rogue-loop');
    expect(screen.getByText('20')).toBeTruthy();
    expect(screen.getByText(/hourly cap exceeded/)).toBeTruthy();
    expect(onToast).toHaveBeenCalled();
  });

  it('shows offline banner with retry when gateway is down', async () => {
    const chaos = vi.fn(async () => { throw new Error('Network error reaching http://localhost:4021/chaos/normal'); });
    const client = { chaos } as unknown as ApiClient;
    render(<ChaosPanel onToast={vi.fn()} client={client} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run normal' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('telemetry wire-log description', () => {
  it('decodes PAYMENT-REQUIRED/SIGNATURE (truncated)/RESPONSE', () => {
    const required = describeEvent({
      type: 'payment.required', ts: 't', correlationId: 'c',
      data: {
        paymentRequired: {
          x402Version: 2,
          resource: { url: 'http://localhost:4021/api/market-alpha' },
          accepts: [{ scheme: 'exact', network: 'eip155:31337', amount: '2000', payTo: '0xSeller', asset: '0xUSDC' }],
        },
      },
    });
    expect(required.join('\n')).toContain('PAYMENT-REQUIRED');
    expect(required.join('\n')).toContain('amount=2000');

    const sig = '0x' + 'ab'.repeat(65);
    const verified = describeEvent({
      type: 'payment.verified', ts: 't', correlationId: 'c',
      data: { paymentPayload: { payload: { signature: sig, authorization: { from: '0xA', to: '0xB', value: '2000', nonce: '0x1234567890abcdef1234' } } } },
    });
    expect(verified.join('\n')).toContain(sig.slice(0, 18));
    expect(verified.join('\n')).not.toContain(sig);

    const blocked = describeEvent({
      type: 'guardrail.blocked', ts: 't', correlationId: 'c',
      data: { reasons: ['sybil cluster', 'denied seller'] },
    });
    expect(blocked[0]).toContain('GUARDRAIL BLOCKED');
    expect(blocked[0]).toContain('sybil cluster');
  });
});
