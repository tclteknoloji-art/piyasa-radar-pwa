#!/usr/bin/env python3
"""
Piyasa Radar PWA — Dual-Engine (Chromium + WebKit) Mobile Browser & PWA QA Suite.

Runs deterministic, zero-flake mobile browser emulation checks against an ephemeral
local Node server (`createAppServer({ startFeeds: false })` on 127.0.0.1:0):
  1. Layout & Viewport Fit Matrix (Chromium: 8 mobile + 1 desktop; WebKit: 3 mobile)
     - All 7 views: markets, converter, portfolio, banks, bist, alerts, vip
     - scrollWidth <= clientWidth AND window.innerWidth === viewport.width
     - Zero visible .card / .topbar / .bottom-nav / canvas / .tag overflowing viewport
     - VIP-active narrow-phone check on 320x568
     - iOS auto-zoom prevention (all visible mobile <input>/<select> fontSize >= 16px)
  2. CDP Safe-Area Insets Verification (Chromium)
     - Portrait notch (top=47, bottom=34), Dynamic Island (top=59, bottom=34)
     - Landscape (left=47, right=47, bottom=21)
  3. PWA Standalone Mode, Manifest, Icons, Deep-Link Shortcuts & Offline SW Reload
     - /manifest.webmanifest schema & all icon URLs return HTTP 200 image/png
     - Standalone shim + deep links /#converter, /#portfolio, /#banks
     - SW registration -> activated, lightweight precache, offline reload shell render
  4. Touch Target Hygiene (390x844 mobile)
     - Primary interactive controls size checks & zero overlapping buttons
  5. Runtime Performance & Network Assertions (390x844 mobile)
     - Zero console.error, pageerror, failed local requests
     - CLS < 0.05
     - Zero eager /api/history/XU100 before opening BIST
     - Non-blocking Google Fonts
     - Lightweight SW precache (no icon-512.png)
     - Surgical DOM updates (0 childList teardown on #marketsTbody & #tickerStrip)
       and 0 canvas width reallocations during a live WS tick
  6. Interactive Functional E2E Flows on Mobile (390x844)
     - Theme toggle & persistence
     - Converter %0,2 BSMV forward calculation & swap
     - Bank Spreads %0,2 BSMV stays checked across live WS tick
     - Portfolio add transaction & localStorage reload persistence
     - BIST load, search filter, index chart tooltip without '₺'
     - Alerts note HTML escaping (zero XSS element injection)
     - Chart touch interaction (touchstart on #mainChartCanvas shows tooltip)

Usage:
    python3 tests/mobile_qa.py
    python3 tests/mobile_qa.py --json
    python3 tests/mobile_qa.py --only layout,perf
"""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from playwright.sync_api import Browser, BrowserContext, Page, Playwright, sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent

ALL_VIEWS = ["markets", "advisor", "funds", "converter", "portfolio", "banks", "bist", "alerts"]

IOS_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
)
ANDROID_UA = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36"
)
DESKTOP_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
)


@dataclass(frozen=True)
class ViewportProfile:
    name: str
    width: int
    height: int
    dpr: float
    is_mobile: bool
    has_touch: bool
    user_agent: str


CHROMIUM_VIEWPORTS: list[ViewportProfile] = [
    ViewportProfile("se1_320x568", 320, 568, 2.0, True, True, IOS_UA),
    ViewportProfile("android_360x800", 360, 800, 3.0, True, True, ANDROID_UA),
    ViewportProfile("se_375x667", 375, 667, 2.0, True, True, IOS_UA),
    ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA),
    ViewportProfile("iphone15pro_393x852", 393, 852, 3.0, True, True, IOS_UA),
    ViewportProfile("pixel7_412x915", 412, 915, 2.625, True, True, ANDROID_UA),
    ViewportProfile("landscape_se_667x375", 667, 375, 2.0, True, True, IOS_UA),
    ViewportProfile("landscape_iphone14_844x390", 844, 390, 3.0, True, True, IOS_UA),
    ViewportProfile("desktop_1280x800", 1280, 800, 1.0, False, False, DESKTOP_UA),
]

WEBKIT_VIEWPORTS: list[ViewportProfile] = [
    ViewportProfile("webkit_se_375x667", 375, 667, 2.0, True, True, IOS_UA),
    ViewportProfile("webkit_iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA),
    ViewportProfile("webkit_landscape_844x390", 844, 390, 3.0, True, True, IOS_UA),
]


@dataclass
class CheckResult:
    suite: str
    name: str
    passed: bool
    viewport: str = ""
    view: str = ""
    selector: str = ""
    actual: str = ""
    expected: str = ""
    details: str = ""


@dataclass
class QARunnerState:
    results: list[CheckResult] = field(default_factory=list)

    def record(
        self,
        suite: str,
        name: str,
        passed: bool,
        *,
        viewport: str = "",
        view: str = "",
        selector: str = "",
        actual: str = "",
        expected: str = "",
        details: str = "",
    ) -> bool:
        self.results.append(
            CheckResult(
                suite=suite,
                name=name,
                passed=passed,
                viewport=viewport,
                view=view,
                selector=selector,
                actual=actual,
                expected=expected,
                details=details,
            )
        )
        return passed


NODE_SERVER_BOOTSTRAP = r"""
import { createAppServer } from './server/index.js';

const ctx = createAppServer({ startFeeds: false });

// Keep chart history deterministic & instantaneous without hitting external Yahoo Finance.
if (ctx.bistFeed && typeof ctx.bistFeed._fetchRealSeries === 'function') {
  ctx.bistFeed._fetchRealSeries = async () => [];
}

// Lightweight QA-only endpoint to trigger a real HaremFeed -> WS broadcastTick cycle.
let tickStep = 0;
ctx.app.post('/__qa__/tick', (_req, res) => {
  tickStep += 1;
  const delta = tickStep % 2 === 1 ? 3.5 : -2.25;
  const has = ctx.haremFeed.getQuote('HAS');
  const g24 = ctx.haremFeed.getQuote('GRAM24');
  const usd = ctx.haremFeed.getQuote('USDTRY');
  const payload = {
    data: {
      ALTIN: {
        alis: Number((has.buy + delta).toFixed(2)),
        satis: Number((has.sell + delta).toFixed(2)),
        kapanis: has.prevClose,
        dusuk: Math.min(has.low, has.sell + delta),
        yuksek: Math.max(has.high, has.sell + delta)
      },
      KULCEALTIN: {
        alis: Number((g24.buy + delta).toFixed(2)),
        satis: Number((g24.sell + delta).toFixed(2)),
        kapanis: g24.prevClose,
        dusuk: Math.min(g24.low, g24.sell + delta),
        yuksek: Math.max(g24.high, g24.sell + delta)
      },
      USDTRY: {
        alis: Number((usd.buy + (delta > 0 ? 0.05 : -0.03)).toFixed(4)),
        satis: Number((usd.sell + (delta > 0 ? 0.05 : -0.03)).toFixed(4)),
        kapanis: usd.prevClose
      }
    }
  };
  ctx.haremFeed._handleHaremPayload(payload);
  res.json({
    ok: true,
    step: tickStep,
    hasSell: ctx.haremFeed.getQuote('HAS')?.sell,
    wsClients: ctx.wss.clients.size
  });
});

ctx.server.listen(0, '127.0.0.1', () => {
  const addr = ctx.server.address();
  process.stdout.write(`READY_JSON:${JSON.stringify({ port: addr.port })}\n`);
});

const shutdown = () => {
  try {
    for (const ws of ctx.wss.clients) {
      try { ws.terminate(); } catch {}
    }
    ctx.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  } catch {
    process.exit(0);
  }
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
"""


class EphemeralServer:
    """Manages an isolated local Node server running createAppServer({ startFeeds: false })."""

    def __init__(self, cwd: Path) -> None:
        self.cwd = cwd
        self.proc: subprocess.Popen[str] | None = None
        self.port: int = 0
        self.base_url: str = ""

    def __enter__(self) -> "EphemeralServer":
        self.proc = subprocess.Popen(
            ["node", "--input-type=module", "-e", NODE_SERVER_BOOTSTRAP],
            cwd=str(self.cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            start_new_session=True,
        )
        assert self.proc.stdout is not None
        deadline = time.monotonic() + 15.0
        ready_line = ""
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                err_out = self.proc.stderr.read() if self.proc.stderr else ""
                raise RuntimeError(
                    f"Ephemeral Node server exited early (rc={self.proc.returncode}): {err_out}"
                )
            line = self.proc.stdout.readline()
            if line.startswith("READY_JSON:"):
                ready_line = line[len("READY_JSON:") :].strip()
                break
        if not ready_line:
            self.__exit__(None, None, None)
            raise RuntimeError("Timed out waiting for ephemeral Node server READY_JSON")
        info = json.loads(ready_line)
        self.port = int(info["port"])
        self.base_url = f"http://127.0.0.1:{self.port}"
        return self

    def trigger_tick(self) -> dict[str, Any]:
        req = urllib.request.Request(
            f"{self.base_url}/__qa__/tick",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def http_get(self, path: str) -> tuple[int, dict[str, str], bytes]:
        url = f"{self.base_url}{path}" if path.startswith("/") else path
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:
                headers = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, headers, resp.read()
        except urllib.error.HTTPError as exc:
            headers = {k.lower(): v for k, v in exc.headers.items()}
            return exc.code, headers, exc.read()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self.proc is None:
            return
        if self.proc.poll() is None:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                self.proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.proc.wait(timeout=2.0)
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stderr:
            self.proc.stderr.close()
        self.proc = None


EXTERNAL_URL_RE = re.compile(r"^https?://(?!(?:127\.0\.0\.1|localhost)(?::\d+)?/)")


def attach_external_network_stub(context: BrowserContext) -> None:
    """Stub non-local requests so Google Fonts / external hosts never flake or hang tests."""

    def handle_external(route: Any) -> None:
        url = route.request.url
        if "fonts.googleapis.com" in url:
            route.fulfill(status=200, content_type="text/css; charset=utf-8", body="/* qa font stub */")
        else:
            route.fulfill(status=204, body="")

    context.route(EXTERNAL_URL_RE, handle_external)


def create_mobile_context(
    browser: Browser,
    vp: ViewportProfile,
    *,
    engine: str = "chromium",
    color_scheme: str = "dark",
    extra_init_script: str | None = None,
) -> BrowserContext:
    kwargs: dict[str, Any] = {
        "viewport": {"width": vp.width, "height": vp.height},
        "device_scale_factor": vp.dpr,
        "has_touch": vp.has_touch,
        "user_agent": vp.user_agent,
        "color_scheme": color_scheme,
    }
    if engine == "chromium":
        kwargs["is_mobile"] = vp.is_mobile
    else:
        # Playwright WebKit supports is_mobile on mobile profiles
        kwargs["is_mobile"] = vp.is_mobile
    context = browser.new_context(**kwargs)
    attach_external_network_stub(context)
    if extra_init_script:
        context.add_init_script(extra_init_script)
    return context


def wait_for_app_ready(page: Page, timeout_ms: int = 8000) -> None:
    """Wait for market data hydration and active-view DOM population."""
    page.wait_for_function(
        """() => {
            const ticker = document.querySelectorAll('#tickerStrip .ticker-item');
            if (ticker.length < 5) return false;
            const marketsActive = document.getElementById('view-markets')?.classList.contains('active');
            if (marketsActive) {
                const rows = document.querySelectorAll('#marketsTbody tr[data-sym]');
                return rows.length >= 10;
            }
            return true;
        }""",
        timeout=timeout_ms,
    )
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")


def open_portfolio_panels(page: Page) -> None:
    """Expand collapsed portfolio panels (add form, advanced tools, extra options)."""
    page.evaluate(
        """() => {
            for (const id of ['pfAddCard', 'pfAdvanced']) {
                const el = document.getElementById(id);
                if (el) el.open = true;
            }
            document.querySelectorAll('.pf-more-opts').forEach((d) => (d.open = true));
        }"""
    )
    page.wait_for_timeout(80)


def navigate_to_view(page: Page, view_name: str) -> None:
    """Switch to a view by clicking an actually visible navigation button."""
    clicked = page.evaluate(
        """(viewName) => {
            const candidates = Array.from(document.querySelectorAll(`[data-view="${viewName}"]`));
            for (const el of candidates) {
                const style = getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                if (style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0) {
                    el.click();
                    return true;
                }
            }
            return false;
        }""",
        view_name,
    )
    if not clicked:
        # Fallback to hash navigation if no nav button is visible for this view
        page.evaluate("(v) => { window.location.hash = '#' + v; }", view_name)
    page.wait_for_function(
        "(v) => document.getElementById('view-' + v)?.classList.contains('active') === true",
        arg=view_name,
        timeout=4000,
    )
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")


def audit_view_layout(page: Page, vp: ViewportProfile) -> dict[str, Any]:
    """Inspect overflow, zoom-out, bounding boxes, and mobile input font sizes on active view."""
    return page.evaluate(
        """(cfg) => {
            const docEl = document.documentElement;
            const vw = window.innerWidth;
            const cw = docEl.clientWidth;
            const sw = docEl.scrollWidth;

            const isVisible = (el) => {
                if (!el) return false;
                // Exclude elements inside inactive view sections
                const sec = el.closest('.view-section');
                if (sec && !sec.classList.contains('active')) return false;
                const style = getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
                    return false;
                }
                const rect = el.getBoundingClientRect();
                return rect.width > 0.5 && rect.height > 0.5;
            };

            const limitW = Math.min(vw, cfg.width);
            const overflowingEls = [];
            const selectors = '.card, .topbar, .bottom-nav, canvas, .tag';
            for (const el of document.querySelectorAll(selectors)) {
                if (!isVisible(el)) continue;
                const rect = el.getBoundingClientRect();
                if (rect.right > limitW + 1 || rect.left < -1) {
                    const idPart = el.id ? '#' + el.id : '';
                    const clsPart = typeof el.className === 'string' && el.className.trim()
                        ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
                        : '';
                    overflowingEls.push({
                        selector: el.tagName.toLowerCase() + idPart + clsPart,
                        left: Math.round(rect.left * 10) / 10,
                        right: Math.round(rect.right * 10) / 10,
                        width: Math.round(rect.width * 10) / 10,
                        text: (el.textContent || '').trim().slice(0, 40)
                    });
                }
            }

            const smallInputs = [];
            if (cfg.isMobile) {
                for (const el of document.querySelectorAll('input, select')) {
                    if (el.tagName === 'INPUT') {
                        const t = (el.type || 'text').toLowerCase();
                        if (['checkbox', 'radio', 'hidden', 'range', 'file', 'submit', 'button'].includes(t)) {
                            continue;
                        }
                    }
                    if (!isVisible(el)) continue;
                    const fs = parseFloat(getComputedStyle(el).fontSize);
                    if (fs < 15.9) {
                        smallInputs.push({
                            selector: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''),
                            fontSize: Math.round(fs * 100) / 100
                        });
                    }
                }
            }

            return {
                viewportWidth: cfg.width,
                innerWidth: vw,
                clientWidth: cw,
                scrollWidth: sw,
                overflowingEls,
                smallInputs
            };
        }""",
        {"width": vp.width, "isMobile": vp.is_mobile},
    )


def run_layout_suite(
    state: QARunnerState,
    browser: Browser,
    base_url: str,
    viewports: list[ViewportProfile],
    *,
    engine: str,
    suite_name: str,
) -> None:
    for vp in viewports:
        context = create_mobile_context(browser, vp, engine=engine)
        try:
            page = context.new_page()
            page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
            wait_for_app_ready(page)

            for view in ALL_VIEWS:
                navigate_to_view(page, view)
                metrics = audit_view_layout(page, vp)

                # 1. Document horizontal overflow & mobile zoom-out check
                no_overflow = (
                    metrics["scrollWidth"] <= metrics["clientWidth"]
                    and metrics["innerWidth"] == vp.width
                )
                state.record(
                    suite_name,
                    f"viewport_fit[{vp.name}:{view}]",
                    no_overflow,
                    viewport=f"{vp.width}x{vp.height}",
                    view=view,
                    selector="html / window",
                    actual=f"scrollWidth={metrics['scrollWidth']}, clientWidth={metrics['clientWidth']}, innerWidth={metrics['innerWidth']}",
                    expected=f"scrollWidth <= clientWidth and innerWidth == {vp.width}",
                )

                # 2. Visible key elements stay within viewport bounds
                ov = metrics["overflowingEls"]
                state.record(
                    suite_name,
                    f"elements_in_bounds[{vp.name}:{view}]",
                    len(ov) == 0,
                    viewport=f"{vp.width}x{vp.height}",
                    view=view,
                    selector=ov[0]["selector"] if ov else ".card,.topbar,.bottom-nav,canvas,.tag",
                    actual=(
                        f"{len(ov)} overflowing: "
                        + "; ".join(f"{e['selector']}(L={e['left']},R={e['right']})" for e in ov[:4])
                        if ov
                        else "0 overflowing"
                    ),
                    expected=f"0 elements with left < -1 or right > {vp.width + 1}",
                )

                # 3. iOS auto-zoom prevention (<16px inputs/selects on mobile)
                if vp.is_mobile:
                    small = metrics["smallInputs"]
                    state.record(
                        suite_name,
                        f"ios_input_fontsize[{vp.name}:{view}]",
                        len(small) == 0,
                        viewport=f"{vp.width}x{vp.height}",
                        view=view,
                        selector=small[0]["selector"] if small else "input,select",
                        actual=(
                            "; ".join(f"{i['selector']}={i['fontSize']}px" for i in small[:5])
                            if small
                            else "all >= 16px"
                        ),
                        expected="all visible mobile input/select fontSize >= 16px",
                    )

        finally:
            context.close()


def run_safe_area_suite(state: QARunnerState, browser: Browser, base_url: str) -> None:
    # Portrait Notch & Dynamic Island on 390x844
    vp_portrait = ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA)
    context = create_mobile_context(browser, vp_portrait, engine="chromium")
    try:
        page = context.new_page()
        cdp = context.new_cdp_session(page)
        page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)

        for label, insets in [
            ("portrait_notch", {"top": 47, "bottom": 34, "left": 0, "right": 0}),
            ("portrait_dynamic_island", {"top": 59, "bottom": 34, "left": 0, "right": 0}),
        ]:
            cdp.send("Emulation.setSafeAreaInsetsOverride", {"insets": insets})
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
            res = page.evaluate(
                """() => {
                    const topbar = document.querySelector('.topbar');
                    const nav = document.querySelector('.bottom-nav');
                    const ts = topbar ? getComputedStyle(topbar) : null;
                    const ns = nav ? getComputedStyle(nav) : null;
                    return {
                        topbarPadTop: ts ? parseFloat(ts.paddingTop) : 0,
                        navPadBottom: ns ? parseFloat(ns.paddingBottom) : 0,
                        navHeight: nav ? nav.getBoundingClientRect().height : 0,
                        scrollWidth: document.documentElement.scrollWidth,
                        clientWidth: document.documentElement.clientWidth
                    };
                }"""
            )
            top_ok = res["topbarPadTop"] >= insets["top"] - 0.5
            state.record(
                "safe_area",
                f"{label}_topbar_inset",
                top_ok,
                viewport="390x844",
                view="markets",
                selector=".topbar",
                actual=f"paddingTop={res['topbarPadTop']}px",
                expected=f"paddingTop >= {insets['top']}px",
            )
            bottom_ok = (res["navPadBottom"] >= insets["bottom"] - 0.5) or (
                res["navHeight"] >= 64 + insets["bottom"] - 1
            )
            state.record(
                "safe_area",
                f"{label}_bottom_nav_inset",
                bottom_ok,
                viewport="390x844",
                view="markets",
                selector=".bottom-nav",
                actual=f"paddingBottom={res['navPadBottom']}px, height={res['navHeight']:.1f}px",
                expected=f"paddingBottom >= {insets['bottom']}px or height >= {64 + insets['bottom']}px",
            )
            state.record(
                "safe_area",
                f"{label}_no_overflow",
                res["scrollWidth"] <= res["clientWidth"],
                viewport="390x844",
                view="markets",
                selector="html",
                actual=f"scrollWidth={res['scrollWidth']}, clientWidth={res['clientWidth']}",
                expected="scrollWidth <= clientWidth",
            )
    finally:
        context.close()

    # Landscape safe-area on 844x390
    vp_land = ViewportProfile("landscape_iphone14_844x390", 844, 390, 3.0, True, True, IOS_UA)
    context_land = create_mobile_context(browser, vp_land, engine="chromium")
    try:
        page = context_land.new_page()
        cdp = context_land.new_cdp_session(page)
        page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)

        insets = {"top": 0, "left": 47, "right": 47, "bottom": 21}
        cdp.send("Emulation.setSafeAreaInsetsOverride", {"insets": insets})
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        res = page.evaluate(
            """() => {
                const topbarInner = document.querySelector('.topbar-inner');
                const appMain = document.querySelector('.app-main');
                const tis = topbarInner ? getComputedStyle(topbarInner) : null;
                const ams = appMain ? getComputedStyle(appMain) : null;
                return {
                    topbarPadL: tis ? parseFloat(tis.paddingLeft) : 0,
                    topbarPadR: tis ? parseFloat(tis.paddingRight) : 0,
                    mainPadL: ams ? parseFloat(ams.paddingLeft) : 0,
                    mainPadR: ams ? parseFloat(ams.paddingRight) : 0,
                    scrollWidth: document.documentElement.scrollWidth,
                    clientWidth: document.documentElement.clientWidth,
                    innerWidth: window.innerWidth
                };
            }"""
        )
        horiz_ok = (
            res["topbarPadL"] >= 47 - 0.5
            and res["topbarPadR"] >= 47 - 0.5
            and res["mainPadL"] >= 47 - 0.5
            and res["mainPadR"] >= 47 - 0.5
        )
        state.record(
            "safe_area",
            "landscape_horizontal_insets",
            horiz_ok,
            viewport="844x390",
            view="markets",
            selector=".topbar-inner, .app-main",
            actual=(
                f"topbarInner=({res['topbarPadL']}px,{res['topbarPadR']}px), "
                f"appMain=({res['mainPadL']}px,{res['mainPadR']}px)"
            ),
            expected="paddingLeft >= 47px and paddingRight >= 47px on both .topbar-inner and .app-main",
        )
        state.record(
            "safe_area",
            "landscape_inset_no_overflow",
            res["scrollWidth"] <= res["clientWidth"] and res["innerWidth"] == 844,
            viewport="844x390",
            view="markets",
            selector="html",
            actual=f"scrollWidth={res['scrollWidth']}, clientWidth={res['clientWidth']}, innerWidth={res['innerWidth']}",
            expected="scrollWidth <= clientWidth and innerWidth == 844",
        )
    finally:
        context_land.close()


STANDALONE_SHIM_JS = """
(() => {
  const origMatchMedia = window.matchMedia.bind(window);
  window.matchMedia = (query) => {
    if (typeof query === 'string' && query.includes('display-mode') && query.includes('standalone')) {
      return {
        matches: true,
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return false; }
      };
    }
    return origMatchMedia(query);
  };
  try {
    Object.defineProperty(navigator, 'standalone', { get: () => true, configurable: true });
  } catch {}
})();
"""


def run_pwa_suite(state: QARunnerState, browser: Browser, server: EphemeralServer) -> None:
    base_url = server.base_url

    # 1. Manifest JSON validity & all icon URLs HTTP 200 image/png
    status, headers, body = server.http_get("/manifest.webmanifest")
    manifest_data: dict[str, Any] = {}
    manifest_ok = False
    try:
        manifest_data = json.loads(body.decode("utf-8"))
        manifest_ok = (
            status == 200
            and manifest_data.get("display") == "standalone"
            and bool(manifest_data.get("name"))
            and bool(manifest_data.get("start_url"))
            and isinstance(manifest_data.get("icons"), list)
            and len(manifest_data["icons"]) >= 4
        )
    except Exception as exc:
        state.record(
            "pwa",
            "manifest_valid_json",
            False,
            selector="/manifest.webmanifest",
            actual=f"status={status}, error={exc}",
            expected="HTTP 200 valid standalone manifest JSON with >= 4 icons",
        )
    else:
        state.record(
            "pwa",
            "manifest_valid_json",
            manifest_ok,
            selector="/manifest.webmanifest",
            actual=f"status={status}, display={manifest_data.get('display')}, icons={len(manifest_data.get('icons', []))}",
            expected="HTTP 200, display='standalone', icons >= 4",
        )

    icon_urls: set[str] = {
        "/icons/apple-touch-icon-180.png",
        "/icons/favicon-32.png",
        "/icons/favicon-16.png",
    }
    for icon in manifest_data.get("icons", []):
        if isinstance(icon, dict) and icon.get("src"):
            icon_urls.add(icon["src"])
    for sc in manifest_data.get("shortcuts", []):
        for icon in sc.get("icons", []):
            if isinstance(icon, dict) and icon.get("src"):
                icon_urls.add(icon["src"])

    bad_icons: list[str] = []
    for icon_path in sorted(icon_urls):
        istatus, iheaders, ibody = server.http_get(icon_path)
        ctype = iheaders.get("content-type", "")
        if istatus != 200 or "image/png" not in ctype or len(ibody) < 100:
            bad_icons.append(f"{icon_path}(status={istatus},ct={ctype},bytes={len(ibody)})")
    state.record(
        "pwa",
        "manifest_and_app_icons_200_png",
        len(bad_icons) == 0,
        selector="manifest icons",
        actual="all 200 image/png" if not bad_icons else "; ".join(bad_icons),
        expected=f"all {len(icon_urls)} icons return HTTP 200 image/png",
    )

    # 2. Standalone mode + deep-link shortcuts (/#converter, /#portfolio, /#banks)
    vp = ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA)
    context = create_mobile_context(
        browser, vp, engine="chromium", extra_init_script=STANDALONE_SHIM_JS
    )
    try:
        for view_name in ["converter", "portfolio", "banks"]:
            page = context.new_page()
            try:
                page.goto(f"{base_url}/#{view_name}", wait_until="domcontentloaded", timeout=15000)
                wait_for_app_ready(page)
                active_id = page.evaluate(
                    "() => document.querySelector('.view-section.active')?.id || ''"
                )
                standalone_check = page.evaluate(
                    "() => window.matchMedia('(display-mode: standalone)').matches && navigator.standalone === true"
                )
                state.record(
                    "pwa",
                    f"standalone_deeplink[#{view_name}]",
                    active_id == f"view-{view_name}" and standalone_check is True,
                    viewport="390x844",
                    view=view_name,
                    selector=f"#view-{view_name}.active",
                    actual=f"active={active_id}, standalone={standalone_check}",
                    expected=f"active=view-{view_name}, standalone=True",
                )
            finally:
                page.close()
    finally:
        context.close()

    # 3. Service Worker registration, activation & offline reload
    sw_context = create_mobile_context(browser, vp, engine="chromium")
    try:
        page = sw_context.new_page()
        page_errors: list[str] = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(base_url, wait_until="load", timeout=15000)
        wait_for_app_ready(page)

        sw_info = page.evaluate(
            """async () => {
                if (!('serviceWorker' in navigator)) return { supported: false };
                const reg = await Promise.race([
                    navigator.serviceWorker.ready,
                    new Promise((_, rej) => setTimeout(() => rej(new Error('SW ready timeout')), 8000))
                ]);
                if (reg.active && reg.active.state === 'activating') {
                    await new Promise((resolve) => {
                        const onChange = () => {
                            if (reg.active.state === 'activated' || reg.active.state === 'redundant') {
                                reg.active.removeEventListener('statechange', onChange);
                                resolve();
                            }
                        };
                        reg.active.addEventListener('statechange', onChange);
                        setTimeout(resolve, 4000);
                    });
                }
                return {
                    supported: true,
                    state: reg.active ? reg.active.state : 'none',
                    scope: reg.scope,
                    controlled: Boolean(navigator.serviceWorker.controller)
                };
            }"""
        )
        sw_activated = sw_info.get("state") == "activated"
        state.record(
            "pwa",
            "service_worker_activated",
            sw_activated,
            viewport="390x844",
            selector="navigator.serviceWorker.ready",
            actual=json.dumps(sw_info),
            expected="state == 'activated'",
        )

        # Ensure page is controlled before going offline (first install may need one reload if clients.claim hasn't fired yet)
        if sw_activated and not sw_info.get("controlled"):
            page.reload(wait_until="load", timeout=15000)
            wait_for_app_ready(page)

        # Go offline and reload
        page_errors.clear()
        sw_context.set_offline(True)
        offline_err = ""
        try:
            page.reload(wait_until="domcontentloaded", timeout=12000)
            page.wait_for_timeout(400)
        except Exception as exc:
            offline_err = str(exc)

        offline_ui = page.evaluate(
            """() => {
                const topbar = document.querySelector('.topbar');
                const nav = document.querySelector('.bottom-nav');
                const main = document.querySelector('.app-main');
                const textLen = (document.body?.innerText || '').trim().length;
                return {
                    hasTopbar: Boolean(topbar && topbar.getBoundingClientRect().height > 20),
                    hasBottomNav: Boolean(nav && nav.getBoundingClientRect().height > 20),
                    hasMain: Boolean(main),
                    textLen
                };
            }"""
        ) if not offline_err else {}

        offline_ok = (
            not offline_err
            and len(page_errors) == 0
            and offline_ui.get("hasTopbar") is True
            and offline_ui.get("hasBottomNav") is True
            and offline_ui.get("textLen", 0) > 50
        )
        state.record(
            "pwa",
            "service_worker_offline_reload",
            offline_ok,
            viewport="390x844",
            selector="/ (offline)",
            actual=f"err={offline_err or 'none'}, pageErrors={len(page_errors)}, ui={json.dumps(offline_ui)}",
            expected="clean offline reload with cached shell rendered and 0 pageerrors",
        )
        sw_context.set_offline(False)
    finally:
        sw_context.close()


def run_touch_targets_suite(state: QARunnerState, browser: Browser, base_url: str) -> None:
    vp = ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA)
    context = create_mobile_context(browser, vp, engine="chromium")
    try:
        page = context.new_page()
        page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)

        views_to_audit = ["markets", "converter", "portfolio", "banks", "bist", "alerts"]
        size_violations: list[str] = []
        overlap_violations: list[str] = []

        for view in views_to_audit:
            navigate_to_view(page, view)
            audit = page.evaluate(
                """(viewName) => {
                    const isVisible = (el) => {
                        const sec = el.closest('.view-section');
                        if (sec && !sec.classList.contains('active')) return false;
                        const s = getComputedStyle(el);
                        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
                        const r = el.getBoundingClientRect();
                        return r.width > 0.5 && r.height > 0.5;
                    };

                    const rules = [
                        { sel: '.bottom-nav-btn', minW: 44, minH: 44 },
                        { sel: '.icon-btn', minW: 40, minH: 40 },
                        { sel: '.swap-btn', minW: 44, minH: 44 },
                        { sel: '.input-control', minW: 44, minH: 44 },
                        { sel: '.select-control', minW: 44, minH: 44 },
                        { sel: '.btn', minW: 40, minH: 40 }
                    ];

                    const tooSmall = [];
                    for (const rule of rules) {
                        for (const el of document.querySelectorAll(rule.sel)) {
                            if (!isVisible(el)) continue;
                            const r = el.getBoundingClientRect();
                            if (r.width < rule.minW - 0.5 || r.height < rule.minH - 0.5) {
                                tooSmall.push({
                                    view: viewName,
                                    sel: rule.sel + (el.id ? '#' + el.id : ''),
                                    w: Math.round(r.width * 10) / 10,
                                    h: Math.round(r.height * 10) / 10,
                                    minW: rule.minW,
                                    minH: rule.minH
                                });
                            }
                        }
                    }

                    // Check pairwise overlap among visible buttons in topbar, bottom-nav, and active view
                    const btns = Array.from(document.querySelectorAll('button')).filter(isVisible);
                    const rects = btns.map((b) => ({
                        el: b,
                        id: b.id || (b.className || '').toString().trim().split(/\\s+/)[0] || 'button',
                        rect: b.getBoundingClientRect()
                    }));
                    const overlaps = [];
                    for (let i = 0; i < rects.length; i++) {
                        for (let j = i + 1; j < rects.length; j++) {
                            const a = rects[i];
                            const b = rects[j];
                            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
                            // Skip comparing fixed/sticky bars against scrolling main content behind them
                            const aFixed = Boolean(a.el.closest('.topbar, .bottom-nav'));
                            const bFixed = Boolean(b.el.closest('.topbar, .bottom-nav'));
                            if (aFixed !== bFixed) continue;
                            const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
                            const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
                            if (ox > 2 && oy > 2) {
                                overlaps.push({
                                    view: viewName,
                                    a: a.id,
                                    b: b.id,
                                    ox: Math.round(ox),
                                    oy: Math.round(oy)
                                });
                            }
                        }
                    }

                    return { tooSmall, overlaps };
                }""",
                view,
            )
            for item in audit["tooSmall"]:
                entry = f"{item['view']}:{item['sel']}({item['w']}x{item['h']}<{item['minW']}x{item['minH']})"
                if entry not in size_violations:
                    size_violations.append(entry)
            for item in audit["overlaps"]:
                overlap_violations.append(
                    f"{item['view']}:{item['a']}<->{item['b']}({item['ox']}x{item['oy']}px)"
                )

        state.record(
            "touch_targets",
            "primary_controls_min_size[390x844]",
            len(size_violations) == 0,
            viewport="390x844",
            view="all 7 views",
            selector=".bottom-nav-btn,.icon-btn,.swap-btn,.input-control,.select-control,.btn",
            actual="all meet min size" if not size_violations else "; ".join(size_violations[:8]),
            expected="nav/swap/input/select >= 44px; icon-btn/btn >= 40px",
        )
        state.record(
            "touch_targets",
            "zero_overlapping_buttons[390x844]",
            len(overlap_violations) == 0,
            viewport="390x844",
            view="all 7 views",
            selector="button",
            actual="0 overlaps" if not overlap_violations else "; ".join(overlap_violations[:6]),
            expected="0 overlapping visible buttons",
        )
    finally:
        context.close()


PERF_INIT_SCRIPT = """
(() => {
  window.__qaCls = 0;
  try {
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          window.__qaCls += entry.value;
        }
      }
    });
    po.observe({ type: 'layout-shift', buffered: true });
  } catch {}

  window.__qaCanvasSpyArmed = false;
  window.__qaCanvasWidthSets = 0;
  window.__qaCanvasHeightSets = 0;
  const wDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
  const hDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height');
  if (wDesc && wDesc.set) {
    Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
      get: wDesc.get,
      set(val) {
        if (window.__qaCanvasSpyArmed) window.__qaCanvasWidthSets += 1;
        return wDesc.set.call(this, val);
      },
      configurable: true
    });
  }
  if (hDesc && hDesc.set) {
    Object.defineProperty(HTMLCanvasElement.prototype, 'height', {
      get: hDesc.get,
      set(val) {
        if (window.__qaCanvasSpyArmed) window.__qaCanvasHeightSets += 1;
        return hDesc.set.call(this, val);
      },
      configurable: true
    });
  }
})();
"""


def run_perf_suite(state: QARunnerState, browser: Browser, server: EphemeralServer) -> None:
    base_url = server.base_url

    # 1. Static HTML check: non-blocking Google Fonts (ignoring <noscript> fallbacks & comments)
    html_status, _, html_bytes = server.http_get("/")
    html_text = html_bytes.decode("utf-8", errors="replace")
    html_active = re.sub(r"<!--.*?-->", "", html_text, flags=re.DOTALL)
    html_active = re.sub(r"<noscript\b[^>]*>.*?</noscript>", "", html_active, flags=re.IGNORECASE | re.DOTALL)
    font_links = re.findall(r"<link\b[^>]*fonts\.googleapis\.com[^>]*>", html_active, flags=re.IGNORECASE)
    blocking_fonts: list[str] = []
    for tag in font_links:
        is_stylesheet = bool(re.search(r'rel\s*=\s*["\']stylesheet["\']', tag, flags=re.IGNORECASE))
        is_print_async = bool(re.search(r'media\s*=\s*["\']print["\']', tag, flags=re.IGNORECASE))
        if is_stylesheet and not is_print_async:
            blocking_fonts.append(tag[:120])
    state.record(
        "perf",
        "non_blocking_google_fonts",
        html_status == 200 and len(blocking_fonts) == 0,
        selector="head > link[href*='fonts.googleapis.com']",
        actual="non-blocking" if not blocking_fonts else f"blocking stylesheet: {blocking_fonts[0]}",
        expected="zero render-blocking Google Fonts <link rel='stylesheet'>",
    )

    # 2. Lightweight SW precache (no icon-512.png, no __BUILD_ID__)
    sw_status, _, sw_bytes = server.http_get("/sw.js")
    sw_text = sw_bytes.decode("utf-8", errors="replace")
    has_512 = "icon-512.png" in sw_text
    has_placeholder = "__BUILD_ID__" in sw_text
    state.record(
        "perf",
        "lightweight_sw_precache",
        sw_status == 200 and not has_512 and not has_placeholder,
        selector="/sw.js",
        actual=f"status={sw_status}, contains_icon_512={has_512}, contains_BUILD_ID={has_placeholder}",
        expected="HTTP 200, no icon-512.png in sw.js, no __BUILD_ID__ placeholder",
    )

    # 3. Runtime checks on 390x844 mobile viewport
    vp = ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA)
    context = create_mobile_context(
        browser, vp, engine="chromium", extra_init_script=PERF_INIT_SCRIPT
    )
    try:
        page = context.new_page()
        console_errors: list[str] = []
        page_errors: list[str] = []
        failed_local_reqs: list[str] = []
        local_request_urls: list[str] = []

        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "request",
            lambda req: local_request_urls.append(req.url)
            if req.url.startswith(base_url)
            else None,
        )
        page.on(
            "response",
            lambda resp: failed_local_reqs.append(f"{resp.status} {resp.url}")
            if resp.url.startswith(base_url) and resp.status >= 400
            else None,
        )
        page.on(
            "requestfailed",
            lambda req: failed_local_reqs.append(f"FAILED {req.url} ({req.failure})")
            if req.url.startswith(base_url) and "/ws" not in req.url
            else None,
        )

        page.goto(base_url, wait_until="load", timeout=15000)
        wait_for_app_ready(page)
        page.wait_for_timeout(600)

        # 3a. Zero eager /api/history/XU100 before opening BIST
        eager_xu100 = [u for u in local_request_urls if "/api/history/XU100" in u]
        state.record(
            "perf",
            "no_eager_bist_xu100_fetch_on_boot",
            len(eager_xu100) == 0,
            viewport="390x844",
            view="markets",
            selector="network /api/history/XU100",
            actual=f"{len(eager_xu100)} eager requests" + (f" ({eager_xu100[0]})" if eager_xu100 else ""),
            expected="0 /api/history/XU100 requests before opening BIST tab",
        )

        # 3b. CLS < 0.05
        cls_val = float(page.evaluate("() => window.__qaCls || 0"))
        state.record(
            "perf",
            "cls_under_0_05",
            cls_val < 0.05,
            viewport="390x844",
            view="markets",
            selector="PerformanceObserver(layout-shift)",
            actual=f"CLS={cls_val:.4f}",
            expected="CLS < 0.05",
        )

        # 3c. Surgical DOM updates & 0 canvas width reallocations on live WS tick
        # Record current HAS sell price text, install MutationObservers & arm canvas spy
        before_price = page.evaluate(
            """() => {
                window.__qaTbodyChildList = 0;
                window.__qaTickerChildList = 0;
                const tbody = document.getElementById('marketsTbody');
                const ticker = document.getElementById('tickerStrip');
                window.__qaObs1 = new MutationObserver((list) => {
                    window.__qaTbodyChildList += list.length;
                });
                window.__qaObs2 = new MutationObserver((list) => {
                    window.__qaTickerChildList += list.length;
                });
                if (tbody) window.__qaObs1.observe(tbody, { childList: true });
                if (ticker) window.__qaObs2.observe(ticker, { childList: true });
                window.__qaCanvasWidthSets = 0;
                window.__qaCanvasHeightSets = 0;
                window.__qaCanvasSpyArmed = true;
                return document.getElementById('chartLivePrice')?.textContent?.trim() || '';
            }"""
        )

        # Trigger a real HaremFeed WS tick broadcast
        server.trigger_tick()

        # Wait for the live WS tick to actually arrive & update #chartLivePrice
        tick_applied = False
        try:
            page.wait_for_function(
                "(prev) => (document.getElementById('chartLivePrice')?.textContent?.trim() || '') !== prev",
                arg=before_price,
                timeout=3500,
            )
            tick_applied = True
        except Exception:
            tick_applied = False

        # Allow one extra rAF for all observers/renderers to flush
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")

        dom_stats = page.evaluate(
            """() => {
                window.__qaCanvasSpyArmed = false;
                if (window.__qaObs1) window.__qaObs1.disconnect();
                if (window.__qaObs2) window.__qaObs2.disconnect();
                return {
                    tbodyChildList: window.__qaTbodyChildList,
                    tickerChildList: window.__qaTickerChildList,
                    canvasWidthSets: window.__qaCanvasWidthSets,
                    afterPrice: document.getElementById('chartLivePrice')?.textContent?.trim() || ''
                };
            }"""
        )

        state.record(
            "perf",
            "live_ws_tick_delivered_to_ui",
            tick_applied,
            viewport="390x844",
            view="markets",
            selector="#chartLivePrice",
            actual=f"before='{before_price}' -> after='{dom_stats['afterPrice']}'",
            expected="live WS tick updates #chartLivePrice in DOM",
        )
        state.record(
            "perf",
            "surgical_dom_updates_on_ws_tick",
            tick_applied and dom_stats["tbodyChildList"] == 0 and dom_stats["tickerChildList"] == 0,
            viewport="390x844",
            view="markets",
            selector="#marketsTbody, #tickerStrip",
            actual=(
                f"tbodyChildList={dom_stats['tbodyChildList']}, "
                f"tickerChildList={dom_stats['tickerChildList']} (tick_applied={tick_applied})"
            ),
            expected="0 childList mutations on #marketsTbody and #tickerStrip during live WS tick",
        )
        state.record(
            "perf",
            "zero_canvas_width_realloc_on_ws_tick",
            tick_applied and dom_stats["canvasWidthSets"] == 0,
            viewport="390x844",
            view="markets",
            selector="#mainChartCanvas.width",
            actual=f"canvasWidthSets={dom_stats['canvasWidthSets']} (tick_applied={tick_applied})",
            expected="0 canvas width setter invocations during live WS tick",
        )

        # 3d. Zero console errors, page errors, and failed local HTTP requests
        state.record(
            "perf",
            "zero_console_and_page_errors",
            len(console_errors) == 0 and len(page_errors) == 0,
            viewport="390x844",
            selector="console / pageerror",
            actual=f"consoleErrors={len(console_errors)} ({console_errors[:2]}), pageErrors={len(page_errors)} ({page_errors[:2]})",
            expected="0 console.error and 0 pageerror",
        )
        state.record(
            "perf",
            "zero_failed_local_http_requests",
            len(failed_local_reqs) == 0,
            viewport="390x844",
            selector="local HTTP",
            actual="0 failed" if not failed_local_reqs else "; ".join(failed_local_reqs[:4]),
            expected="0 failed local HTTP requests",
        )
    finally:
        context.close()


def run_e2e_suite(state: QARunnerState, browser: Browser, server: EphemeralServer) -> None:
    base_url = server.base_url
    vp = ViewportProfile("iphone14_390x844", 390, 844, 3.0, True, True, IOS_UA)
    context = create_mobile_context(browser, vp, engine="chromium")
    try:
        page = context.new_page()
        page_errors: list[str] = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)

        # 1. Theme toggle (dark -> light) + reload persistence
        initial_theme = page.evaluate("() => document.documentElement.dataset.theme")
        page.locator("#themeToggleBtn").click()
        toggled_theme = page.evaluate("() => document.documentElement.dataset.theme")
        page.reload(wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)
        persisted_theme = page.evaluate("() => document.documentElement.dataset.theme")
        # Restore dark theme
        if persisted_theme != "dark":
            page.locator("#themeToggleBtn").click()
        state.record(
            "e2e",
            "theme_toggle_and_persistence",
            initial_theme == "dark" and toggled_theme == "light" and persisted_theme == "light",
            viewport="390x844",
            selector="#themeToggleBtn",
            actual=f"initial={initial_theme}, toggled={toggled_theme}, persisted={persisted_theme}",
            expected="dark -> light -> persisted light after reload",
        )

        # 2. Converter %0,2 BSMV forward calculation + swap
        navigate_to_view(page, "converter")
        page.select_option("#convFromAsset", "TRY")
        page.select_option("#convToAsset", "GRAM24")
        bsmv_loc = page.locator("#convBsmvToggle, #convBsmvCheck").first
        if not bsmv_loc.is_checked():
            bsmv_loc.check()
        page.fill("#convFromAmount", "10000")
        page.dispatch_event("#convFromAmount", "input")
        to_with_bsmv = float(page.input_value("#convToAmount") or 0)
        receipt_text = page.locator("#convReceipt").inner_text()

        bsmv_loc.uncheck()
        to_without_bsmv = float(page.input_value("#convToAmount") or 0)
        bsmv_loc.check()

        # Verify ~0.2% BSMV difference
        ratio_ok = (
            to_with_bsmv > 0
            and to_without_bsmv > to_with_bsmv
            and abs((to_without_bsmv - to_with_bsmv) / to_without_bsmv - 0.002) < 0.001
        )
        page.locator("#convSwapBtn").click()
        swapped_from = page.input_value("#convFromAsset")
        swapped_to = page.input_value("#convToAsset")
        swapped_tax_badge = page.locator("#convTaxBadge").inner_text()
        swapped_out = float(page.input_value("#convToAmount") or 0)
        conv_ok = (
            ratio_ok
            and "BSMV" in receipt_text
            and swapped_from == "GRAM24"
            and swapped_to == "TRY"
            and swapped_out > 0
            and ("Muaf" in swapped_tax_badge or "Kapalı" in swapped_tax_badge)
        )
        state.record(
            "e2e",
            "converter_bsmv_forward_and_swap",
            conv_ok,
            viewport="390x844",
            view="converter",
            selector="#convFromAmount, #convBsmvToggle, #convSwapBtn",
            actual=(
                f"withBsmv={to_with_bsmv}, noBsmv={to_without_bsmv}, "
                f"swapped={swapped_from}->{swapped_to}, out={swapped_out}, badge='{swapped_tax_badge}'"
            ),
            expected="BSMV ~0.2% lower output, swap flips GRAM24->TRY with BSMV exempt",
        )

        # 3. Bank Spreads %0,2 BSMV checkbox stays checked across live WS tick
        navigate_to_view(page, "banks")
        bank_bsmv = page.locator("#bankBsmvToggle, #bankBsmvCheck").first
        bank_bsmv.check()
        page.wait_for_timeout(100)
        before_best_sell = page.locator("#bankBestSellVal").inner_text()
        server.trigger_tick()
        page.wait_for_timeout(1200)
        still_checked = bank_bsmv.is_checked()
        after_best_sell = page.locator("#bankBestSellVal").inner_text()
        state.record(
            "e2e",
            "banks_bsmv_sticky_across_ws_tick",
            still_checked and "(+BSMV)" in before_best_sell and "(+BSMV)" in after_best_sell,
            viewport="390x844",
            view="banks",
            selector="#bankBsmvToggle, #bankBestSellVal",
            actual=f"checked={still_checked}, before='{before_best_sell}', after='{after_best_sell}'",
            expected="checkbox remains checked and '(+BSMV)' persists after live WS tick",
        )

        # 4. Portfolio add transaction + reload localStorage persistence
        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        page.fill("#pfQty", "2.5")
        page.fill("#pfUnitPrice", "6100")
        page.locator("#portfolioTxForm button[type='submit']").click()
        page.wait_for_timeout(150)
        tx_rows_before = page.locator("#pfTxTbody tr").count()
        total_val_before = page.locator("#pfTotalValue").inner_text()

        page.reload(wait_until="domcontentloaded", timeout=15000)
        wait_for_app_ready(page)
        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        tx_rows_after = page.locator("#pfTxTbody tr").count()
        has_del_btn = page.locator("#pfTxTbody [data-del-tx]").count() >= 1
        total_val_after = page.locator("#pfTotalValue").inner_text()
        state.record(
            "e2e",
            "portfolio_add_and_reload_persistence",
            tx_rows_before >= 1
            and tx_rows_after >= 1
            and has_del_btn
            and total_val_after != "0,00 ₺",
            viewport="390x844",
            view="portfolio",
            selector="#portfolioTxForm, #pfTxTbody",
            actual=f"rowsBefore={tx_rows_before}, rowsAfter={tx_rows_after}, hasDel={has_del_btn}, totalAfter='{total_val_after}'",
            expected="transaction persists across reload with non-zero portfolio value",
        )

        # 5. BIST view loads, search filters, index chart tooltip has NO '₺'
        navigate_to_view(page, "bist")
        page.wait_for_function(
            "() => document.querySelectorAll('#bistStocksTbody tr[data-bist-sym]').length >= 10",
            timeout=5000,
        )
        index_count = page.locator("#bistIndexGrid .index-card").count()
        page.fill("#bistSearchInput", "THYAO")
        page.dispatch_event("#bistSearchInput", "input")
        filtered_rows = page.locator("#bistStocksTbody tr[data-bist-sym]").count()
        filtered_text = page.locator("#bistStocksTbody").inner_text()
        page.fill("#bistSearchInput", "")
        page.dispatch_event("#bistSearchInput", "input")

        # Select XU100 index card & wait for chart data
        xu100_card = page.locator("#bistIndexGrid .index-card[data-bist-sym='XU100']")
        if xu100_card.count() > 0:
            xu100_card.click()
        page.wait_for_timeout(400)

        # Trigger hover/touch on #bistChartCanvas to inspect tooltip
        bist_canvas = page.locator("#bistChartCanvas")
        bist_canvas.scroll_into_view_if_needed()
        box = bist_canvas.bounding_box()
        bist_tooltip_text = ""
        bist_tooltip_visible = False
        if box and box["width"] > 20 and box["height"] > 20:
            cx = box["x"] + box["width"] * 0.45
            cy = box["y"] + box["height"] * 0.5
            page.mouse.move(cx, cy)
            page.wait_for_timeout(150)
            bist_tooltip_visible = page.evaluate(
                "() => document.getElementById('bistChartTooltip')?.classList.contains('visible') === true"
            )
            bist_tooltip_text = page.locator("#bistChartTooltip").inner_text().strip()

        bist_ok = (
            index_count >= 2
            and filtered_rows == 1
            and "THYAO" in filtered_text
            and bist_tooltip_visible
            and len(bist_tooltip_text) > 0
            and "₺" not in bist_tooltip_text
        )
        state.record(
            "e2e",
            "bist_search_and_index_chart_no_tl_symbol",
            bist_ok,
            viewport="390x844",
            view="bist",
            selector="#bistSearchInput, #bistChartTooltip",
            actual=(
                f"indices={index_count}, filteredRows={filtered_rows}, "
                f"tooltipVisible={bist_tooltip_visible}, tooltip='{bist_tooltip_text}'"
            ),
            expected="indices >= 2, search THYAO -> 1 row, XU100 tooltip visible without '₺'",
        )

        # 6. Alerts create alert with HTML chars in note (XSS escape check)
        navigate_to_view(page, "alerts")
        xss_note = "<img src=x onerror=window.__xss=1><b>XSS</b>"
        page.fill("#alertPrice", "999999")
        page.fill("#alertNote", xss_note)
        page.locator("#alertForm button[type='submit']").click()
        page.wait_for_timeout(150)

        xss_check = page.evaluate(
            """(expectedText) => {
                const tbody = document.getElementById('alertsTbody');
                if (!tbody) return { foundText: false, injectedCount: -1, xssFlag: false };
                const injected = tbody.querySelectorAll('img, b, script');
                return {
                    foundText: tbody.innerText.includes(expectedText),
                    injectedCount: injected.length,
                    xssFlag: Boolean(window.__xss)
                };
            }""",
            xss_note,
        )
        state.record(
            "e2e",
            "alerts_note_html_escaped_no_xss",
            xss_check["foundText"] and xss_check["injectedCount"] == 0 and not xss_check["xssFlag"],
            viewport="390x844",
            view="alerts",
            selector="#alertsTbody",
            actual=json.dumps(xss_check),
            expected="literal note text rendered, 0 injected HTML tags, window.__xss falsy",
        )

        # 6b. Ali Cahit Asistan: wedding gold question shows immediate plain-Turkish answer right below input + 100000 TL form works
        navigate_to_view(page, "advisor")
        page.fill("#advisorQuestion", "Düğün için gram altın alacağım bu hafta düşer mi yükselir mi şimdi mi alayım bekleyeyim mi")
        page.locator("#advisorSubmitBtn").click()
        page.wait_for_selector("#advisorQuickAnswer .adv-verdict-pill", timeout=5000)
        quick_pos = page.evaluate(
            """() => {
                const qRect = document.getElementById('advisorQuestion')?.getBoundingClientRect();
                const aRect = document.getElementById('advisorQuickAnswer')?.getBoundingClientRect();
                const tRect = document.getElementById('advisorExecTabs')?.getBoundingClientRect();
                const badge = document.querySelector('#advisorQuickAnswer .adv-verdict-pill')?.innerText || '';
                const shortTxt = document.querySelector('#advisorQuickAnswer .adv-short-text')?.innerText || '';
                return {
                    belowInput: Boolean(qRect && aRect && aRect.top >= qRect.bottom - 2),
                    aboveTabs: Boolean(aRect && tRect && aRect.bottom <= tRect.top + 40),
                    hasBadge: badge.length >= 4,
                    hasShort: shortTxt.length >= 20
                };
            }"""
        )
        page.evaluate("() => { const d = document.getElementById('advisorSettingsDetails'); if (d) d.open = true; }")
        page.fill("#advisorAmount", "100000")
        page.fill("#advisorWelcomeRate", "43.25")
        page.fill("#advisorFollowUpRate", "37.75")
        page.fill("#advisorQuestion", "100000 binliram var faiz hesapla")
        form_valid = page.evaluate("() => document.getElementById('advisorForm')?.checkValidity() === true")
        page.locator("#advisorSubmitBtn").click()
        page.wait_for_function(
            "() => (document.getElementById('advisorResult')?.innerText || '').includes('100.000')",
            timeout=5000,
        )
        adv_text = page.locator("#advisorResult").inner_text()
        state.record(
            "e2e",
            "advisor_form_100000_no_step_validation_error",
            form_valid
            and quick_pos["belowInput"]
            and quick_pos["aboveTabs"]
            and quick_pos["hasBadge"]
            and quick_pos["hasShort"]
            and "100.000" in adv_text
            and "Net Faiz" in adv_text,
            viewport="390x844",
            view="advisor",
            selector="#advisorForm, #advisorQuickAnswer, #advisorResult",
            actual=f"quick={json.dumps(quick_pos)}, formValid={form_valid}, has100k={'100.000' in adv_text}, hasNetFaiz={'Net Faiz' in adv_text}",
            expected="immediate plain-Turkish answer below #advisorQuestion above tabs, formValid=True, and #advisorResult shows 100.000 ₺",
        )

        # 6c. Best Execution TL Budget Mode (5000 TL -> exact grams) inside Banka vs Dövizci Executive Tab
        page.click('#advisorExecTabs [data-adv-tab="exec"]')
        page.wait_for_selector('#advisorExecPane.active', timeout=5000)
        page.select_option("#execAsset", "GRAM24")
        page.fill("#execAmount", "5000")
        page.dispatch_event("#execAmount", "input")
        page.wait_for_function(
            "() => (document.getElementById('bestExecResult')?.innerText || '').includes('gr Altın')",
            timeout=5000,
        )
        exec_check = page.evaluate(
            """() => {
                const card = document.getElementById('bestExecCard');
                const sub = card?.querySelector('.card-header .inst-code');
                const cardRect = card?.getBoundingClientRect();
                const subRect = sub?.getBoundingClientRect();
                const resText = document.getElementById('bestExecResult')?.innerText || '';
                return {
                    hasGrams: resText.includes('gr Altın'),
                    has5k: resText.includes('5.000'),
                    noBadSuffix: !resText.includes("'nden"),
                    subFitsCard: Boolean(cardRect && subRect && subRect.right <= cardRect.right + 1)
                };
            }"""
        )
        state.record(
            "e2e",
            "best_exec_5000tl_grams_and_no_subtitle_clip",
            exec_check["hasGrams"]
            and exec_check["has5k"]
            and exec_check["noBadSuffix"]
            and exec_check["subFitsCard"],
            viewport="390x844",
            view="advisor",
            selector="#bestExecCard, #bestExecResult",
            actual=json.dumps(exec_check),
            expected="shows exact gr Altın for 5.000 ₺, proper Turkish suffix, and subtitle fits inside card",
        )

        # 6c. TEFAS Fonlar calculator (40.000 TL / 11 gün) + 3D expandable cards + Ali Cahit fund advice
        navigate_to_view(page, "funds")
        page.wait_for_selector("#fundCalcResult .fund-calc-summary", timeout=10000)
        page.wait_for_selector("#fundsAccordionList .fund-3d-card", timeout=10000)
        fund_check = page.evaluate(
            """() => {
                const resText = document.querySelector('#fundCalcResult')?.innerText || '';
                const cardCount = document.querySelectorAll('#fundsAccordionList .fund-3d-card').length;
                const expandedCount = document.querySelectorAll('#fundsAccordionList .fund-3d-card.expanded').length;
                return {
                    has40k: resText.includes('40.000'),
                    has11g: resText.includes('11 gün'),
                    hasNet: resText.includes('Net Kazanç'),
                    hasT0: resText.includes('T+0'),
                    cardCount,
                    expandedCount
                };
            }"""
        )
        page.click("#fundAskAliCahitBtn")
        page.wait_for_selector("#advisorFundCard", timeout=10000)
        adv_fund_text = page.locator("#advisorFundCard").inner_text()
        tefas_e2e_ok = (
            fund_check["has40k"]
            and fund_check["has11g"]
            and fund_check["hasNet"]
            and fund_check["hasT0"]
            and fund_check["cardCount"] >= 10
            and fund_check["expandedCount"] >= 1
            and ("40.000" in adv_fund_text)
            and ("11 Gün" in adv_fund_text)
        )
        state.record(
            "e2e",
            "tefas_40000tl_11days_calculator_and_ali_cahit_fund_advice",
            tefas_e2e_ok,
            viewport="390x844",
            view="funds",
            selector="#fundCalcResult, #fundsAccordionList, #advisorFundCard",
            actual=f"fund={json.dumps(fund_check)}, advCardLen={len(adv_fund_text)}",
            expected="40.000 TL / 11 gün TEFAS T+0 net gain, 3D expandable fund cards, and Ali Cahit fund card rendered",
        )

        # 6d. Home Gauge explicit asset label + BIST 3D Detail Drawer (F/K, depth, weekly range) + Portfolio date price & AI X-Ray
        navigate_to_view(page, "markets")
        kicker_gold = page.locator("#karmaGaugeKicker").inner_text()
        page.click('#radarAssetGroup [data-radar-asset="USDTRY"]')
        page.wait_for_timeout(150)
        kicker_usd = page.locator("#karmaGaugeKicker").inner_text()
        radar_layout = page.evaluate("""() => {
            const disc = document.getElementById('radarDisc');
            const side = document.getElementById('radarSideReadout');
            const price = document.getElementById('radarBestPrice');
            const ticker = document.getElementById('radarScanTicker');
            if (!disc || !side || !price || !ticker) return { ok: false, reason: 'missing_el' };
            const insideDisc = disc.contains(price);
            const dr = disc.getBoundingClientRect();
            const sr = side.getBoundingClientRect();
            const sideBySide = sr.left >= dr.right - 2;
            const noOverlap = !(dr.right > sr.left + 1 && dr.left < sr.right - 1 && dr.bottom > sr.top + 1 && dr.top < sr.bottom - 1);
            return {
                ok: !insideDisc && sideBySide && noOverlap && price.textContent.includes('₺') && ticker.textContent.length > 8,
                insideDisc,
                sideBySide,
                noOverlap,
                price: price.textContent,
                ticker: ticker.textContent
            };
        }""")
        state.record(
            "e2e",
            "radar_unobstructed_side_readout",
            bool(radar_layout.get("ok")),
            viewport="390x844",
            view="markets",
            selector="#radarDisc, #radarSideReadout, #radarBestPrice, #radarScanTicker",
            actual=json.dumps(radar_layout, ensure_ascii=False),
            expected="radar disc unobstructed, best price readout beside radar with live scan ticker",
        )

        navigate_to_view(page, "bist")
        page.wait_for_selector('#bistStocksTbody tr[data-bist-sym="THYAO"]', timeout=10000)
        bist_count = page.locator('#bistStocksTbody tr[data-bist-sym]').count()
        page.click('#bistStocksTbody tr[data-bist-sym="THYAO"]')
        page.wait_for_selector("#bistDetailBackdrop.open .exec-ranges-card", timeout=10000)
        overview_text = page.locator("#bistDetailDrawer").inner_text()
        page.click('#bistExecTabs [data-exec-tab="fundamentals"]')
        page.wait_for_timeout(120)
        fund_tab_text = page.locator("#bistDetailDrawer").inner_text()
        page.click('#bistExecTabs [data-exec-tab="depth"]')
        page.wait_for_timeout(120)
        depth_tab_text = page.locator("#bistDetailDrawer").inner_text()
        page.click("#bistDrawerCloseBtn")
        page.wait_for_timeout(200)

        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        page.fill("#pfDate", "2026-06-15")
        page.click("#pfFetchDatePriceBtn")
        page.wait_for_timeout(350)
        date_hint = page.locator("#pfDatePriceHint").inner_text()
        page.click("#loadSamplePortfolioBtn")
        page.wait_for_timeout(200)
        page.click("#pfRunAiXrayBtn")
        page.wait_for_selector("#pfAiXrayCard", timeout=8000)
        xray_text = page.locator("#pfAiXrayCard").inner_text()

        ux_pro_ok = (
            ("GRAM ALTIN" in kicker_gold)
            and ("USD/TL" in kicker_usd)
            and bist_count >= 50
            and ("Haftalık Aralık" in overview_text and "YATIRIM ÖZETİ" in overview_text)
            and ("F/K" in fund_tab_text and "ÖZSERMAYE" in fund_tab_text)
            and ("ALIŞ KADEMESİ" in depth_tab_text)
            and ("fiyatı getirildi" in date_hint)
            and ("Skoru:" in xray_text)
        )
        state.record(
            "e2e",
            "gauge_bist_scorecard_and_portfolio_xray",
            ux_pro_ok,
            viewport="390x844",
            view="bist",
            selector="#karmaGaugeKicker, #bistDetailDrawer, #pfAiXrayCard",
            actual=f"bistCount={bist_count}, hasOverview={'YATIRIM ÖZETİ' in overview_text}, hasFund={'F/K' in fund_tab_text}, hasDepth={'ALIŞ KADEMESİ' in depth_tab_text}",
            expected="50+ BIST stocks, 3-tab Executive Investment Brief drawer, date price fetch & AI X-Ray",
        )

        # 6e. BIST Turkish diacritic-insensitive instant autocomplete dropdown right under input
        navigate_to_view(page, "bist")
        page.fill("#bistSearchInput", "turk hava")
        page.wait_for_selector('#bistSearchDropdown [data-dd-bist="THYAO"]', timeout=5000)
        dd_geom = page.evaluate(
            """() => {
                const inp = document.querySelector('#bistSearchInput')?.getBoundingClientRect();
                const dd = document.querySelector('#bistSearchDropdown')?.getBoundingClientRect();
                const firstCode = document.querySelector('#bistSearchDropdown [data-dd-bist]')?.dataset?.ddBist || '';
                return {
                    attachedRightUnder: Boolean(inp && dd && dd.top >= inp.bottom - 2 && dd.top <= inp.bottom + 14),
                    fitsViewport: Boolean(dd && dd.left >= -1 && dd.right <= window.innerWidth + 1),
                    firstCode
                };
            }"""
        )
        page.fill("#bistSearchInput", "tupras")
        page.wait_for_selector('#bistSearchDropdown [data-dd-bist="TUPRS"]', timeout=5000)
        page.click('#bistSearchDropdown [data-dd-bist="TUPRS"]')
        page.wait_for_selector("#bistDetailBackdrop.open", timeout=8000)
        tuprs_title = page.locator("#bistDrawerTitle").inner_text()
        page.click("#bistDrawerCloseBtn")
        page.click("#bistSearchClearBtn")
        page.wait_for_timeout(150)

        bist_search_ok = (
            dd_geom["attachedRightUnder"]
            and dd_geom["fitsViewport"]
            and dd_geom["firstCode"] == "THYAO"
            and tuprs_title == "TUPRS"
        )
        state.record(
            "e2e",
            "bist_instant_fuzzy_search_dropdown_ux",
            bist_search_ok,
            viewport="390x844",
            view="bist",
            selector="#bistSearchInput, #bistSearchDropdown",
            actual=f"geom={json.dumps(dd_geom)}, tuprsTitle={tuprs_title}",
            expected="Turkish-fuzzy search ('turk hava'->THYAO, 'tupras'->TUPRS) pops directly under input and opens 3D drawer",
        )

        # 6f. Global Search Modal + Daily Digest Calendar + Portfolio USD/Gold Real Return Switcher
        navigate_to_view(page, "markets")
        page.click("#dailyDigestToggle")
        page.wait_for_selector("#dailyDigestBody:not(.hidden) .cal-item", timeout=6000)
        cal_count = page.locator("#dailyDigestBody .cal-item").count()

        page.click("#globalSearchBtn")
        page.wait_for_selector("#globalSearchBackdrop.open", timeout=5000)
        page.fill("#globalSearchInput", "tupras")
        page.wait_for_selector('#globalSearchResults [data-gs-code="TUPRS"]', timeout=5000)
        page.click("#globalSearchCloseBtn")

        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        page.click("#loadSamplePortfolioBtn")
        page.wait_for_timeout(150)
        page.click('#pfCurrencyGroup [data-pf-cur="USD"]')
        page.wait_for_timeout(100)
        usd_val = page.locator("#pfTotalValue").inner_text()
        page.click('#pfCurrencyGroup [data-pf-cur="GOLD"]')
        page.wait_for_timeout(100)
        gold_val = page.locator("#pfTotalValue").inner_text()
        goal_txt = page.locator("#pfGoalLabel").inner_text()

        sprint5_ok = (
            cal_count >= 4
            and ("$" in usd_val)
            and ("gr" in gold_val)
            and ("Hedef:" in goal_txt)
        )
        state.record(
            "e2e",
            "global_search_calendar_and_portfolio_usd_gold",
            sprint5_ok,
            viewport="390x844",
            view="portfolio",
            selector="#globalSearchModal, #dailyDigestCard, #pfCurrencyGroup, #pfGoalCard",
            actual=f"calCount={cal_count}, usdVal={usd_val}, goldVal={gold_val}, goal={goal_txt}",
            expected="Calendar >=4 events, Global Search finds TUPRS, Portfolio switches to $ and gr Altın with Goal bar",
        )

        # 7. Chart touch interaction (touchstart on #mainChartCanvas) shows tooltip
        navigate_to_view(page, "markets")
        page.wait_for_timeout(300)
        main_canvas = page.locator("#mainChartCanvas")
        main_canvas.scroll_into_view_if_needed()
        mbox = main_canvas.bounding_box()
        touch_tooltip_visible = False
        touch_tooltip_text = ""
        if mbox and mbox["width"] > 20 and mbox["height"] > 20:
            cdp = context.new_cdp_session(page)
            tx = mbox["x"] + mbox["width"] * 0.45
            ty = mbox["y"] + mbox["height"] * 0.5
            cdp.send(
                "Input.dispatchTouchEvent",
                {
                    "type": "touchStart",
                    "touchPoints": [{"x": tx, "y": ty, "radiusX": 2, "radiusY": 2, "id": 1}],
                },
            )
            page.wait_for_timeout(150)
            touch_tooltip_visible = page.evaluate(
                "() => document.getElementById('mainChartTooltip')?.classList.contains('visible') === true"
            )
            touch_tooltip_text = page.locator("#mainChartTooltip").inner_text().strip()
            cdp.send(
                "Input.dispatchTouchEvent",
                {"type": "touchEnd", "touchPoints": []},
            )

        state.record(
            "e2e",
            "chart_touchstart_shows_tooltip",
            touch_tooltip_visible and len(touch_tooltip_text) > 0,
            viewport="390x844",
            view="markets",
            selector="#mainChartCanvas -> #mainChartTooltip",
            actual=f"visible={touch_tooltip_visible}, text='{touch_tooltip_text}'",
            expected="touchstart on #mainChartCanvas shows #mainChartTooltip.visible with price/date",
        )

        # 8. Streamlined Home Screen (No Redundant Amount Panels), Portfolio Privacy Mask, Bank TL Impact & Jargon Modal
        navigate_to_view(page, "markets")
        page.wait_for_timeout(200)
        home_clean = page.evaluate("""() => {
            const noPulse = !document.getElementById('pulseCommandCard');
            const noPlanner = !document.getElementById('capitalPlannerCard');
            const radarEl = document.getElementById('radarHeroCockpit');
            const alertTxt = document.getElementById('karmaAliCahitAlert')?.textContent || '';
            return Boolean(noPulse && noPlanner && radarEl && alertTxt.includes('₺'));
        }""")

        # Privacy Mask on Portfolio (#pfPrivacyMaskBtn) + Searchable YFBL1 & Custom Unlisted Fund Add
        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        page.wait_for_timeout(200)

        # 8-real. REAL USER FLOW with .pf-more-opts CLOSED: click 3D Fon button -> YFBL1 -> 112.934 -> 2026-12-01 -> Portföye Ekle
        page.evaluate("() => { document.querySelectorAll('.pf-more-opts').forEach(d => d.open = false); }")
        page.locator("#pfQuickTypes [data-pf-quick-search='fund']").click()
        page.wait_for_timeout(150)
        page.locator("#pfPopularChips [data-pf-pop='YFBL1']").click()
        page.wait_for_timeout(150)
        page.fill("#pfQty", "112.934")
        page.fill("#pfDate", "2026-12-01")
        page.dispatch_event("#pfDate", "change")
        page.wait_for_timeout(250)
        page.locator("#pfSubmitBtn").click()
        page.wait_for_timeout(250)
        yfbl1_added_closed_opts = "YFBL1" in page.locator("#pfHoldingsTbody").inner_text()
        state.record(
            "e2e",
            "portfolio_real_user_yfbl1_submit_with_more_opts_closed",
            yfbl1_added_closed_opts,
            viewport="390x844",
            view="portfolio",
            selector="#pfQuickTypes, #pfPopularChips, #pfSubmitBtn, #pfHoldingsTbody",
            actual=f"yfbl1Added={yfbl1_added_closed_opts}",
            expected="YFBL1 submits cleanly with .pf-more-opts CLOSED (no silent HTML5 validation block)",
        )

        # 8a. Search YFBL1 in #pfAssetSearch, pick it, test Turkish thousands (112.934) + live preview + in-place edit
        page.fill("#pfAssetSearch", "YFBL1")
        page.wait_for_timeout(150)
        yfbl1_match = page.locator("#pfAssetSuggest [data-pf-pick='YFBL1']").count()
        if yfbl1_match > 0:
            page.locator("#pfAssetSuggest [data-pf-pick='YFBL1']").click()
            page.wait_for_timeout(120)
        yfbl1_selected = page.locator("#pfAsset").input_value()
        page.fill("#pfQty", "112.934")
        page.wait_for_timeout(100)
        preview_txt = page.locator("#pfTxPreview").inner_text()
        preview_ok = ("112.934" in preview_txt) and bool(re.search(r"\d{3}\.\d{3}", preview_txt)) and ("₺" in preview_txt)

        # 8b. Type an unlisted custom fund code (OZELPPF9), add it, submit tx, then edit it in place via Düzenle
        page.fill("#pfAssetSearch", "OZELPPF9")
        page.wait_for_timeout(150)
        page.locator("#pfAssetSuggest [data-pf-custom-code='OZELPPF9'][data-pf-custom-cat='fund']").click()
        page.wait_for_timeout(200)
        page.fill("#pfQty", "1000")
        page.fill("#pfUnitPrice", "2,5")
        page.locator("#portfolioTxForm button[type='submit']").click()
        page.wait_for_timeout(200)
        holdings_txt = page.locator("#pfHoldingsTbody").inner_text()
        custom_edit_count = page.locator("#pfHoldingsTbody [data-edit-custom-price='OZELPPF9']").count()
        add_more_count = page.locator("#pfHoldingsTbody [data-pf-add-more='OZELPPF9']").count()

        # Click Düzenle on the OZELPPF9 holding, change qty to 2000, click İşlemi Güncelle (no delete needed!)
        page.locator("#pfHoldingsTbody [data-pf-edit-asset='OZELPPF9']").click()
        page.wait_for_timeout(150)
        edit_banner_vis = page.evaluate("() => !document.getElementById('pfEditBanner')?.classList.contains('hidden')")
        page.fill("#pfQty", "2000")
        page.locator("#pfSubmitBtn").click()
        page.wait_for_timeout(200)
        holdings_after_edit = page.locator("#pfHoldingsTbody").inner_text()

        custom_pf_ok = (
            yfbl1_match >= 1
            and yfbl1_selected == "YFBL1"
            and preview_ok
            and ("OZELPPF9" in holdings_txt)
            and ("2.500" in holdings_txt)
            and custom_edit_count >= 1
            and add_more_count >= 1
            and bool(edit_banner_vis)
            and ("5.000" in holdings_after_edit)
        )
        state.record(
            "e2e",
            "portfolio_yfbl1_search_and_custom_unlisted_fund_add",
            custom_pf_ok,
            viewport="390x844",
            view="portfolio",
            selector="#pfAssetSearch, #pfAssetSuggest, #pfTxPreview, #pfHoldingsTbody, #pfEditBanner",
            actual=f"yfbl1={yfbl1_selected}, previewOk={preview_ok}, editBanner={edit_banner_vis}, afterEdit5k={'5.000' in holdings_after_edit}",
            expected="YFBL1 found with live Turkish thousands preview, unlisted OZELPPF9 added, and in-place Düzenle updates 2.500 -> 5.000 TL without deleting",
        )

        # 8c. Second lot for same asset -> "Lotlar (2)" expands per-lot Düzenle/Sil list
        page.locator("#pfHoldingsTbody [data-pf-add-more='OZELPPF9']").click()
        page.wait_for_timeout(150)
        page.fill("#pfQty", "500")
        page.fill("#pfUnitPrice", "2,4")
        page.locator("#portfolioTxForm button[type='submit']").click()
        page.wait_for_timeout(250)
        lots_btn_txt = page.locator("#pfHoldingsTbody [data-pf-edit-asset='OZELPPF9']").inner_text()
        page.locator("#pfHoldingsTbody [data-pf-edit-asset='OZELPPF9']").click()
        page.wait_for_timeout(200)
        lot_items = page.locator("#pfHoldingsTbody .pf-lot-item").count()
        page.locator("#pfHoldingsTbody .pf-lot-item [data-del-tx]").first.click()
        page.wait_for_timeout(200)
        lots_after_del = page.locator("#pfHoldingsTbody [data-pf-edit-asset='OZELPPF9']").inner_text()
        state.record(
            "e2e",
            "portfolio_multi_lot_expand_edit_delete",
            ("Lotlar (2)" in lots_btn_txt) and lot_items == 2 and ("Lotlar" not in lots_after_del),
            viewport="390x844",
            view="portfolio",
            selector="#pfHoldingsTbody .pf-lot-item",
            actual=f"btn='{lots_btn_txt}', lots={lot_items}, afterDel='{lots_after_del}'",
            expected="two lots show Lotlar (2), expand lists 2 lots with Düzenle/Sil, delete leaves single-lot Düzenle",
        )

        # 8d. Quick "Euro" add: 2630 EUR gets a live TRY value (not cost fallback) + donut/P&L bars render
        page.locator("#pfQuickTypes [data-pf-quick='EURTRY']").click()
        page.wait_for_timeout(150)
        page.fill("#pfQty", "2630")
        eur_price_txt = page.locator("#pfUnitPrice").input_value()
        page.locator("#portfolioTxForm button[type='submit']").click()
        page.wait_for_timeout(250)
        eur_row = page.locator("#pfHoldingsTbody tr", has_text="EUR").first.inner_text()
        donut_slices = page.locator("#pfDonutSvg .pf-slice-arc").count()
        pnl_rows = page.locator("#pfPnlBars .pf-pnl-row").count()
        # Click EURTRY in the 3D glass chart legend/slice -> spotlight opens & growth title focuses on Euro
        page.locator("#pfDonutLegend [data-pf-focus='EURTRY']").click()
        page.wait_for_timeout(150)
        spot_visible = page.evaluate("() => !document.getElementById('pfChartSpotlight')?.classList.contains('hidden')")
        spot_txt = page.locator("#pfChartSpotlight").inner_text() if spot_visible else ""
        growth_title = page.locator("#pfGrowthTitle").inner_text()
        page.locator("#pfChartSpotlight [data-pf-spot-clear]").click()
        page.wait_for_timeout(120)
        spot_closed = page.evaluate("() => document.getElementById('pfChartSpotlight')?.classList.contains('hidden')")
        state.record(
            "e2e",
            "portfolio_quick_euro_live_value_donut_pnl",
            bool(eur_price_txt)
            and ("2.630" in eur_row)
            and donut_slices >= 1
            and pnl_rows >= 1
            and bool(spot_visible)
            and ("Euro" in spot_txt)
            and ("Euro" in growth_title or "EUR" in growth_title)
            and bool(spot_closed),
            viewport="390x844",
            view="portfolio",
            selector="#pfQuickTypes, #pfDonutSvg, #pfPnlBars, #pfChartSpotlight",
            actual=f"price='{eur_price_txt}', slices={donut_slices}, pnlRows={pnl_rows}, spotVis={spot_visible}, spotClosed={spot_closed}",
            expected="Euro quick-add auto-fills live price, 3D glass SVG donut slices + P/L bars render, clicking EUR opens & clears spotlight",
        )

        # 8d2. Sell 100 EUR via − Sat button (2630 -> 2530) + Sell 5.000 TL of YFBL1 via Tutar (₺) mode
        page.locator("#pfHoldingsTbody [data-pf-sell-asset='EURTRY']").click()
        page.wait_for_timeout(150)
        sell_avail_vis = page.evaluate("() => !document.getElementById('pfSellAvailRow')?.classList.contains('hidden')")
        page.fill("#pfQty", "100")
        page.locator("#pfSubmitBtn").click()
        page.wait_for_timeout(250)
        eur_after_sell = page.locator("#pfHoldingsTbody tr", has_text="EUR").first.inner_text()

        page.locator("#pfHoldingsTbody [data-pf-sell-asset='YFBL1']").click()
        page.wait_for_timeout(150)
        page.locator("#pfInputModeGroup [data-pf-inmode='try']").click()
        page.wait_for_timeout(100)
        page.fill("#pfQty", "5.000")
        page.locator("#pfSubmitBtn").click()
        page.wait_for_timeout(250)
        yfbl1_after_5k_sell = page.locator("#pfHoldingsTbody tr", has_text="YFBL1").first.inner_text()
        state.record(
            "e2e",
            "portfolio_sell_100eur_and_5000tl_fund_deducts_cleanly",
            sell_avail_vis and ("2.530" in eur_after_sell) and ("112.934" not in yfbl1_after_5k_sell) and ("YFBL1" in yfbl1_after_5k_sell),
            viewport="390x844",
            view="portfolio",
            selector="#pfHoldingsTbody, #pfSideToggle, #pfInputModeGroup, #pfSellAvailRow",
            actual=f"availVis={sell_avail_vis}, eur2530={'2.530' in eur_after_sell}, yfbl1Deducted={'112.934' not in yfbl1_after_5k_sell}",
            expected="selling 100 EUR leaves 2.530 EUR; selling 5.000 TL of YFBL1 converts to pay and deducts cleanly",
        )

        # 8e. Portfolio Growth Chart (1H/1A/1Y), Market Clock Strip, Quick Converter button, One-Tap Quick Alert
        page.locator("#pfGrowthRangeGroup [data-pf-range='1H']").click()
        page.wait_for_timeout(100)
        pf_growth_has_path = page.locator("#pfGrowthSvg path").count() >= 2
        pf_growth_txt = page.locator("#pfGrowthSummary").inner_text()

        navigate_to_view(page, "markets")
        page.wait_for_timeout(150)
        mc_txt = page.locator("#marketClockStrip").inner_text()
        mc_ok = ("BIST" in mc_txt) and ("TEFAS 13:30" in mc_txt) and ("Banka" in mc_txt)
        no_vip_btn = page.locator("#headerVipBtn, #navVip").count() == 0
        alerts_before = page.evaluate("() => JSON.parse(localStorage.getItem('pr_price_alerts_v1') || '[]').length")
        page.locator("#quickAlertBar [data-quick-alert='-2']").click()
        page.wait_for_timeout(150)
        alerts_after = page.evaluate("() => JSON.parse(localStorage.getItem('pr_price_alerts_v1') || '[]').length")
        page.locator("#headerConverterBtn").click()
        page.wait_for_timeout(150)
        conv_active = page.evaluate("() => document.getElementById('view-converter')?.classList.contains('active') === true")
        navigate_to_view(page, "portfolio")
        open_portfolio_panels(page)
        state.record(
            "e2e",
            "market_clock_quick_alert_converter_and_portfolio_growth",
            pf_growth_has_path and ("1H:" in pf_growth_txt) and mc_ok and no_vip_btn and (alerts_after == alerts_before + 1) and conv_active,
            viewport="390x844",
            view="markets+portfolio",
            selector="#marketClockStrip, #quickAlertBar, #headerConverterBtn, #pfGrowthSvg",
            actual=f"growthPath={pf_growth_has_path}, mc={mc_ok}, noVip={no_vip_btn}, alerts={alerts_before}->{alerts_after}, conv={conv_active}",
            expected="VIP removed, live clock strip + 1-tap alert + quick converter + portfolio growth SVG all work",
        )

        page.locator("#pfPrivacyMaskBtn").click()
        page.wait_for_timeout(120)
        pf_masked_val = page.locator("#pfTotalValue").inner_text().strip()
        pf_health_txt = page.locator("#pfHealthStrip").inner_text().strip()
        page.locator("#pfPrivacyMaskBtn").click()
        page.wait_for_timeout(120)
        pf_unmasked_val = page.locator("#pfTotalValue").inner_text().strip()
        privacy_ok = ("••••" in pf_masked_val) and ("••••" not in pf_unmasked_val) and ("Varlık Sınıfı" in pf_health_txt)

        # Bank Spread TL Impact (inside #view-banks where user compares bank spreads)
        navigate_to_view(page, "banks")
        page.wait_for_timeout(250)
        page.fill("#bankAmountInput", "15000")
        page.wait_for_timeout(120)
        bank_15k_txt = page.locator("#bankSpreadImpactCallout").inner_text().strip()
        page.locator("#bankTierGroup button[data-bank-tier='5000000']").click()
        page.wait_for_timeout(150)
        bank_5m_txt = page.locator("#bankSpreadImpactCallout").inner_text().strip()
        bank_impact_ok = ("15.000" in bank_15k_txt) and ("5.000.000" in bank_5m_txt) and ("fark var" in bank_5m_txt)

        # Plain-Turkish Jargon Modal open & close
        page.locator("#view-banks [data-jargon='bsmv']").first.click()
        page.wait_for_timeout(200)
        jargon_opened = page.evaluate("() => document.getElementById('jargonBackdrop')?.classList.contains('open') === true")
        jargon_title = page.locator("#jargonModalTitle").inner_text().strip()
        page.locator("#jargonCloseBtn").click()
        page.wait_for_timeout(150)
        jargon_closed = page.evaluate("() => document.getElementById('jargonBackdrop')?.classList.contains('open') === false")
        jargon_ok = bool(jargon_opened and jargon_closed and "BSMV" in jargon_title)

        m1_ok = bool(home_clean) and privacy_ok and bank_impact_ok and jargon_ok
        state.record(
            "e2e",
            "m1_clean_home_privacy_bank_jargon_flow",
            m1_ok,
            viewport="390x844",
            view="markets/portfolio/banks",
            selector="#radarHeroCockpit, #pfPrivacyMaskBtn, #bankAmountInput, #bankSpreadImpactCallout, #jargonModal",
            actual=f"homeClean={home_clean}, privacy={privacy_ok}, bankImpact={bank_impact_ok}, jargon={jargon_ok}",
            expected="Home opens directly to Radar without amount panels; portfolio privacy, bank TL impact, and jargon modal work cleanly",
        )

        state.record(
            "e2e",
            "e2e_zero_page_errors",
            len(page_errors) == 0,
            viewport="390x844",
            selector="pageerror",
            actual=f"{len(page_errors)} errors ({page_errors[:2]})",
            expected="0 uncaught page errors across all E2E flows",
        )
    finally:
        context.close()


def print_report(state: QARunnerState, elapsed_sec: float, *, as_json: bool, verbose: bool) -> None:
    total = len(state.results)
    passed = sum(1 for r in state.results if r.passed)
    failed = total - passed

    by_suite: dict[str, dict[str, int]] = {}
    for r in state.results:
        bucket = by_suite.setdefault(r.suite, {"pass": 0, "fail": 0})
        if r.passed:
            bucket["pass"] += 1
        else:
            bucket["fail"] += 1

    if as_json:
        payload = {
            "summary": {
                "total": total,
                "passed": passed,
                "failed": failed,
                "durationSec": round(elapsed_sec, 2),
                "bySuite": by_suite,
            },
            "failures": [asdict(r) for r in state.results if not r.passed],
            "results": [asdict(r) for r in state.results] if verbose else None,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return

    print("\n" + "=" * 78)
    print("  PIYASA RADAR PWA — DUAL-ENGINE MOBILE BROWSER & PWA QA SUMMARY")
    print("=" * 78)
    print(f"{'Suite':<22} {'Pass':>8} {'Fail':>8} {'Total':>8} {'Status':>12}")
    print("-" * 78)
    for suite, counts in by_suite.items():
        st = "PASS" if counts["fail"] == 0 else "FAIL"
        tot = counts["pass"] + counts["fail"]
        print(f"{suite:<22} {counts['pass']:>8} {counts['fail']:>8} {tot:>8} {st:>12}")
    print("-" * 78)
    overall = "ALL PASS" if failed == 0 else f"FAILED ({failed})"
    print(f"{'TOTAL':<22} {passed:>8} {failed:>8} {total:>8} {overall:>12}   ({elapsed_sec:.2f}s)")
    print("=" * 78)

    if verbose:
        print("\n[PASSING CHECKS]")
        for r in state.results:
            if r.passed:
                print(f"  [PASS] {r.suite} :: {r.name} — {r.actual}")

    if failed > 0:
        print(f"\n[FAILURES — {failed} DEFECT(S) FOUND]")
        for r in state.results:
            if not r.passed:
                loc = " ".join(
                    p
                    for p in [
                        f"viewport={r.viewport}" if r.viewport else "",
                        f"view={r.view}" if r.view else "",
                        f"selector={r.selector}" if r.selector else "",
                    ]
                    if p
                )
                print(f"  [FAIL] {r.suite} :: {r.name}")
                if loc:
                    print(f"         Context : {loc}")
                print(f"         Actual  : {r.actual}")
                print(f"         Expected: {r.expected}")
    print()


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Dual-Engine (Chromium + WebKit) Mobile Browser & PWA QA Suite"
    )
    parser.add_argument("--json", action="store_true", help="Print JSON summary to stdout")
    parser.add_argument("--verbose", action="store_true", help="Include passing check details")
    parser.add_argument(
        "--only",
        type=str,
        default="",
        help="Comma-separated subset of suites: layout,webkit,safe-area,pwa,touch,perf,e2e",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    all_suites = {"layout", "webkit", "safe-area", "pwa", "touch", "perf", "e2e"}
    if args.only.strip():
        selected = {s.strip().lower() for s in args.only.split(",") if s.strip()}
        unknown = selected - all_suites
        if unknown:
            print(f"Unknown --only suite(s): {sorted(unknown)}. Valid: {sorted(all_suites)}", file=sys.stderr)
            return 2
    else:
        selected = all_suites

    start_ts = time.monotonic()
    qa = QARunnerState()

    try:
        with EphemeralServer(REPO_ROOT) as server:
            with sync_playwright() as p:
                need_chromium = bool(selected & {"layout", "safe-area", "pwa", "touch", "perf", "e2e"})
                need_webkit = "webkit" in selected

                if need_chromium:
                    chromium = p.chromium.launch(headless=True)
                    try:
                        if "layout" in selected:
                            run_layout_suite(
                                qa,
                                chromium,
                                server.base_url,
                                CHROMIUM_VIEWPORTS,
                                engine="chromium",
                                suite_name="chromium_layout",
                            )
                        if "safe-area" in selected:
                            run_safe_area_suite(qa, chromium, server.base_url)
                        if "pwa" in selected:
                            run_pwa_suite(qa, chromium, server)
                        if "touch" in selected:
                            run_touch_targets_suite(qa, chromium, server.base_url)
                        if "perf" in selected:
                            run_perf_suite(qa, chromium, server)
                        if "e2e" in selected:
                            run_e2e_suite(qa, chromium, server)
                    finally:
                        chromium.close()

                if need_webkit:
                    webkit = p.webkit.launch(headless=True)
                    try:
                        run_layout_suite(
                            qa,
                            webkit,
                            server.base_url,
                            WEBKIT_VIEWPORTS,
                            engine="webkit",
                            suite_name="webkit_layout",
                        )
                    finally:
                        webkit.close()
    except Exception as exc:
        print(f"[HARNESS ERROR] {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2

    elapsed = time.monotonic() - start_ts
    print_report(qa, elapsed, as_json=args.json, verbose=args.verbose)
    return 0 if all(r.passed for r in qa.results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
