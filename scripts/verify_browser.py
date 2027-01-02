#!/usr/bin/env python3
"""
Pure-Python stdlib CDP WebSocket verification harness for Kryeit Spectrum
local Overworld WebGL2 viewer running in headless Flatpak Google Chrome.
"""

import argparse
import base64
import hashlib
import json
import math
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib


WORKSPACE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


# ---------------------------------------------------------------------------
# Minimal pure-stdlib RFC 6455 WebSocket client for Chrome DevTools Protocol
# ---------------------------------------------------------------------------

class CdpWebSocket:
    def __init__(self, ws_url: str, timeout: float = 30.0):
        parsed = urllib.parse.urlparse(ws_url)
        if parsed.scheme != "ws":
            raise ValueError(f"Unsupported WebSocket scheme: {ws_url}")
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
            f"Sec-WebSocket-Version: 13\r\n"
            f"\r\n"
        ).encode("ascii")
        self.sock.sendall(handshake)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("EOF during WebSocket handshake")
            buf += chunk
        header_end = buf.index(b"\r\n\r\n") + 4
        headers_raw = buf[:header_end].decode("latin1")
        self._rx_buf = bytearray(buf[header_end:])

        status_line = headers_raw.split("\r\n", 1)[0]
        if "101" not in status_line:
            raise ConnectionError(f"WebSocket upgrade failed: {status_line}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept not in headers_raw:
            raise ConnectionError("Invalid Sec-WebSocket-Accept from server")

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
                raise ConnectionError("WebSocket connection closed")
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

            if opcode == 0x8:  # Close
                raise ConnectionError("WebSocket closed by remote")
            if opcode == 0x9:  # Ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode != 0x0:
                frag_opcode = opcode
            fragments.append(payload)
            if fin:
                return frag_opcode, b"".join(fragments)

    def call(self, method: str, params: dict | None = None, timeout: float = 30.0) -> dict:
        self._next_id += 1
        req_id = self._next_id
        msg = json.dumps({"id": req_id, "method": method, "params": params or {}})
        self._send_frame(0x1, msg.encode("utf-8"))

        deadline = time.monotonic() + timeout
        self.sock.settimeout(max(0.2, deadline - time.monotonic()))
        while True:
            if time.monotonic() > deadline:
                raise TimeoutError(f"CDP call timed out: {method}")
            opcode, data = self._recv_frame()
            if opcode != 0x1:
                continue
            obj = json.loads(data.decode("utf-8"))
            if "id" in obj and obj["id"] == req_id:
                if "error" in obj:
                    raise RuntimeError(f"CDP error on {method}: {obj['error']}")
                return obj.get("result", {})
            elif "method" in obj:
                self.events.append(obj)

    def pump_events(self, wait_s: float = 0.1):
        old_timeout = self.sock.gettimeout()
        self.sock.settimeout(wait_s)
        try:
            while True:
                opcode, data = self._recv_frame()
                if opcode == 0x1:
                    obj = json.loads(data.decode("utf-8"))
                    if "method" in obj:
                        self.events.append(obj)
                self.sock.settimeout(0.01)
        except (socket.timeout, TimeoutError):
            pass
        finally:
            self.sock.settimeout(old_timeout)


# ---------------------------------------------------------------------------
# Pure-stdlib PNG decoder for WebGL canvas screenshot pixel inspection
# ---------------------------------------------------------------------------

def paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_rgb(png_bytes: bytes):
    if png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Invalid PNG signature")
    pos = 8
    width = height = bit_depth = color_type = 0
    idat_chunks = []
    while pos < len(png_bytes):
        (length,) = struct.unpack("!I", png_bytes[pos:pos + 4])
        ctype = png_bytes[pos + 4:pos + 8]
        cdata = png_bytes[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(
                "!IIBBBBB", cdata
            )
            if bit_depth != 8 or interlace != 0 or comp != 0 or filt != 0:
                raise ValueError(
                    f"Unsupported PNG IHDR: depth={bit_depth} ct={color_type} interlace={interlace}"
                )
        elif ctype == b"IDAT":
            idat_chunks.append(cdata)
        elif ctype == b"IEND":
            break

    bpp = {2: 3, 6: 4}.get(color_type)
    if bpp is None:
        raise ValueError(f"Unsupported PNG color type {color_type}")

    raw = zlib.decompress(b"".join(idat_chunks))
    stride = width * bpp
    rows = []
    prev = bytearray(stride)
    idx = 0
    for _y in range(height):
        ftype = raw[idx]
        idx += 1
        scan = bytearray(raw[idx:idx + stride])
        idx += stride
        if ftype == 1:
            for i in range(bpp, stride):
                scan[i] = (scan[i] + scan[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                scan[i] = (scan[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = scan[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + paeth(a, b, c)) & 0xFF
        elif ftype != 0:
            raise ValueError(f"Unsupported PNG filter {ftype}")
        rows.append(scan)
        prev = scan

    return width, height, bpp, rows


def analyze_screenshot_pixels(png_bytes: bytes) -> dict:
    width, height, bpp, rows = decode_png_rgb(png_bytes)
    # Sample center terrain region (avoiding left/right HUD panels and topbar)
    x0 = int(width * 0.25)
    x1 = int(width * 0.75)
    y0 = int(height * 0.15)
    y1 = int(height * 0.85)

    step = 2
    samples = []
    distinct_quantized = set()
    green_pixels = 0
    blue_pixels = 0
    non_black_pixels = 0

    for y in range(y0, y1, step):
        row = rows[y]
        for x in range(x0, x1, step):
            off = x * bpp
            r, g, b = row[off], row[off + 1], row[off + 2]
            samples.append((r, g, b))
            distinct_quantized.add((r >> 3, g >> 3, b >> 3))
            if r + g + b > 15:
                non_black_pixels += 1
            if g > r + 8 and g >= b + 4:
                green_pixels += 1
            if b > r + 15 and b > g + 6:
                blue_pixels += 1

    n = max(1, len(samples))
    mean_r = sum(p[0] for p in samples) / n
    mean_g = sum(p[1] for p in samples) / n
    mean_b = sum(p[2] for p in samples) / n
    var = sum(
        (p[0] - mean_r) ** 2 + (p[1] - mean_g) ** 2 + (p[2] - mean_b) ** 2
        for p in samples
    ) / (n * 3.0)
    stddev = math.sqrt(var)

    return {
        "imageWidth": width,
        "imageHeight": height,
        "sampleCount": len(samples),
        "nonBlackRatio": round(non_black_pixels / n, 4),
        "distinctColorBuckets": len(distinct_quantized),
        "rgbStdDev": round(stddev, 2),
        "biomeGreenPixels": green_pixels,
        "biomeBluePixels": blue_pixels,
    }


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def is_allowed_url(url: str) -> bool:
    if url.startswith(("data:", "blob:", "about:")):
        return True
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def wait_for_http(url: str, timeout: float) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            time.sleep(0.25)
    raise TimeoutError(f"Server did not become ready at {url} within {timeout}s")


def cdp_eval(cdp: CdpWebSocket, expr: str):
    res = cdp.call(
        "Runtime.evaluate",
        {"expression": expr, "returnByValue": True, "awaitPromise": True},
    )
    if "exceptionDetails" in res:
        raise RuntimeError(f"Runtime.evaluate exception: {res['exceptionDetails']}")
    return res.get("result", {}).get("value")


def launch_chrome(user_data_dir: str):
    xdg_rt = os.path.join(user_data_dir, "xdg_runtime")
    os.makedirs(xdg_rt, mode=0o700, exist_ok=True)
    env = os.environ.copy()
    env["XDG_RUNTIME_DIR"] = xdg_rt
    cmd = [
        "flatpak",
        "run",
        "com.google.Chrome",
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--remote-debugging-port=0",
        f"--user-data-dir={user_data_dir}",
        "about:blank",
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        env=env,
    )
    deadline = time.monotonic() + 25.0
    ws_browser_url = None
    chrome_lines = []
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(
                    f"Flatpak Chrome exited early ({proc.returncode}): {''.join(chrome_lines)}"
                )
            time.sleep(0.05)
            continue
        chrome_lines.append(line)
        m = re.search(r"DevTools listening on (ws://127\.0\.0\.1:\d+/\S+)", line)
        if m:
            ws_browser_url = m.group(1)
            break
    if not ws_browser_url:
        proc.terminate()
        raise TimeoutError(
            f"Did not observe DevTools URL from Chrome: {''.join(chrome_lines)}"
        )

    def _drain_stdout():
        try:
            for _ in proc.stdout:
                pass
        except Exception:
            pass

    import threading
    threading.Thread(target=_drain_stdout, daemon=True).start()

    parsed = urllib.parse.urlparse(ws_browser_url)
    cdp_http_base = f"http://{parsed.hostname}:{parsed.port}"
    with urllib.request.urlopen(f"{cdp_http_base}/json/list", timeout=5.0) as resp:
        targets = json.loads(resp.read().decode("utf-8"))
    page_ws = None
    for t in targets:
        if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
            page_ws = t["webSocketDebuggerUrl"]
            break
    if not page_ws:
        req = urllib.request.Request(f"{cdp_http_base}/json/new?about:blank", method="PUT")
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            created = json.loads(resp.read().decode("utf-8"))
            page_ws = created["webSocketDebuggerUrl"]
    return proc, page_ws


def start_server(out_dir: str, port: int, base_path: str | None = None, read_only: bool = False) -> subprocess.Popen:
    release_bin = os.path.join(WORKSPACE_DIR, "target", "release", "kryeit_mapper")
    if os.path.isfile(release_bin) and os.access(release_bin, os.X_OK):
        cmd = [release_bin]
    else:
        cmd = ["cargo", "run", "--offline", "--release", "--"]

    cmd.extend([
        "pack-and-serve",
        "--out",
        out_dir,
        "--bind",
        f"127.0.0.1:{port}",
        "--regions",
        "r.-1.0,r.0.0",
    ])
    if base_path:
        cmd.extend(["--base-path", base_path])
    if read_only:
        cmd.append("--read-only")
    return subprocess.Popen(
        cmd,
        cwd=WORKSPACE_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def start_serve_only(out_dir: str, port: int, base_path: str | None = None, read_only: bool = False) -> subprocess.Popen:
    release_bin = os.path.join(WORKSPACE_DIR, "target", "release", "kryeit_mapper")
    if os.path.isfile(release_bin) and os.access(release_bin, os.X_OK):
        cmd = [release_bin]
    else:
        cmd = ["cargo", "run", "--offline", "--release", "--"]

    cmd.extend([
        "serve",
        "--out",
        out_dir,
        "--bind",
        f"127.0.0.1:{port}",
        "--regions",
        "r.-1.0,r.0.0",
    ])
    if base_path:
        cmd.extend(["--base-path", base_path])
    if read_only:
        cmd.append("--read-only")
    return subprocess.Popen(
        cmd,
        cwd=WORKSPACE_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def drain_cdp_events(cdp: CdpWebSocket, state: dict):
    while cdp.events:
        ev = cdp.events.pop(0)
        method = ev.get("method")
        params = ev.get("params", {})

        if method == "Runtime.exceptionThrown":
            details = params.get("exceptionDetails", {})
            state["js_exceptions"].append(
                details.get("text")
                or details.get("exception", {}).get("description")
                or str(details)
            )
        elif method == "Runtime.consoleAPICalled":
            if params.get("type") == "error":
                args_txt = " ".join(
                    str(a.get("value", a.get("description", "")))
                    for a in params.get("args", [])
                )
                state["console_errors"].append(args_txt)
        elif method == "Log.entryAdded":
            entry = params.get("entry", {})
            if entry.get("level") == "error":
                state["log_errors"].append(
                    f"[{entry.get('source', 'log')}] {entry.get('text', '')}"
                )
        elif method == "Network.requestWillBeSent":
            req = params.get("request", {})
            url = req.get("url", "")
            state["total_requests"] += 1
            state["request_ids"][params.get("requestId")] = url
            state.setdefault("requested_urls", []).append(url)
            if url and not is_allowed_url(url):
                state["external_urls"].append(url)
        elif method == "Network.responseReceived":
            resp = params.get("response", {})
            status = resp.get("status", 0)
            url = resp.get("url", "")
            if status >= 400:
                state["http_errors"].append({"status": status, "url": url})
        elif method == "Network.loadingFailed":
            if not params.get("canceled", False):
                req_id = params.get("requestId")
                url = state["request_ids"].get(req_id, "")
                # Ignore SSE stream error only if triggered during shutdown
                if not state.get("shutting_down"):
                    state["network_failures"].append(
                        {"url": url, "errorText": params.get("errorText", "")}
                    )


def verify_preview_subpath(out_dir: str, preview_port: int, cdp: CdpWebSocket, timeout: int) -> dict:
    """Verify /preview subpath hosting, read-only capability gating, fly-in tour,
    experimental toggle, and privacy-respecting telemetry beacon -> /metrics."""
    preview_srv = None
    failures = []
    try:
        preview_srv = start_serve_only(out_dir, preview_port, base_path="/preview", read_only=True)
        origin = f"http://127.0.0.1:{preview_port}"
        wait_for_http(f"{origin}/preview/api/regions", timeout=min(30.0, float(timeout)))

        # 1. Verify query-preserving 301 on /preview -> /preview/
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(NoRedirect())
        for src, expected_loc in [("/preview", "/preview/"), ("/preview?preview=1", "/preview/?preview=1")]:
            try:
                opener.open(f"{origin}{src}", timeout=5.0)
                failures.append(f"Expected 301 redirect for {src}, got 200")
            except urllib.error.HTTPError as err:
                if err.code != 301:
                    failures.append(f"Expected 301 for {src}, got {err.code}")
                elif err.headers.get("Location") != expected_loc:
                    failures.append(f"Expected Location {expected_loc!r} for {src}, got {err.headers.get('Location')!r}")

        cdp.pump_events(0.05)
        cdp.events.clear()

        net_state = {
            "js_exceptions": [],
            "console_errors": [],
            "log_errors": [],
            "external_urls": [],
            "http_errors": [],
            "network_failures": [],
            "total_requests": 0,
            "request_ids": {},
            "requested_urls": [],
            "shutting_down": False,
        }

        cdp.call("Page.navigate", {"url": f"{origin}/preview/"})

        deadline = time.monotonic() + timeout
        dbg = None
        while time.monotonic() < deadline:
            cdp.pump_events(0.15)
            drain_cdp_events(cdp, net_state)
            dbg = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__ || null")
            if isinstance(dbg, dict) and dbg.get("assetWorkerReady") and dbg.get("sseConnected") and (dbg.get("tour") or {}).get("state") == "playing":
                break
            time.sleep(0.2)

        if not isinstance(dbg, dict):
            failures.append("Preview /preview/ did not populate __SPECTRUM_DEBUG__")
            return {"passed": False, "failures": failures}

        # Check all local HTTP requests stayed under /preview/
        stray_root_reqs = []
        for u in net_state["requested_urls"]:
            p = urllib.parse.urlparse(u)
            if p.scheme in ("http", "https") and p.path and not p.path.startswith("/preview/"):
                stray_root_reqs.append(u)
        if stray_root_reqs:
            failures.append(f"Root-absolute requests escaped /preview/: {stray_root_reqs}")

        # Verify read_only capability hides #btnRepack
        repack_hidden = cdp_eval(cdp, """(() => {
          window.KryeitMapUI.emit('ui:openMenu', { pageId: 'spectrum-pipeline' });
          const b = document.getElementById('btnRepack');
          const hidden = !b || b.hidden || b.disabled || getComputedStyle(b).display === 'none';
          window.KryeitMapUI.emit('ui:closeMenu', {});
          return { caps: window.__SPECTRUM_APP__.config?.capabilities, hidden };
        })()""")
        if not (repack_hidden and repack_hidden.get("caps", {}).get("repack") is False and repack_hidden.get("hidden") is True):
            failures.append(f"Read-only #btnRepack gating failed: {repack_hidden}")

        # Verify tour auto-start, interpolation, and URL hash suppression
        t0_cam = cdp_eval(cdp, "window.__SPECTRUM_APP__.adapter.getCamera()")
        time.sleep(0.35)
        t1_cam = cdp_eval(cdp, "window.__SPECTRUM_APP__.adapter.getCamera()")
        tour_status = cdp_eval(cdp, "window.__PREVIEW_TOUR__?.getStatus()")
        hash_during_play = cdp_eval(cdp, "window.location.hash")

        if not tour_status or tour_status.get("state") != "playing" or not tour_status.get("hudVisible"):
            failures.append(f"Preview tour did not auto-start: {tour_status}")
        if tour_status and tour_status.get("shotCount") != 6:
            failures.append(f"Expected 6 tour shots, got {tour_status.get('shotCount')}")
        if hash_during_play != "":
            failures.append(f"URL hash was not suppressed during tour playback: {hash_during_play!r}")
        if math.hypot(t1_cam["x"] - t0_cam["x"], t1_cam["z"] - t0_cam["z"]) < 1.0 and abs(t1_cam["distance"] - t0_cam["distance"]) < 1.0:
            failures.append(f"Camera did not animate during tour playback: {t0_cam} -> {t1_cam}")

        # Test Pause keeps hash suppressed, Next advances to Saltsville South Windmill
        saltsville_check = cdp_eval(cdp, """(async () => {
          document.querySelector('[data-tour-action="toggle"]').click();
          const paused = window.__PREVIEW_TOUR__.getStatus();
          for (let i = 0; i < 5; i++) {
            document.querySelector('[data-tour-action="next"]').click();
          }
          await new Promise(r => setTimeout(r, 220));
          const finalShot = window.__PREVIEW_TOUR__.getStatus();
          const cam = window.__SPECTRUM_APP__.adapter.getCamera();
          const title = document.querySelector('[data-tour-role="title"]')?.textContent || '';
          return { paused, finalShot, cam, title, hash: window.location.hash };
        })()""")
        if saltsville_check["paused"]["state"] != "paused" or not saltsville_check["paused"]["suppressingHash"]:
            failures.append(f"Pause state/suppression unexpected: {saltsville_check['paused']}")
        if saltsville_check["finalShot"]["shotId"] != "saltsville_windmill":
            failures.append(f"Expected saltsville_windmill as 6th shot, got {saltsville_check['finalShot']}")
        scam = saltsville_check["cam"]
        if abs(scam["x"] - 14994) > 2 or abs(scam["y"] - 202) > 2 or abs(scam["z"] - 10153) > 2:
            failures.append(f"Saltsville windmill target mismatch: {scam}")
        if saltsville_check["hash"] != "":
            failures.append(f"URL hash leaked while stepping paused tour: {saltsville_check['hash']!r}")

        # Test Experimental toggle ON -> OFF -> ON
        exp_check = cdp_eval(cdp, """(() => {
          const btn = document.querySelector('[data-tour-action="experimental"]');
          const init = window.__SPECTRUM_APP__.renderer.bodiesEnabled;
          btn.click();
          const afterOff = window.__SPECTRUM_APP__.renderer.bodiesEnabled;
          const settingOff = window.KryeitMapUI.getSetting('experimental', 'trainsAndAeronautics');
          btn.click();
          const afterOn = window.__SPECTRUM_APP__.renderer.bodiesEnabled;
          const settingOn = window.KryeitMapUI.getSetting('experimental', 'trainsAndAeronautics');
          return { init, afterOff, settingOff, afterOn, settingOn };
        })()""")
        if not (exp_check["init"] is True and exp_check["afterOff"] is False and exp_check["settingOff"] is False and exp_check["afterOn"] is True and exp_check["settingOn"] is True):
            failures.append(f"Experimental toggle failed: {exp_check}")

        # Test manual wheel navigation yields tour & resumes URL hash sync, plus Replay & Exit
        nav_check = cdp_eval(cdp, """(async () => {
          await window.__PREVIEW_TOUR__.replay();
          await new Promise(r => setTimeout(r, 80));
          const whileReplay = window.__PREVIEW_TOUR__.getStatus();
          document.getElementById('cv').dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
          const t0 = performance.now();
          while (!window.location.hash.startsWith('#world:') && performance.now() - t0 < 1500) {
            await new Promise(r => setTimeout(r, 50));
          }
          const afterWheel = window.__PREVIEW_TOUR__.getStatus();
          const hashAfterWheel = window.location.hash;
          document.querySelector('[data-ext-item-id="kryeit.replay-tour"]').click();
          await new Promise(r => setTimeout(r, 80));
          const afterControlBarReplay = window.__PREVIEW_TOUR__.getStatus();
          document.querySelector('[data-tour-action="exit"]').click();
          const afterExit = window.__PREVIEW_TOUR__.getStatus();
          return { whileReplay, afterWheel, hashAfterWheel, afterControlBarReplay, afterExit };
        })()""")
        if nav_check["whileReplay"]["state"] != "playing":
            failures.append(f"Replay button failed: {nav_check['whileReplay']}")
        if nav_check["afterWheel"]["state"] != "paused" or nav_check["afterWheel"]["suppressingHash"] is not False:
            failures.append(f"Wheel input did not pause/un-suppress tour: {nav_check['afterWheel']}")
        if not nav_check["hashAfterWheel"].startswith("#world:"):
            failures.append(f"URL hash sync did not resume after manual navigation: {nav_check['hashAfterWheel']!r}")
        if nav_check["afterControlBarReplay"]["state"] != "playing":
            failures.append(f"Control bar Replay Tour failed: {nav_check['afterControlBarReplay']}")
        if nav_check["afterExit"]["state"] != "idle" or nav_check["afterExit"]["hudVisible"]:
            failures.append(f"Exit button failed: {nav_check['afterExit']}")

        # Test Privacy-Respecting Analytics Beacon -> /metrics
        telemetry_check = cdp_eval(cdp, """(async () => {
          const a = window.__SPECTRUM_APP__.analytics;
          const statusBefore = a.getStatus();
          const built = a.buildPayload();
          // Re-inject a sample so flush has latency samples too
          a.recordTileSample({ loadMs: 12.5, decodeMs: 3.4 });
          const flushed = a.flush(false);
          await new Promise(r => setTimeout(r, 250));
          const statusAfter = a.getStatus();

          // Test opt-out via settings (leave false across reload so unload emits zero beacons)
          window.KryeitMapUI.setSetting('privacy', 'analyticsEnabled', false);
          const allowedOptOut = a.isTelemetryAllowed();
          const flushedOptOut = a.flush(false);

          return {
            statusBefore,
            payloadBytes: new TextEncoder().encode(built.json).length,
            payload: built.payload,
            cookies: document.cookie,
            flushed,
            statusAfter,
            allowedOptOut,
            flushedOptOut,
          };
        })()""")
        if telemetry_check["cookies"] != "":
            failures.append(f"Cookies present in preview: {telemetry_check['cookies']!r}")
        if telemetry_check["payloadBytes"] > 4096:
            failures.append(f"Telemetry payload > 4096 bytes: {telemetry_check['payloadBytes']}")
        if not telemetry_check["flushed"] or telemetry_check["allowedOptOut"] is not False or telemetry_check["flushedOptOut"] is not False:
            failures.append(f"Telemetry opt-out / flush behavior failed: {telemetry_check}")
        if telemetry_check["payload"].get("vramBytes", 0) <= 0:
            failures.append(f"Expected vramBytes > 0, got {telemetry_check['payload']}")

        def sum_beacons(body: str) -> int:
            return sum(int(x) for x in re.findall(r'^kryeit_mapper_client_beacons_total\{[^}]*\}\s+(\d+)', body, re.M))

        with urllib.request.urlopen(f"{origin}/metrics", timeout=5.0) as resp:
            metrics_body = resp.read().decode("utf-8")
        if "kryeit_mapper_client_beacons_total{" not in metrics_body:
            failures.append("Prometheus /metrics missing kryeit_mapper_client_beacons_total after beacon")
        beacons_after_flush = sum_beacons(metrics_body)
        if beacons_after_flush < 1:
            failures.append(f"Expected client beacon count >= 1 in /metrics, got: {beacons_after_flush}")

        # Verify DNT=1 overrides analyticsEnabled=true on fresh load
        dnt_script_id = cdp.call("Page.addScriptToEvaluateOnNewDocument", {
            "source": "Object.defineProperty(navigator, 'doNotTrack', { get: () => '1', configurable: true });"
        }).get("identifier")
        cdp.call("Page.reload", {"ignoreCache": True})
        dnt_deadline = time.monotonic() + 20.0
        dnt_status = None
        while time.monotonic() < dnt_deadline:
            cdp.pump_events(0.1)
            drain_cdp_events(cdp, net_state)
            dnt_status = cdp_eval(cdp, "window.__SPECTRUM_APP__?.analytics?.getStatus?.() || null")
            if isinstance(dnt_status, dict) and window_ready_check(cdp):
                break
            time.sleep(0.15)
        dnt_check = cdp_eval(cdp, """(() => {
          const a = window.__SPECTRUM_APP__.analytics;
          window.KryeitMapUI.setSetting('privacy', 'analyticsEnabled', true);
          window.KryeitMapUI.emit('ui:openMenu', { pageId: 'settings' });
          const sw = document.querySelector('[data-setting-key="privacy.analyticsEnabled"]');
          const notice = document.querySelector('[data-setting-notice="privacy.analyticsEnabled"]')?.textContent || '';
          const flushed = a.flush(false);
          return {
            allowed: a.isTelemetryAllowed(),
            dntOrGpc: a.getStatus().dntOrGpc,
            switchDisabled: sw ? sw.disabled : null,
            notice,
            flushed,
          };
        })()""")
        if dnt_script_id:
            cdp.call("Page.removeScriptToEvaluateOnNewDocument", {"identifier": dnt_script_id})
        if dnt_check["allowed"] is not False or dnt_check["dntOrGpc"] is not True or dnt_check["flushed"] is not False or dnt_check["switchDisabled"] is not True:
            failures.append(f"DNT override verification failed: {dnt_check}")

        with urllib.request.urlopen(f"{origin}/metrics", timeout=5.0) as resp:
            metrics_after_dnt = resp.read().decode("utf-8")
        beacons_after_dnt = sum_beacons(metrics_after_dnt)
        if beacons_after_dnt != beacons_after_flush:
            failures.append(f"Expected zero additional beacons under opt-out/DNT ({beacons_after_flush} -> {beacons_after_dnt})")

        net_state["shutting_down"] = True
        cdp.pump_events(0.15)
        drain_cdp_events(cdp, net_state)
        if net_state["js_exceptions"]:
            failures.append(f"/preview/ JS exceptions: {net_state['js_exceptions']}")
        if net_state["console_errors"]:
            failures.append(f"/preview/ console errors: {net_state['console_errors']}")
        if net_state["log_errors"]:
            failures.append(f"/preview/ log errors: {net_state['log_errors']}")
        if net_state["http_errors"]:
            failures.append(f"/preview/ HTTP 4xx/5xx errors: {net_state['http_errors']}")
        if net_state["external_urls"]:
            failures.append(f"/preview/ external URLs: {net_state['external_urls']}")
        if net_state["network_failures"]:
            failures.append(f"/preview/ network failures: {net_state['network_failures']}")

        return {
            "passed": len(failures) == 0,
            "failures": failures,
            "tourFinalShot": saltsville_check["finalShot"],
            "experimentalToggle": exp_check,
            "telemetry": telemetry_check,
            "dntOverride": dnt_check,
            "httpErrorCount": len(net_state["http_errors"]),
            "totalRequests": net_state["total_requests"],
        }
    finally:
        if preview_srv is not None and preview_srv.poll() is None:
            preview_srv.terminate()
            try:
                preview_srv.wait(timeout=5)
            except subprocess.TimeoutExpired:
                preview_srv.kill()


def window_ready_check(cdp: CdpWebSocket) -> bool:
    return bool(cdp_eval(cdp, "Boolean(window.__SPECTRUM_DEBUG__ && window.KryeitMapUI)"))


def run_verification(port: int, timeout: int) -> tuple[bool, dict]:
    server_proc = None
    chrome_proc = None
    cdp = None
    failures = []

    with (
        tempfile.TemporaryDirectory(prefix="spectrum_out_") as tmp_out,
        tempfile.TemporaryDirectory(prefix="spectrum_chrome_") as tmp_chrome,
    ):
        try:
            t_start = time.monotonic()
            server_proc = start_server(tmp_out, port)
            base_url = f"http://127.0.0.1:{port}"
            wait_for_http(f"{base_url}/api/regions", timeout=min(45.0, float(timeout)))

            chrome_proc, page_ws = launch_chrome(tmp_chrome)
            cdp = CdpWebSocket(page_ws, timeout=30.0)

            cdp.call("Page.enable")
            cdp.call("Runtime.enable")
            cdp.call("Log.enable")
            cdp.call("Network.enable")
            cdp.call("Performance.enable")
            cdp.call(
                "Emulation.setDeviceMetricsOverride",
                {"width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": False},
            )

            longtask_hook = """
            (() => {
              window.__LONGTASK_LOG__ = [];
              window.__LONGTASK_PHASE_START__ = 0;
              if (typeof PerformanceObserver !== 'undefined') {
                try {
                  const obs = new PerformanceObserver((list) => {
                    for (const entry of list.getEntries()) {
                      window.__LONGTASK_LOG__.push({
                        name: entry.name || 'self',
                        startTime: entry.startTime,
                        duration: entry.duration,
                      });
                    }
                  });
                  obs.observe({ type: 'longtask', buffered: true });
                } catch (_e) {}
              }
            })();
            """
            cdp.call("Page.addScriptToEvaluateOnNewDocument", {"source": longtask_hook})

            net_state = {
                "js_exceptions": [],
                "console_errors": [],
                "log_errors": [],
                "external_urls": [],
                "http_errors": [],
                "network_failures": [],
                "total_requests": 0,
                "request_ids": {},
                "shutting_down": False,
            }

            cdp.call("Page.navigate", {"url": f"{base_url}/"})

            # Wait until __SPECTRUM_DEBUG__ meets all initial render criteria
            deadline = time.monotonic() + timeout
            debug = None
            while time.monotonic() < deadline:
                cdp.pump_events(0.15)
                drain_cdp_events(cdp, net_state)
                debug = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__ || null")
                if isinstance(debug, dict):
                    ast = debug.get("assetStats") or {}
                    ready = (
                        debug.get("regionsReady", 0) >= 2
                        and debug.get("fineCellsReady", 0) > 0
                        and debug.get("quadCount", 0) > 1000
                        and debug.get("assetWorkerReady") is True
                        and ast.get("texturesLoaded", 0) > 10
                        and ast.get("copycats", 0) > 0
                        and debug.get("markerCount") == 87
                        and debug.get("borderLoaded") is True
                        and debug.get("visiblePins", 0) > 0
                        and debug.get("sseConnected") is True
                    )
                    if ready:
                        break
                time.sleep(0.25)

            if not isinstance(debug, dict):
                raise TimeoutError("window.__SPECTRUM_DEBUG__ never populated")

            # Let one or two frames render cleanly before taking screenshot
            time.sleep(0.4)
            cdp.pump_events(0.1)
            drain_cdp_events(cdp, net_state)
            debug = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__")
            three_typeof = cdp_eval(cdp, "typeof window.THREE")

            # Screenshot & pixel verification
            shot = cdp.call("Page.captureScreenshot", {"format": "png"})
            png_bytes = base64.b64decode(shot["data"])
            pixel_stats = analyze_screenshot_pixels(png_bytes)

            # Run synthetic WebGL2 worker tests for waterlogged blocks, transparency, glass culling, and Create CTM
            synthetic_js = """
            (async () => {
              const r = window.__SPECTRUM_APP__.renderer;
              const results = {};

              // 1. Baseline 5x2x5 pure water pool over stone seabed (interior x=4..6, z=4..6 surrounded by water)
              const makePool = (replacements) => {
                const blocks = [];
                const repMap = new Map(replacements.map(([x,y,z,k]) => [`${x},${y},${z}`, k]));
                for (let x = 3; x <= 7; x++) {
                  for (let z = 3; z <= 7; z++) {
                    blocks.push([x, 3, z, 'minecraft:stone']);
                    for (let y = 4; y <= 5; y++) {
                      const key = repMap.get(`${x},${y},${z}`) || 'minecraft:water,level=0';
                      blocks.push([x, y, z, key]);
                    }
                  }
                }
                return blocks;
              };

              results.purePool = await r.runSyntheticMeshTest(makePool([]), true);
              results.submergedSeagrass = await r.runSyntheticMeshTest(makePool([
                [5, 4, 5, 'minecraft:seagrass'],
              ]), true);
              results.submergedMixedWaterlogged = await r.runSyntheticMeshTest(makePool([
                [4, 4, 5, 'minecraft:tall_seagrass,half=lower'],
                [5, 4, 5, 'minecraft:kelp_plant'],
                [6, 4, 5, 'minecraft:oak_slab,type=bottom,waterlogged=true'],
                [5, 4, 4, 'minecraft:oak_stairs,facing=north,half=bottom,shape=straight,waterlogged=true'],
                [5, 4, 6, 'minecraft:oak_fence,east=false,north=false,south=false,waterlogged=true,west=false'],
                [4, 4, 4, 'farmersdelight:rice,age=2,supporting=false'],
                [6, 4, 6, 'minecraft:oak_leaves,distance=1,persistent=true,waterlogged=true'],
              ]), true);
              results.surfaceKelp = await r.runSyntheticMeshTest(makePool([
                [5, 4, 5, 'minecraft:kelp_plant'],
                [5, 5, 5, 'minecraft:kelp,age=10'],
              ]), true);
              results.surfaceWaterloggedSlab = await r.runSyntheticMeshTest(makePool([
                [5, 5, 5, 'minecraft:oak_slab,type=bottom,waterlogged=true'],
              ]), true);
              results.nonWaterloggedSlabInWater = await r.runSyntheticMeshTest(makePool([
                [5, 4, 5, 'minecraft:oak_slab,type=bottom,waterlogged=false'],
              ]), true);

              // 2. Transparency & glass-to-glass face culling
              results.glassSingle = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:glass']], true);
              results.glassPair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:glass'], [6, 5, 5, 'minecraft:glass']], true);
              results.stainedGlassSingle = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:white_stained_glass']], true);
              results.stainedGlassPair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:white_stained_glass'], [6, 5, 5, 'minecraft:white_stained_glass']], true);
              results.stainedGlassMixedColors = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:white_stained_glass'], [6, 5, 5, 'minecraft:blue_stained_glass']], true);
              results.icePair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:ice'], [6, 5, 5, 'minecraft:ice']], true);
              results.tintedGlassPair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:tinted_glass'], [6, 5, 5, 'minecraft:tinted_glass']], true);
              results.slimePair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:slime_block'], [6, 5, 5, 'minecraft:slime_block']], true);
              results.honeyPair = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:honey_block'], [6, 5, 5, 'minecraft:honey_block']], true);
              results.leavesSingle = await r.runSyntheticMeshTest([[5, 5, 5, 'minecraft:oak_leaves,distance=1,persistent=true,waterlogged=false']], true);

              // 3. Create Connected Textures (item_vault 3x3x3, fluid_tank 2x2x2, brass_casing, andesite_casing, framed_glass)
              const vault3 = [];
              for (let x = 4; x <= 6; x++) for (let y = 4; y <= 6; y++) for (let z = 4; z <= 6; z++) {
                vault3.push([x, y, z, 'create:item_vault,axis=z,large=true']);
              }
              results.vaultOff = await r.runSyntheticMeshTest(vault3, false);
              results.vaultOn = await r.runSyntheticMeshTest(vault3, true);

              const tank2 = [];
              for (let x = 4; x <= 5; x++) for (let z = 4; z <= 5; z++) {
                tank2.push([x, 4, z, 'create:fluid_tank,bottom=true,shape=plain,top=false']);
                tank2.push([x, 5, z, 'create:fluid_tank,bottom=false,shape=plain,top=true']);
              }
              results.tankOff = await r.runSyntheticMeshTest(tank2, false);
              results.tankOn = await r.runSyntheticMeshTest(tank2, true);

              const brass2 = [[4,4,4,'create:brass_casing'],[5,4,4,'create:brass_casing'],[4,5,4,'create:brass_casing'],[5,5,4,'create:brass_casing']];
              results.brassOff = await r.runSyntheticMeshTest(brass2, false);
              results.brassOn = await r.runSyntheticMeshTest(brass2, true);

              const fglass2 = [[4,4,4,'create:framed_glass'],[5,4,4,'create:framed_glass'],[4,5,4,'create:framed_glass'],[5,5,4,'create:framed_glass']];
              results.framedGlassSingle = await r.runSyntheticMeshTest([[4,4,4,'create:framed_glass']], true);
              results.framedGlassOff = await r.runSyntheticMeshTest(fglass2, false);
              results.framedGlassOn = await r.runSyntheticMeshTest(fglass2, true);

              return results;
            })()
            """
            synthetic_results = cdp_eval(cdp, synthetic_js)

            # Validate all synthetic waterlogged, transparency, and CTM invariants
            def check_synth():
                sr = synthetic_results
                if not isinstance(sr, dict):
                    failures.append("Synthetic mesh test suite did not return a dict")
                    return

                # A. Waterlogged / underwater plant checks
                pp = sr["purePool"]
                # Pure 5x2x5 pool on stone floor has 9 outer translucent faces:
                # E=2, W=2, S=2, N=2 (y=4 full water + y=5 surface-dropped water), U=1, D=0
                if pp["translucentQuads"] != 9 or pp["translucentFaces"][:6] != [2, 2, 1, 0, 2, 2]:
                    failures.append(f"purePool unexpected translucent faces: {pp['translucentFaces']} (total={pp['translucentQuads']})")

                for label in ("submergedSeagrass", "submergedMixedWaterlogged"):
                    res = sr[label]
                    if res["translucentQuads"] != 9 or res["translucentFaces"][:6] != [2, 2, 1, 0, 2, 2]:
                        failures.append(
                            f"{label} emitted spurious internal water faces! got translucentFaces={res['translucentFaces']} total={res['translucentQuads']} (expected [2,2,1,0,2,2] total=9)"
                        )
                    if res["opaqueQuads"] <= pp["opaqueQuads"]:
                        failures.append(f"{label} missing submerged plant/block geometry (opaqueQuads={res['opaqueQuads']} <= purePool={pp['opaqueQuads']})")

                # Surface kelp & waterlogged slab: ZERO extra side walls (E=2,W=2,D=0,S=2,N=2) AND top water surface present (U >= 2)
                for label in ("surfaceKelp", "surfaceWaterloggedSlab"):
                    res = sr[label]
                    tf = res["translucentFaces"]
                    if [tf[0], tf[1], tf[3], tf[4], tf[5]] != [2, 2, 0, 2, 2] or tf[2] < 2:
                        failures.append(
                            f"{label} bad water surface / side walls: translucentFaces={tf} (expected sides=[2,2,0,2,2] and top>=2)"
                        )

                # Non-waterlogged slab in water MUST NOT be treated as water-occupied (water emits faces around it)
                nw = sr["nonWaterloggedSlabInWater"]
                if nw["translucentQuads"] <= pp["translucentQuads"]:
                    failures.append(f"nonWaterloggedSlabInWater should emit water boundary faces (got {nw['translucentQuads']} vs purePool {pp['translucentQuads']})")

                # B. Transparency & glass-to-glass face culling
                # 1x1x1 glass = 6 faces; 2x1x1 glass greedy-merged with internal faces culled = 6 faces (NOT 8+!)
                if sr["glassSingle"]["opaqueQuads"] != 6 or sr["glassSingle"]["translucentQuads"] != 0:
                    failures.append(f"glassSingle bad pass/count: {sr['glassSingle']}")
                if sr["glassPair"]["opaqueQuads"] != 6 or sr["glassPair"]["translucentQuads"] != 0:
                    failures.append(f"glassPair did not cull internal glass-to-glass faces: opaque={sr['glassPair']['opaqueQuads']}")

                # Stained glass, ice, tinted_glass, slime, honey MUST be in translucent pass and cull identical internal faces
                if sr["stainedGlassSingle"]["translucentQuads"] != 6 or sr["stainedGlassSingle"]["opaqueQuads"] != 0:
                    failures.append(f"stainedGlassSingle bad pass/count: {sr['stainedGlassSingle']}")
                if sr["stainedGlassPair"]["translucentQuads"] != 6:
                    failures.append(f"stainedGlassPair did not cull identical internal faces: translucent={sr['stainedGlassPair']['translucentQuads']}")
                if sr["stainedGlassMixedColors"]["translucentQuads"] <= sr["stainedGlassPair"]["translucentQuads"]:
                    failures.append(f"stainedGlassMixedColors should keep boundary face between different glass colors: {sr['stainedGlassMixedColors']['translucentQuads']}")
                if sr["icePair"]["translucentQuads"] != 6 or sr["icePair"]["opaqueQuads"] != 0:
                    failures.append(f"icePair failed translucent/cull check: {sr['icePair']}")
                if sr["tintedGlassPair"]["translucentQuads"] != 6 or sr["tintedGlassPair"]["opaqueQuads"] != 0:
                    failures.append(f"tintedGlassPair failed translucent/cull check: {sr['tintedGlassPair']}")
                if sr["slimePair"]["translucentQuads"] <= 0 or sr["honeyPair"]["translucentQuads"] <= 0:
                    failures.append(f"slime/honey failed translucent classification: slime={sr['slimePair']['translucentQuads']} honey={sr['honeyPair']['translucentQuads']}")
                if sr["leavesSingle"]["opaqueQuads"] != 6 or sr["leavesSingle"]["translucentQuads"] != 0:
                    failures.append(f"oak_leaves should be in cutout/opaque pass: {sr['leavesSingle']}")

                # C. Create Connected Textures (vault 3x3x3, fluid_tank 2x2x2, brass_casing, framed_glass)
                if sr["vaultOn"]["ctApplied"] != 27 or sr["vaultOff"]["ctApplied"] != 0:
                    failures.append(f"item_vault 3x3x3 CTM not applied: on={sr['vaultOn']['ctApplied']} off={sr['vaultOff']['ctApplied']}")
                if set(sr["vaultOn"]["opaqueMats"]) == set(sr["vaultOff"]["opaqueMats"]):
                    failures.append(f"item_vault 3x3x3 CTM did not select connected sub-tile materials: mats={sr['vaultOn']['opaqueMats']}")

                if sr["tankOn"]["ctApplied"] != 8 or set(sr["tankOn"]["opaqueMats"]) == set(sr["tankOff"]["opaqueMats"]):
                    failures.append(f"fluid_tank 2x2x2 CTM failed: applied={sr['tankOn']['ctApplied']} onMats={sr['tankOn']['opaqueMats']} offMats={sr['tankOff']['opaqueMats']}")

                if sr["brassOn"]["ctApplied"] != 4 or set(sr["brassOn"]["opaqueMats"]) == set(sr["brassOff"]["opaqueMats"]):
                    failures.append(f"brass_casing CTM failed: applied={sr['brassOn']['ctApplied']} onMats={sr['brassOn']['opaqueMats']} offMats={sr['brassOff']['opaqueMats']}")

                if sr["framedGlassOn"]["ctApplied"] != 4 or set(sr["framedGlassOn"]["opaqueMats"]) == set(sr["framedGlassOff"]["opaqueMats"]):
                    failures.append(f"framed_glass CTM failed: applied={sr['framedGlassOn']['ctApplied']} onMats={sr['framedGlassOn']['opaqueMats']} offMats={sr['framedGlassOff']['opaqueMats']}")
                # 2x2x1 framed_glass internal faces culled: E=2, W=2, U=2, D=2, S=4, N=4 (total <= 16; isolated without culling would be 24!)
                if sr["framedGlassOff"]["opaqueQuads"] != 6 or sr["framedGlassOn"]["opaqueQuads"] > 16:
                    failures.append(f"framed_glass did not cull internal faces: off={sr['framedGlassOff']['opaqueQuads']} on={sr['framedGlassOn']['opaqueQuads']}")

            check_synth()

            # Verify Connected Blocks setting toggle works cleanly via extensible BlueMap UI (default ON -> OFF -> ON)
            conn_toggle = cdp_eval(
                cdp,
                """(() => {
                  if (!window.KryeitMapUI || !window.__SPECTRUM_APP__) return null;
                  const init = window.__SPECTRUM_APP__.renderer.connectedTextures;
                  window.KryeitMapUI.setSetting('spectrum', 'connectedBlocks', false);
                  window.__SPECTRUM_APP__.syncDebug();
                  const afterOff = window.__SPECTRUM_DEBUG__.connectedTextures;
                  window.KryeitMapUI.setSetting('spectrum', 'connectedBlocks', true);
                  window.__SPECTRUM_APP__.syncDebug();
                  const afterOn = window.__SPECTRUM_DEBUG__.connectedTextures;
                  return { init, afterOff, afterOn };
                })()""",
            )
            if not (isinstance(conn_toggle, dict) and conn_toggle.get("init") is True and conn_toggle.get("afterOff") is False and conn_toggle.get("afterOn") is True):
                failures.append(f"Connected Blocks UI toggle failed: {conn_toggle}")

            # Record post-initial-load baseline before live SSE repack test
            cdp_eval(cdp, "window.__LONGTASK_PHASE_START__ = performance.now();")
            time.sleep(0.2)

            # Open Spectrum Pipeline slide-out menu page and trigger live real-time SSE update via #btnRepack
            btn_clicked = cdp_eval(
                cdp,
                """(() => {
                  if (window.KryeitMapUI) window.KryeitMapUI.emit('ui:openMenu', { pageId: 'spectrum-pipeline' });
                  const b = document.getElementById('btnRepack');
                  if (!b) return false;
                  b.click();
                  return true;
                })()""",
            )
            if not btn_clicked:
                failures.append("#btnRepack button not found in Spectrum Pipeline menu")

            repack_deadline = time.monotonic() + min(30.0, float(timeout))
            debug_after_sse = debug
            while time.monotonic() < repack_deadline:
                cdp.pump_events(0.15)
                drain_cdp_events(cdp, net_state)
                debug_after_sse = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__")
                if (
                    isinstance(debug_after_sse, dict)
                    and debug_after_sse.get("sseUpdateCount", 0) >= 1
                    and debug_after_sse.get("regionsReady", 0) >= 2
                    and debug_after_sse.get("quadCount", 0) > 1000
                ):
                    break
                time.sleep(0.2)

            # Wait briefly to capture any worker upload / re-mesh frames in longtask log
            time.sleep(1.2)
            cdp.pump_events(0.2)
            drain_cdp_events(cdp, net_state)
            debug_after_sse = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__")
            longtasks = cdp_eval(cdp, "window.__LONGTASK_LOG__ || []")
            phase_start = cdp_eval(cdp, "window.__LONGTASK_PHASE_START__ || 0")

            initial_longtasks = [
                lt for lt in longtasks if lt.get("startTime", 0) < phase_start
            ]
            post_ready_longtasks = [
                lt for lt in longtasks if lt.get("startTime", 0) >= phase_start
            ]
            initial_max_lt = max((lt["duration"] for lt in initial_longtasks), default=0.0)
            post_ready_max_lt = max((lt["duration"] for lt in post_ready_longtasks), default=0.0)
            post_ready_over_50 = [
                lt for lt in post_ready_longtasks if lt.get("duration", 0) > 50.0
            ]

            net_state["shutting_down"] = True

            # Verify /preview subpath, read-only capability gating, tour, experimental toggle & telemetry
            preview_report = verify_preview_subpath(tmp_out, port + 1, cdp, timeout)
            if not preview_report.get("passed"):
                failures.extend([f"[preview] {f}" for f in preview_report.get("failures", [])])

            # Evaluate all assertions
            ast = debug.get("assetStats") or {}
            if debug.get("regionsReady", 0) < 2:
                failures.append(f"regionsReady={debug.get('regionsReady')} < 2")
            if debug.get("fineCellsReady", 0) <= 0:
                failures.append(f"fineCellsReady={debug.get('fineCellsReady')} <= 0")
            if debug.get("quadCount", 0) <= 1000:
                failures.append(f"quadCount={debug.get('quadCount')} <= 1000")
            if debug.get("assetWorkerReady") is not True:
                failures.append("assetWorkerReady !== true")
            if ast.get("texturesLoaded", 0) <= 10:
                failures.append(f"texturesLoaded={ast.get('texturesLoaded')} <= 10")
            if ast.get("copycats", 0) <= 0:
                failures.append(f"assetStats.copycats={ast.get('copycats')} <= 0")
            if ast.get("statesResolved", 0) <= 0:
                failures.append(f"assetStats.statesResolved={ast.get('statesResolved')} <= 0")
            if debug.get("workerCount", 0) < 1:
                failures.append(f"workerCount={debug.get('workerCount')} < 1")
            if debug.get("markerCount") != 87:
                failures.append(f"markerCount={debug.get('markerCount')} != 87")
            if debug.get("borderLoaded") is not True:
                failures.append("borderLoaded !== true")
            if debug.get("visiblePins", 0) <= 0:
                failures.append(f"visiblePins={debug.get('visiblePins')} <= 0")
            if debug.get("sseConnected") is not True:
                failures.append("sseConnected !== true")
            if debug.get("threeJsUsed") is not False or three_typeof != "undefined":
                failures.append(
                    f"Three.js check failed: threeJsUsed={debug.get('threeJsUsed')}, typeof THREE={three_typeof}"
                )

            if net_state["js_exceptions"]:
                failures.append(f"Uncaught JS exceptions: {net_state['js_exceptions']}")
            if net_state["console_errors"]:
                failures.append(f"Console errors: {net_state['console_errors']}")
            if net_state["log_errors"]:
                failures.append(f"Browser/WebGL log errors: {net_state['log_errors']}")
            if net_state["http_errors"]:
                failures.append(f"HTTP 4xx/5xx errors: {net_state['http_errors']}")
            if net_state["external_urls"]:
                failures.append(f"External host requests: {net_state['external_urls']}")
            if net_state["network_failures"]:
                failures.append(f"Network failures: {net_state['network_failures']}")

            if pixel_stats["nonBlackRatio"] < 0.5:
                failures.append(f"Canvas appears mostly blank: {pixel_stats}")
            if pixel_stats["distinctColorBuckets"] < 40 or pixel_stats["rgbStdDev"] < 12.0:
                failures.append(f"Insufficient rendered terrain color variance: {pixel_stats}")
            if pixel_stats["biomeGreenPixels"] < 100:
                failures.append(f"Expected biome grass/foliage green pixels >= 100: {pixel_stats}")

            if not isinstance(debug_after_sse, dict) or debug_after_sse.get("sseUpdateCount", 0) < 1:
                failures.append(
                    f"Live SSE repack failed: sseUpdateCount={debug_after_sse.get('sseUpdateCount') if isinstance(debug_after_sse, dict) else None}"
                )
            if isinstance(debug_after_sse, dict) and debug_after_sse.get("quadCount", 0) <= 1000:
                failures.append(
                    f"Post-SSE quadCount too low: {debug_after_sse.get('quadCount')}"
                )
            if len(post_ready_over_50) > 0:
                failures.append(
                    f"Main-thread longtask > 50ms after initial load / during SSE repack: {post_ready_over_50}"
                )

            report = {
                "passed": len(failures) == 0,
                "elapsedSeconds": round(time.monotonic() - t_start, 2),
                "port": port,
                "initialDebug": debug,
                "postSseDebug": debug_after_sse,
                "syntheticTests": {
                    "purePoolTranslucent": synthetic_results.get("purePool", {}).get("translucentFaces"),
                    "submergedSeagrassTranslucent": synthetic_results.get("submergedSeagrass", {}).get("translucentFaces"),
                    "submergedMixedWaterloggedTranslucent": synthetic_results.get("submergedMixedWaterlogged", {}).get("translucentFaces"),
                    "surfaceKelpTranslucent": synthetic_results.get("surfaceKelp", {}).get("translucentFaces"),
                    "surfaceWaterloggedSlabTranslucent": synthetic_results.get("surfaceWaterloggedSlab", {}).get("translucentFaces"),
                    "glassPairOpaque": synthetic_results.get("glassPair", {}).get("opaqueQuads"),
                    "stainedGlassPairTranslucent": synthetic_results.get("stainedGlassPair", {}).get("translucentQuads"),
                    "icePairTranslucent": synthetic_results.get("icePair", {}).get("translucentQuads"),
                    "vaultCtApplied": synthetic_results.get("vaultOn", {}).get("ctApplied"),
                    "tankCtApplied": synthetic_results.get("tankOn", {}).get("ctApplied"),
                    "brassCtApplied": synthetic_results.get("brassOn", {}).get("ctApplied"),
                    "framedGlassCtApplied": synthetic_results.get("framedGlassOn", {}).get("ctApplied"),
                    "connectedToggle": conn_toggle,
                } if isinstance(synthetic_results, dict) else None,
                "threeJsTypeof": three_typeof,
                "pixelStats": pixel_stats,
                "network": {
                    "totalRequests": net_state["total_requests"],
                    "httpErrorCount": len(net_state["http_errors"]),
                    "externalUrlCount": len(net_state["external_urls"]),
                    "networkFailureCount": len(net_state["network_failures"]),
                },
                "errors": {
                    "jsExceptions": net_state["js_exceptions"],
                    "consoleErrors": net_state["console_errors"],
                    "logErrors": net_state["log_errors"],
                },
                "performance": {
                    "initialLongtaskCount": len(initial_longtasks),
                    "initialMaxLongtaskMs": round(initial_max_lt, 2),
                    "postReadyLongtaskCount": len(post_ready_longtasks),
                    "postReadyMaxLongtaskMs": round(post_ready_max_lt, 2),
                    "postReadyLongtasksOver50ms": len(post_ready_over_50),
                },
                "preview": preview_report,
                "failures": failures,
            }
            return len(failures) == 0, report

        finally:
            if cdp is not None:
                cdp.close()
            if chrome_proc is not None and chrome_proc.poll() is None:
                chrome_proc.terminate()
                try:
                    chrome_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    chrome_proc.kill()
            if server_proc is not None and server_proc.poll() is None:
                server_proc.terminate()
                try:
                    server_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server_proc.kill()


def main():
    parser = argparse.ArgumentParser(
        description="Verify Kryeit Spectrum WebGL2 viewer in headless Flatpak Chrome via CDP"
    )
    parser.add_argument("--port", type=int, default=18080, help="Local HTTP server port")
    parser.add_argument("--timeout", type=int, default=90, help="Timeout in seconds")
    args = parser.parse_args()

    try:
        passed, report = run_verification(args.port, args.timeout)
    except Exception as exc:
        print(json.dumps({"passed": False, "fatalError": str(exc)}, indent=2))
        sys.exit(1)

    print(json.dumps(report, indent=2))
    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
