#!/usr/bin/env python3
"""
Standalone headless Chrome (CDP) automated verification suite for the
BlueMap-based extensible UI layer (`web/ui/`).

Zero third-party Python dependencies (pure stdlib + Flatpak Chrome CDP).
Serves `/web` on an ephemeral localhost port and verifies:
  1. Zero JS/CSS console errors & zero uncaught exceptions + asset HTTP 200s
  2. BlueMap UI chrome (control bar, camera modes, live rotating compass + North reset)
  3. Hierarchical slide-out menu navigation (Maps, Markers search/toggle/popup, Settings, Controls, Info)
  4. Typed settings persistence to localStorage across full page reload
  5. Coordinate bar updates on hover & camera movement + click-to-copy toast
  6. Right-click context menu with core + plugin actions
  7. End-to-end runtime Extension API + fault isolation for throwing plugins
  8. BlueMap URL hash parsing, serialization & hashchange synchronization
  9. Explicit BlueMap MIT attribution in Info page and ATTRIBUTION.md
"""

import base64
import functools
import hashlib
import http.server
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request


UI_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.dirname(UI_DIR)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


class CdpWebSocket:
    def __init__(self, ws_url: str, timeout: float = 30.0):
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query

        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        handshake = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.sock.sendall(handshake)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("EOF during WS handshake")
            buf += chunk
        header_end = buf.index(b"\r\n\r\n") + 4
        headers_raw = buf[:header_end].decode("latin1")
        self._rx_buf = bytearray(buf[header_end:])
        if "101" not in headers_raw.split("\r\n", 1)[0]:
            raise ConnectionError(f"WS upgrade failed: {headers_raw}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept not in headers_raw:
            raise ConnectionError("Invalid Sec-WebSocket-Accept")

        self._next_id = 0
        self.events = []

    def close(self):
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

    def _recv_exact(self, n: int) -> bytes:
        while len(self._rx_buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self._rx_buf)))
            if not chunk:
                raise ConnectionError("WS closed")
            self._rx_buf.extend(chunk)
        out = bytes(self._rx_buf[:n])
        del self._rx_buf[:n]
        return out

    def _send_frame(self, opcode: int, payload: bytes):
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length <= 0xFFFF:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def _recv_frame(self):
        fragments = []
        frag_opcode = None
        while True:
            b1, b2 = self._recv_exact(2)
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._recv_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._recv_exact(8))
            mask_key = self._recv_exact(4) if masked else None
            payload = self._recv_exact(length)
            if mask_key:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:
                raise ConnectionError("WS closed by remote")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            if opcode != 0x0:
                frag_opcode = opcode
            fragments.append(payload)
            if fin:
                return frag_opcode, b"".join(fragments)

    def call(self, method: str, params=None, timeout: float = 30.0) -> dict:
        self._next_id += 1
        req_id = self._next_id
        msg = json.dumps({"id": req_id, "method": method, "params": params or {}})
        self._send_frame(0x1, msg.encode("utf-8"))
        deadline = time.monotonic() + timeout
        self.sock.settimeout(max(0.2, deadline - time.monotonic()))
        while True:
            if time.monotonic() > deadline:
                raise TimeoutError(f"CDP timeout: {method}")
            opcode, data = self._recv_frame()
            if opcode != 0x1:
                continue
            obj = json.loads(data.decode("utf-8"))
            if obj.get("id") == req_id:
                if "error" in obj:
                    raise RuntimeError(f"CDP error on {method}: {obj['error']}")
                return obj.get("result", {})
            elif "method" in obj:
                self.events.append(obj)

    def pump_events(self, wait_s: float = 0.15):
        old_t = self.sock.gettimeout()
        self.sock.settimeout(wait_s)
        try:
            while True:
                opcode, data = self._recv_frame()
                if opcode == 0x1:
                    obj = json.loads(data.decode("utf-8"))
                    if "method" in obj:
                        self.events.append(obj)
                self.sock.settimeout(0.02)
        except (socket.timeout, TimeoutError):
            pass
        finally:
            self.sock.settimeout(old_t)


def launch_chrome(user_data_dir: str):
    xdg_rt = os.path.join(user_data_dir, "xdg_runtime")
    os.makedirs(xdg_rt, mode=0o700, exist_ok=True)
    env = os.environ.copy()
    env["XDG_RUNTIME_DIR"] = xdg_rt
    cmd = [
        "flatpak", "run", "com.google.Chrome",
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--ignore-gpu-blocklist",
        "--remote-debugging-port=0",
        f"--user-data-dir={user_data_dir}",
        "--window-size=1280,800",
        "about:blank",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, env=env)
    deadline = time.monotonic() + 60.0
    ws_browser_url = None
    logs = []
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(f"Chrome exited early ({proc.returncode}): {''.join(logs)}")
            time.sleep(0.05)
            continue
        logs.append(line)
        m = re.search(r"DevTools listening on (ws://127\.0\.0\.1:\d+/\S+)", line)
        if m:
            ws_browser_url = m.group(1)
            break
    if not ws_browser_url:
        proc.terminate()
        raise TimeoutError(f"Chrome DevTools URL not found: {''.join(logs)}")

    # Keep draining Chrome stdout so it never stalls on a full pipe buffer
    def _drain():
        try:
            for _ in proc.stdout:
                pass
        except Exception:
            pass
    threading.Thread(target=_drain, daemon=True).start()

    parsed = urllib.parse.urlparse(ws_browser_url)
    base = f"http://{parsed.hostname}:{parsed.port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    targets = None
    last_err = None
    for _ in range(6):
        try:
            with opener.open(f"{base}/json/list", timeout=15.0) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
                break
        except Exception as err:
            last_err = err
            time.sleep(0.5)
    if targets is None:
        proc.terminate()
        raise RuntimeError(f"Failed to query Chrome /json/list at {base}: {last_err}")

    page_ws = next((t["webSocketDebuggerUrl"] for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
    if not page_ws:
        req = urllib.request.Request(f"{base}/json/new?about:blank", method="PUT")
        with opener.open(req, timeout=15.0) as resp:
            page_ws = json.loads(resp.read().decode("utf-8"))["webSocketDebuggerUrl"]
    return proc, page_ws


def eval_js(cdp: CdpWebSocket, expr: str):
    res = cdp.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
    if "exceptionDetails" in res:
        raise RuntimeError(f"JS eval exception: {json.dumps(res['exceptionDetails'], indent=2)}")
    return res.get("result", {}).get("value")


def assert_eq(actual, expected, label: str):
    if actual != expected:
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")


def assert_true(cond, label: str):
    if not cond:
        raise AssertionError(f"Assertion failed: {label}")


def run_tests():
    # 0. Verify static ATTRIBUTION.md exists & contains BlueMap MIT attribution
    attr_path = os.path.join(UI_DIR, "ATTRIBUTION.md")
    assert_true(os.path.isfile(attr_path), "ATTRIBUTION.md exists")
    attr_text = open(attr_path, "r", encoding="utf-8").read()
    for token in ("BlueMap", "BlueColored", "MIT License", "Permission is hereby granted", "Kryeit Spectrum"):
        assert_true(token in attr_text, f"ATTRIBUTION.md contains '{token}'")
    print("[PASS] 0. ATTRIBUTION.md verified")

    # Start local static HTTP server serving web/
    handler = functools.partial(QuietHandler, directory=WEB_DIR)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    tmp_dir = tempfile.mkdtemp(prefix="kryeit_ui_verify_")
    chrome_proc = None
    cdp = None

    try:
        chrome_proc, page_ws = launch_chrome(tmp_dir)
        cdp = CdpWebSocket(page_ws)
        cdp.call("Page.enable")
        cdp.call("Runtime.enable")
        cdp.call("Network.enable")
        cdp.call("Emulation.setDeviceMetricsOverride", {
            "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": False,
        })

        base_url = f"http://127.0.0.1:{port}/ui/test_ui.html"
        cdp.call("Page.navigate", {"url": base_url})

        # Wait for harness ready
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            ready = eval_js(cdp, "Boolean(window.__UI_TEST_HARNESS__ && window.KryeitMapUI)")
            if ready:
                break
            time.sleep(0.1)
        assert_true(eval_js(cdp, "Boolean(window.__UI_TEST_HARNESS__)"), "Test harness mounted")
        time.sleep(0.35)
        cdp.pump_events(0.2)

        # 1. Check zero console errors, zero uncaught exceptions, zero failed HTTP loads
        failed_requests = []
        console_errors = []
        uncaught_exceptions = []

        def scan_events(start_idx=0):
            errs, excs, fails = [], [], []
            for ev in cdp.events[start_idx:]:
                m = ev.get("method")
                p = ev.get("params", {})
                if m == "Runtime.consoleAPICalled" and p.get("type") == "error":
                    args = [a.get("value") or a.get("description") for a in p.get("args", [])]
                    errs.append(" ".join(str(x) for x in args))
                elif m == "Runtime.exceptionThrown":
                    excs.append(p.get("exceptionDetails", {}).get("text", str(p)))
                elif m == "Network.responseReceived":
                    status = p.get("response", {}).get("status", 200)
                    url = p.get("response", {}).get("url", "")
                    if status >= 400 and "127.0.0.1" in url:
                        fails.append(f"{status} {url}")
            return errs, excs, fails

        console_errors, uncaught_exceptions, failed_requests = scan_events(0)
        assert_eq(console_errors, [], "Zero console.error messages on load")
        assert_eq(uncaught_exceptions, [], "Zero uncaught exceptions on load")
        assert_eq(failed_requests, [], "Zero failed HTTP asset requests (CSS/font/SVG/JS)")
        print("[PASS] 1. Clean load with zero console errors, uncaught exceptions, or failed requests")

        # 2. Control bar, camera modes, compass rotation & North reset
        ui_check = eval_js(cdp, """(() => {
          const h = window.__UI_TEST_HARNESS__;
          const cb = document.querySelector('[data-bm-role="control-bar"]');
          const compass = document.querySelector('[data-bm-role="compass"]');
          const flatBtn = document.querySelector('[data-bm-role="mode-flat"]');
          const freeBtn = document.querySelector('[data-bm-role="mode-free"]');
          const perspBtn = document.querySelector('[data-bm-role="mode-perspective"]');
          flatBtn.click();
          const modeAfterFlat = h.engine.getCamera().mode;
          freeBtn.click();
          const modeAfterFree = h.engine.getCamera().mode;
          perspBtn.click();
          const modeAfterPersp = h.engine.getCamera().mode;

          h.engine.setCamera({ yaw: 90 });
          const rotatedTransform = compass.querySelector('svg').style.transform;
          compass.click();
          const yawAfterReset = h.engine.getCamera().yaw;
          const resetTransform = compass.querySelector('svg').style.transform;
          return {
            hasControlBar: !!cb,
            modeAfterFlat,
            modeAfterFree,
            modeAfterPersp,
            rotatedTransform,
            yawAfterReset,
            resetTransform,
          };
        })()""")
        assert_true(ui_check["hasControlBar"], "Control bar rendered")
        assert_eq(ui_check["modeAfterFlat"], "flat", "Flat camera mode button")
        assert_eq(ui_check["modeAfterFree"], "free", "Free-flight camera mode button")
        assert_eq(ui_check["modeAfterPersp"], "perspective", "Perspective camera mode button")
        assert_true(ui_check["rotatedTransform"] in ("rotate(-90deg)", "rotate(-90.0deg)"), f"Compass rotates live with camera yaw: {ui_check['rotatedTransform']}")
        assert_eq(ui_check["yawAfterReset"], 0, "Clicking compass resets yaw to North (0)")
        assert_true(ui_check["resetTransform"] in ("rotate(0deg)", "rotate(0.0deg)", "rotate(-0deg)"), f"Compass SVG returns to 0 deg: {ui_check['resetTransform']}")
        print("[PASS] 2. BlueMap control bar, camera mode switches & live compass verified")

        # 3. Hierarchical slide-out menu: Maps, Markers search/toggle/click-to-fly + popup card, Info attribution
        menu_res = eval_js(cdp, """(() => {
          const toggle = document.querySelector('[data-bm-role="menu-toggle"]');
          const sideMenu = document.querySelector('[data-bm-role="side-menu"]');
          const backBtn = document.querySelector('[data-bm-role="menu-back"]');
          toggle.click();
          const opened = !sideMenu.classList.contains('closed');

          // Navigate to Maps
          sideMenu.querySelector('[data-nav-page="maps"]').click();
          const mapsTitle = sideMenu.querySelector('[data-bm-role="menu-title"]').textContent;
          const hasBackClass = backBtn.classList.contains('back');
          backBtn.click();
          const backToMainTitle = sideMenu.querySelector('[data-bm-role="menu-title"]').textContent;

          // Navigate to Markers
          sideMenu.querySelector('[data-nav-page="markers"]').click();
          const initialSets = sideMenu.querySelectorAll('.marker-set').length;

          // Toggle Teleposts marker set off
          const teleSetInfo = sideMenu.querySelector('[data-marker-set-id="teleposts"] .info');
          teleSetInfo.click();
          const teleVisibleAfterToggle = window.KryeitMapUI.getAllMarkerSets().find(s => s.id === 'teleposts').visible;
          // Toggle back on
          sideMenu.querySelector('[data-marker-set-id="teleposts"] .info').click();

          // Search markers
          const searchInput = sideMenu.querySelector('[data-bm-role="marker-search"]');
          searchInput.value = 'Central';
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
          const searchMatches = sideMenu.querySelectorAll('.marker-item').length;
          // Click matching marker -> focuses camera & opens popup card
          sideMenu.querySelector('.marker-item .marker-button').click();
          const popupVisible = !document.querySelector('[data-bm-role="marker-popup"]').classList.contains('hidden');
          const popupTitle = document.querySelector('.bm-popup-title').textContent;

          // Navigate back -> Info page -> verify BlueMap MIT attribution
          backBtn.click();
          sideMenu.querySelector('[data-nav-page="info"]').click();
          const infoText = sideMenu.querySelector('[data-bm-role="info-page"]').textContent;

          return {
            opened,
            mapsTitle,
            hasBackClass,
            backToMainTitle,
            initialSets,
            teleVisibleAfterToggle,
            searchMatches,
            popupVisible,
            popupTitle,
            infoText,
          };
        })()""")
        assert_true(menu_res["opened"], "Side menu opens")
        assert_eq(menu_res["mapsTitle"], "Maps", "Maps submenu opens")
        assert_true(menu_res["hasBackClass"], "Back button animates to back arrow in submenu")
        assert_eq(menu_res["backToMainTitle"], "Menu", "Back button returns to Main menu")
        assert_true(menu_res["initialSets"] >= 3, "Marker sets include engine + plugin provider sets")
        assert_eq(menu_res["teleVisibleAfterToggle"], False, "Marker set visibility toggle works")
        assert_eq(menu_res["searchMatches"], 1, "Marker search filters down to matching marker")
        assert_true(menu_res["popupVisible"], "Clicking marker opens BlueMap detail popup")
        assert_eq(menu_res["popupTitle"], "Central Station", "Popup displays selected marker title")
        for token in ("BlueMap", "BlueColored", "MIT License", "Kryeit Spectrum"):
            assert_true(token in menu_res["infoText"], f"Info page contains '{token}'")
        print("[PASS] 3. Hierarchical slide-out menu, markers search/toggle/popup & Info MIT attribution verified")

        # 4. Settings persistence to localStorage across full page reload
        eval_js(cdp, """(() => {
          window.KryeitMapUI.emit('ui:openMenu', { pageId: 'settings' });
          const sideMenu = document.querySelector('[data-bm-role="side-menu"]');
          const qualSel = sideMenu.querySelector('[data-setting-key="spectrum.renderQuality"] select');
          qualSel.value = 'ultra';
          qualSel.dispatchEvent(new Event('change', { bubbles: true }));

          const edlToggle = sideMenu.querySelector('[data-setting-key="spectrum.edlOutlines"]');
          edlToggle.click(); // true -> false

          const lodSlider = sideMenu.querySelector('[data-setting-key="spectrum.nearLodRadius"] input[type="range"]');
          lodSlider.value = '512';
          lodSlider.dispatchEvent(new Event('input', { bubbles: true }));
        })()""")

        persisted_before = eval_js(cdp, """({
          lsQual: localStorage.getItem('kryeitMapUI:settings:spectrum.renderQuality'),
          lsEdl: localStorage.getItem('kryeitMapUI:settings:spectrum.edlOutlines'),
          lsLod: localStorage.getItem('kryeitMapUI:settings:spectrum.nearLodRadius'),
        })""")
        assert_eq(persisted_before["lsQual"], '"ultra"', "renderQuality persisted in localStorage")
        assert_eq(persisted_before["lsEdl"], "false", "edlOutlines persisted in localStorage")
        assert_eq(persisted_before["lsLod"], "512", "nearLodRadius persisted in localStorage")

        # Reload page and verify settings restored from localStorage
        cdp.call("Page.reload", {})
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if eval_js(cdp, "Boolean(window.__UI_TEST_HARNESS__ && window.KryeitMapUI)"):
                break
            time.sleep(0.1)

        restored = eval_js(cdp, """({
          qual: window.KryeitMapUI.getSetting('spectrum', 'renderQuality'),
          edl: window.KryeitMapUI.getSetting('spectrum', 'edlOutlines'),
          lod: window.KryeitMapUI.getSetting('spectrum', 'nearLodRadius'),
          engineSettings: window.__UI_TEST_HARNESS__.engine.getSettings(),
        })""")
        assert_eq(restored["qual"], "ultra", "renderQuality restored after reload")
        assert_eq(restored["edl"], False, "edlOutlines restored after reload")
        assert_eq(restored["lod"], 512, "nearLodRadius restored after reload")
        assert_eq(restored["engineSettings"]["renderQuality"], "ultra", "Engine received restored renderQuality")
        assert_eq(restored["engineSettings"]["edlOutlines"], False, "Engine received restored edlOutlines")
        print("[PASS] 4. Settings persistence to localStorage & reload restoration verified")

        # 5. Coordinate bar updates on hover & click-to-copy toast
        coord_res = eval_js(cdp, """(async () => {
          const h = window.__UI_TEST_HARNESS__;
          h.engine.emit('hover', { x: 123, y: 74, z: -456, block: 'minecraft:andesite', biome: 'minecraft:meadow' });
          const bar = document.querySelector('[data-bm-role="coord-bar"]');
          const text = bar.textContent;
          bar.click();
          await new Promise(r => setTimeout(r, 80));
          const toastCount = document.querySelectorAll('.bm-toast').length;
          return { text, toastCount };
        })()""")
        assert_true("123" in coord_res["text"] and "-456" in coord_res["text"], "Coord bar shows hovered X/Z")
        assert_true("andesite" in coord_res["text"] and "meadow" in coord_res["text"], "Coord bar shows block/biome")
        assert_true(coord_res["toastCount"] >= 1, "Clicking coord bar triggers copy toast")
        print("[PASS] 5. Coordinate bar hover updates & click-to-copy toast verified")

        # 6. Right-click context menu opens with core + plugin actions
        ctx_res = eval_js(cdp, """(() => {
          const cv = document.getElementById('mock-canvas');
          cv.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 400 }));
          const menu = document.querySelector('[data-bm-role="context-menu"]');
          const items = [...menu.querySelectorAll('.bm-context-item')].map(el => el.textContent.trim());
          return { visible: !menu.classList.contains('hidden'), items };
        })()""")
        assert_true(ctx_res["visible"], "Context menu opens on canvas right-click")
        assert_true("Copy /tp x y z" in ctx_res["items"], "Context menu includes Copy /tp")
        assert_true("Copy Share Link" in ctx_res["items"], "Context menu includes Copy Share Link")
        assert_true("Jump to Brass Express #1" in ctx_res["items"], "Context menu includes plugin action")
        print("[PASS] 6. Right-click context menu verified")

        # 7. Runtime Extension API + Throwing Plugin Fault Isolation
        ev_checkpoint = len(cdp.events)
        ext_res = eval_js(cdp, """(() => {
          const host = window.KryeitMapUI;
          let customShortcutFired = false;
          let customBtnClicked = false;

          // Register a full runtime plugin dynamically
          host.use({
            id: 'test.runtime-plugin',
            name: 'Runtime Stock Market',
            version: '2.1.0',
            setup(ctx) {
              ctx.registerMenuPage({
                id: 'stock-market',
                label: 'Stock Market',
                icon: 'info',
                render(el) {
                  el.innerHTML = '<div data-role="stock-content">Brass Ingot: 4.5 SP</div>';
                },
              });
              ctx.registerControlBarItem({
                id: 'test.stock-btn',
                title: 'Stock Market',
                label: 'SP',
                onClick: () => { customBtnClicked = true; ctx.openMenu('stock-market'); },
              });
              ctx.registerSetting('stockMarket', {
                id: 'autoRefresh',
                sectionTitle: 'Stock Market',
                label: 'Auto Refresh Ticker',
                type: 'toggle',
                defaultValue: true,
              });
              ctx.registerStatusWidget({
                id: 'stock-ticker',
                render(el) { el.textContent = 'SP: +3.2%'; },
              });
              ctx.registerContextAction({
                id: 'test.price-check',
                label: 'Check Regional Market',
                run: () => {},
              });
              ctx.registerShortcut('KeyK', {
                description: 'Open Stock Market',
                handler: () => { customShortcutFired = true; },
              });
            },
          });

          // Trigger control bar button & verify custom page rendered
          document.querySelector('[data-ext-item-id="test.stock-btn"]').click();
          const stockContent = document.querySelector('[data-role="stock-content"]')?.textContent || '';
          const tickerText = document.querySelector('[data-widget-id="stock-ticker"]')?.textContent || '';

          // Trigger registered shortcut
          window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyK', bubbles: true }));

          // Verify shortcut appears in Controls page
          host.emit('ui:openMenu', { pageId: 'controls' });
          const controlsText = document.querySelector('[data-bm-role="shortcuts-table"]').textContent;

          // Fault isolation test 1: plugin whose setup() throws
          const brokenSetup = host.use({
            id: 'test.broken-setup',
            name: 'Broken Setup Plugin',
            setup() {
              throw new Error('Intentional setup crash');
            },
          });

          // Fault isolation test 2: plugin whose menu page render() throws
          host.use({
            id: 'test.broken-render',
            name: 'Broken Render Plugin',
            setup(ctx) {
              ctx.registerMenuPage({
                id: 'broken-page',
                label: 'Broken Page',
                render() {
                  throw new Error('Intentional render crash');
                },
              });
            },
          });
          host.emit('ui:openMenu', { pageId: 'broken-page' });

          // Confirm UI still works seamlessly after both broken plugins
          host.emit('ui:openMenu', { pageId: 'info' });
          const infoAlive = document.querySelector('[data-bm-role="info-page"]')?.textContent?.includes('BlueMap');
          const exts = host.getExtensions();
          const brokenSetupRec = exts.find(e => e.id === 'test.broken-setup');
          const brokenRenderRec = exts.find(e => e.id === 'test.broken-render');

          return {
            customBtnClicked,
            customShortcutFired,
            stockContent,
            tickerText,
            shortcutListedInControls: controlsText.includes('Open Stock Market'),
            brokenSetupStatus: brokenSetupRec?.status,
            brokenRenderStatus: brokenRenderRec?.status,
            infoAlive,
          };
        })()""")
        cdp.pump_events(0.15)
        _, new_uncaught, _ = scan_events(ev_checkpoint)
        assert_eq(new_uncaught, [], "Broken plugins produce ZERO uncaught page exceptions")
        assert_true(ext_res["customBtnClicked"], "Dynamic control bar button works")
        assert_true(ext_res["customShortcutFired"], "Dynamic keyboard shortcut fires")
        assert_eq(ext_res["stockContent"], "Brass Ingot: 4.5 SP", "Dynamic menu page renders")
        assert_eq(ext_res["tickerText"], "SP: +3.2%", "Dynamic status widget renders")
        assert_true(ext_res["shortcutListedInControls"], "Dynamic shortcut auto-listed in Controls page")
        assert_eq(ext_res["brokenSetupStatus"], "error", "Throwing setup plugin marked as isolated error")
        assert_eq(ext_res["brokenRenderStatus"], "error", "Throwing render plugin marked as isolated error")
        assert_true(ext_res["infoAlive"], "Core UI remains completely operational after broken plugins")
        print("[PASS] 7. Runtime Extension API & throwing plugin fault isolation verified")

        # 8. URL hash parsing, serialization & hashchange synchronization
        hash_res = eval_js(cdp, """(async () => {
          const h = window.__UI_TEST_HARNESS__;
          const parsed = h.parseBlueMapHash('#world:120:80:-340:420:45:55:0:flat');
          const formatted = h.formatBlueMapHash(parsed);

          // Apply via real browser hashchange event
          window.location.hash = '#world_nether:50:64:-90:300:135:40:0:perspective';
          await new Promise(r => setTimeout(r, 60));
          const camAfterHash = h.engine.getCamera();
          const mapAfterHash = h.engine.getActiveMap();

          // Move camera and wait for debounced URL hash write
          h.engine.setCamera({ x: 200, y: 75, z: -150, distance: 250, yaw: 30, pitch: 50, mode: 'perspective' });
          await new Promise(r => setTimeout(r, 260));
          const writtenHash = window.location.hash;

          // Also verify BlueMap .conf parser
          const conf = h.parseBlueMapConf('{ menu: { title: "Menu" } markers { sort { title: "Sort by" } } }');

          return { parsed, formatted, camAfterHash, mapAfterHash, writtenHash, conf };
        })()""")
        assert_eq(hash_res["parsed"]["mapId"], "world", "Hash mapId parsed")
        assert_eq(hash_res["parsed"]["x"], 120, "Hash x parsed")
        assert_eq(hash_res["parsed"]["z"], -340, "Hash z parsed")
        assert_eq(hash_res["parsed"]["mode"], "flat", "Hash mode parsed")
        assert_eq(hash_res["formatted"], "#world:120:80:-340:420:45:55:0:flat", "Hash round-trip serialization")
        assert_eq(hash_res["mapAfterHash"], "world_nether", "hashchange switches active map")
        assert_eq(hash_res["camAfterHash"]["x"], 50, "hashchange updates camera X")
        assert_eq(hash_res["camAfterHash"]["z"], -90, "hashchange updates camera Z")
        assert_true(hash_res["writtenHash"].startswith("#world_nether:200:75:-150:250:30:50:0:perspective"), f"Camera serializes to URL hash ({hash_res['writtenHash']})")
        assert_eq(hash_res["conf"]["markers"]["sort"]["title"], "Sort by", "BlueMap .conf parser works")
        print("[PASS] 8. BlueMap URL hash parsing, serialization, hashchange sync & .conf i18n parser verified")

        print("\nALL UI VERIFICATION CHECKS PASSED (8/8 suites, 0 uncaught errors)")
    finally:
        if cdp:
            cdp.close()
        if chrome_proc:
            chrome_proc.terminate()
            try:
                chrome_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                chrome_proc.kill()
        server.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        run_tests()
    except Exception as exc:
        traceback.print_exc()
        print(f"\n[FAIL] UI verification failed: {exc}", file=sys.stderr)
        sys.exit(1)
