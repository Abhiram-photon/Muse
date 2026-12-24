#!/usr/bin/env python3
"""Measure requestAnimationFrame throughput on a live, large trust graph.

Prerequisites: a running dashboard with at least FPS_MIN_NODES visible nodes,
Playwright for Python, and Chromium. Set CHROMIUM_EXECUTABLE to use an existing
browser binary; otherwise Playwright's installed browser is used.

Example:
  CHROMIUM_EXECUTABLE=/path/to/chromium FPS_SECONDS=15 \
    python3 scripts/fps-benchmark.py

The benchmark measures browser frame delivery, not a hardware-independent
performance guarantee. It exits non-zero for browser errors or an invalid
sample; use FPS_MIN_FPS to turn the measured result into a threshold check.
"""

from __future__ import annotations

import json
import os
import sys

from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright

DASHBOARD_URL = os.environ.get("DASHBOARD_URL", "http://127.0.0.1:5173")
FPS_SECONDS = float(os.environ.get("FPS_SECONDS", "15"))
FPS_MIN_NODES = int(os.environ.get("FPS_MIN_NODES", "1000"))
FPS_MIN_FPS = float(os.environ.get("FPS_MIN_FPS", "0"))
SCREENSHOT = os.environ.get("FPS_SCREENSHOT", "")


def main() -> int:
    if FPS_SECONDS <= 0 or FPS_MIN_NODES < 1 or FPS_MIN_FPS < 0:
        raise ValueError(
            "FPS_SECONDS must be positive; node/fps thresholds cannot be negative"
        )
    errors: list[str] = []
    with sync_playwright() as p:
        launch: dict = {
            "headless": True,
            "args": ["--no-sandbox", "--disable-dev-shm-usage"],
        }
        executable = os.environ.get("CHROMIUM_EXECUTABLE")
        if executable:
            launch["executable_path"] = executable
        browser = p.chromium.launch(**launch)
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.on("pageerror", lambda error: errors.append(f"pageerror: {error}"))
            page.on(
                "console",
                lambda message: (
                    errors.append(f"console: {message.text}")
                    if message.type == "error"
                    else None
                ),
            )
            page.goto(DASHBOARD_URL, wait_until="domcontentloaded", timeout=60_000)
            page.wait_for_function(
                """(minNodes) => {
                  const canvas = document.querySelector('canvas[aria-label*="Force-directed trust graph"]');
                  if (!canvas) return false;
                  const match = /with (\\d+) visible nodes/.exec(canvas.getAttribute('aria-label') || '');
                  return match && Number(match[1]) >= minNodes;
                }""",
                arg=FPS_MIN_NODES,
                timeout=60_000,
            )
            canvas = page.locator('canvas[aria-label*="Force-directed trust graph"]')
            label = canvas.get_attribute("aria-label") or ""
            # Fit the complete graph before sampling, as a user would for the
            # large-graph rendering check.
            page.keyboard.press("f")
            page.wait_for_timeout(1000)
            page.evaluate(
                """() => {
                  window.__fpsSample = { timestamps: [], active: true };
                  const tick = (timestamp) => {
                    if (!window.__fpsSample.active) return;
                    window.__fpsSample.timestamps.push(timestamp);
                    requestAnimationFrame(tick);
                  };
                  requestAnimationFrame(tick);
                }"""
            )
            page.wait_for_timeout(int(FPS_SECONDS * 1000))
            sample = page.evaluate(
                """() => {
                  window.__fpsSample.active = false;
                  const timestamps = window.__fpsSample.timestamps;
                  const intervals = timestamps.slice(1).map((t, i) => t - timestamps[i])
                    .sort((a, b) => a - b);
                  const percentile = (p) => intervals.length
                    ? intervals[Math.min(intervals.length - 1, Math.floor((intervals.length - 1) * p))]
                    : null;
                  const durationMs = timestamps.length > 1
                    ? timestamps[timestamps.length - 1] - timestamps[0] : 0;
                  return {
                    frames: timestamps.length,
                    durationMs,
                    fps: durationMs > 0 ? (timestamps.length - 1) * 1000 / durationMs : 0,
                    p50FrameMs: percentile(0.5),
                    p95FrameMs: percentile(0.95),
                    p99FrameMs: percentile(0.99),
                    maxFrameMs: intervals.length ? intervals[intervals.length - 1] : null,
                  };
                }"""
            )
            if SCREENSHOT:
                page.screenshot(path=SCREENSHOT)
            result = {"canvas": label, **sample, "browserErrors": errors}
            print(json.dumps(result, indent=2))
            if errors or sample["fps"] <= 0 or sample["fps"] < FPS_MIN_FPS:
                return 1
            return 0
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (PlaywrightError, OSError, ValueError) as error:
        print(f"FPS benchmark failed: {error}", file=sys.stderr)
        sys.exit(1)
