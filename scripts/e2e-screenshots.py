#!/usr/bin/env python3
"""Playwright end-to-end exercise + screenshots against a live local stack.

Prereqs: stack up (make dev / make demo-reset), playwright + chromium
installed (PLAYWRIGHT_BROWSERS_PATH may point at the browser install).
Exercises, in order: graph, Normal MCP agent flow, telemetry/settle-batch,
the four chaos attacks (rogue-loop, rogue-injection, price-spike,
sybil-ring), graph recompute, contradiction diff + Apply Self-Heal,
approvals panel, time-travel replay, plus Stage 2 API checks
(session-keys, approvals, timeline, lock metrics). Screenshots land in
docs/screenshots/ at desktop 1440x900 and mobile 390x844.
Exits non-zero if any flow fails; prints a JSON summary.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "screenshots"
DASH = os.environ.get("DASHBOARD_URL", "http://127.0.0.1:5173")
GW = os.environ.get("GATEWAY_URL", "http://127.0.0.1:4021")
GE = os.environ.get("GRAPH_ENGINE_URL", "http://127.0.0.1:8000")
ADMIN = os.environ.get("ADMIN_TOKEN", "aegis-dev-admin-token")

summary: dict = {"chaos": {}, "stage2_api": {}, "screenshots": []}


def shot(page, name: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / name
    page.screenshot(path=str(path))
    summary["screenshots"].append(str(path.relative_to(ROOT)))
    print(f"shot {name}", flush=True)


def api(url: str, admin: bool = False):
    req = urllib.request.Request(url)
    if admin:
        req.add_header("x-admin-token", ADMIN)
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read().decode()
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return body


def run_chaos(page, scenario: str, shot_name: str) -> None:
    page.get_by_role("tab", name="Chaos").click()
    page.get_by_role("button", name=f"Run {scenario}", exact=True).click()
    page.wait_for_selector(f"text=Report: {scenario}", timeout=120_000)
    page.wait_for_selector("text=Running", state="detached", timeout=120_000)
    text = page.locator("section[aria-label='Chaos scenarios']").inner_text()
    summary["chaos"][scenario] = text.split("Details")[0].strip()[-400:]
    shot(page, shot_name)


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.goto(DASH, wait_until="networkidle", timeout=60_000)
        page.wait_for_selector("text=AegisGraph", timeout=30_000)
        page.wait_for_timeout(5000)  # graph layout + health dots
        page.keyboard.press("f")
        page.wait_for_timeout(800)
        shot(page, "01-graph-desktop.png")

        run_chaos(page, "normal", "02-chaos-normal-desktop.png")

        page.get_by_role("tab", name="Telemetry").click()
        page.wait_for_timeout(1500)
        shot(page, "03-telemetry-desktop.png")
        settle = page.get_by_role("button", name="Settle Batch")
        if settle.count() and settle.first.is_enabled():
            settle.first.click()
            page.wait_for_timeout(2500)
            shot(page, "03b-telemetry-settled-desktop.png")

        run_chaos(page, "rogue-loop", "04-chaos-rogue-loop-desktop.png")
        run_chaos(page, "rogue-injection", "05-chaos-rogue-injection-desktop.png")
        run_chaos(page, "price-spike", "06-chaos-price-spike-desktop.png")
        run_chaos(page, "sybil-ring", "07-chaos-sybil-ring-desktop.png")

        page.get_by_role("tab", name="Graph").click()
        page.get_by_role("button", name="Recompute analytics").click()
        page.wait_for_timeout(4000)
        page.keyboard.press("f")
        page.wait_for_timeout(800)
        shot(page, "08-graph-sybil-desktop.png")

        # Time-travel replay (Stage 2): scrub, play at 4x, pause, back Live.
        page.get_by_text("Time-Travel Incident Replay").evaluate("e => e.scrollIntoView()")
        page.wait_for_timeout(1000)
        slider = page.locator("input[type='range']").first
        if slider.count():
            box = slider.bounding_box()
            if box:
                page.mouse.click(box["x"] + box["width"] * 0.35, box["y"] + box["height"] / 2)
                page.wait_for_timeout(2500)
        shot(page, "09-timeline-replay-desktop.png")
        for label in ("4x", "▶ Play"):
            btn = page.get_by_role("button", name=label)
            if btn.count():
                btn.first.click(force=True)
                page.wait_for_timeout(1500)
        for label in ("⏸ Pause", "● Live"):
            btn = page.get_by_role("button", name=label)
            if btn.count():
                btn.first.click(force=True)
                page.wait_for_timeout(1000)

        # Contradictions: drift diff -> plan -> Apply Self-Heal.
        page.get_by_role("tab", name="Contradictions").click()
        page.wait_for_timeout(2000)
        drift = page.locator("button", has_text="policy_contract_drift").first
        if drift.count() == 0:
            drift = page.get_by_text("policy_contract_drift").first
        drift.click()
        page.wait_for_timeout(1500)
        page.get_by_role("button", name="Fetch remediation plan").click()
        page.wait_for_timeout(2500)
        shot(page, "10-contradiction-diff-desktop.png")
        page.get_by_role("button", name="Apply Self-Heal").click()
        page.wait_for_timeout(800)
        confirm = page.get_by_role("button", name="Confirm apply")
        if confirm.count():
            confirm.first.click()
        page.wait_for_timeout(4000)
        shot(page, "11-self-heal-applied-desktop.png")
        summary["self_heal_page_text"] = page.locator("main").inner_text()[:600]

        page.get_by_role("tab", name="Approvals").click()
        page.wait_for_timeout(2000)
        shot(page, "12-approvals-desktop.png")

        # Mobile 390x844: graph, chaos, contradictions, approvals.
        mob = browser.new_page(viewport={"width": 390, "height": 844},
                               is_mobile=True, has_touch=True)
        mob.goto(DASH, wait_until="networkidle", timeout=60_000)
        mob.wait_for_timeout(5000)
        mob.keyboard.press("f")
        mob.wait_for_timeout(800)
        shot(mob, "13-graph-mobile.png")
        mob.get_by_role("tab", name="Chaos").click()
        mob.wait_for_timeout(1000)
        shot(mob, "14-chaos-mobile.png")
        mob.get_by_role("tab", name="Contradictions").click()
        mob.wait_for_timeout(2000)
        shot(mob, "15-contradictions-mobile.png")
        mob.get_by_role("tab", name="Telemetry").click()
        mob.wait_for_timeout(1500)
        shot(mob, "16-telemetry-mobile.png")
        mob.get_by_role("tab", name="Approvals").click()
        mob.wait_for_timeout(1500)
        shot(mob, "17-approvals-mobile.png")
        browser.close()

    # Stage 2 API surface against the same live stack.
    summary["stage2_api"]["session_keys"] = str(api(f"{GW}/admin/session-keys", True))[:300]
    summary["stage2_api"]["approvals"] = str(api(f"{GW}/admin/approvals", True))[:300]
    summary["stage2_api"]["timeline_range"] = api(f"{GE}/timeline/range")
    metrics = api(f"{GW}/metrics")
    summary["stage2_api"]["lock_metrics"] = [
        ln for ln in str(metrics).splitlines() if ln.startswith("aegis_locks_total")]
    print(json.dumps(summary, indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
