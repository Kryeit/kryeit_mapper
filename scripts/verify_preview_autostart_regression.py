#!/usr/bin/env python3
"""
Deterministic regression test for the /preview tour auto-start race condition.

Reproduces the live production failure where a realistic (>250ms) `/preview/api/regions`
response causes `UrlHashSyncExtension` to write `#world:...` into `window.location.hash`
before `App.init()` evaluates `shouldAutoStartTour()`, silently preventing the fly-in
preview tour from auto-starting on `/preview/`.
"""

import http.client
import http.server
import json
import os
import re
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

WORKSPACE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

from verify_browser import CdpWebSocket, cdp_eval, wait_for_http


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def launch_chrome_headless(user_data_dir: str):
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
    )
    deadline = time.monotonic() + 25.0
    ws_browser_url = None
    lines = []
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(f"Chrome exited early ({proc.returncode}): {''.join(lines)}")
            time.sleep(0.05)
            continue
        lines.append(line)
        m = re.search(r"DevTools listening on (ws://127\.0\.0\.1:\d+/\S+)", line)
        if m:
            ws_browser_url = m.group(1)
            break
    if not ws_browser_url:
        proc.terminate()
        raise TimeoutError(f"No DevTools URL from Chrome: {''.join(lines)}")

    threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()
    parsed = urllib.parse.urlparse(ws_browser_url)
    base = f"http://{parsed.hostname}:{parsed.port}"
    with urllib.request.urlopen(f"{base}/json/list", timeout=5.0) as resp:
        targets = json.loads(resp.read().decode("utf-8"))
    page_ws = next((t["webSocketDebuggerUrl"] for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")), None)
    if not page_ws:
        req = urllib.request.Request(f"{base}/json/new?about:blank", method="PUT")
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            page_ws = json.loads(resp.read().decode("utf-8"))["webSocketDebuggerUrl"]
    return proc, page_ws


class DelayedRegionsProxy(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def make_proxy_handler(upstream_port: int, regions_delay_s: float):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self._forward("GET")

        def do_POST(self):
            self._forward("POST")

        def do_HEAD(self):
            self._forward("HEAD")

        def log_message(self, format, *args):
            pass

        def _forward(self, method):
            if self.path.split("?")[0] == "/preview/api/regions":
                time.sleep(regions_delay_s)
            cl = int(self.headers.get("Content-Length", "0") or "0")
            body = self.rfile.read(cl) if cl > 0 else None
            conn = http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=15)
            hdrs = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "connection")}
            conn.request(method, self.path, body=body, headers=hdrs)
            resp = conn.getresponse()
            if self.path.split("?")[0] == "/preview/api/events":
                self.send_response(resp.status)
                for k, v in resp.getheaders():
                    if k.lower() != "transfer-encoding":
                        self.send_header(k, v)
                self.end_headers()
                try:
                    while True:
                        chunk = resp.read1(4096) if hasattr(resp, "read1") else resp.read(128)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
                except Exception:
                    pass
                conn.close()
                return
            data = resp.read()
            self.send_response(resp.status)
            for k, v in resp.getheaders():
                if k.lower() not in ("transfer-encoding", "connection"):
                    self.send_header(k, v)
            self.send_header("Connection", "close")
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(data)
            conn.close()

    return Handler


def main() -> int:
    release_bin = os.path.join(WORKSPACE_DIR, "target", "release", "kryeit_mapper")
    bin_path = release_bin if os.path.isfile(release_bin) else os.path.join(WORKSPACE_DIR, "target", "debug", "kryeit_mapper")
    if not os.path.isfile(bin_path):
        raise RuntimeError("kryeit_mapper binary not built; run cargo build first")

    tmp = tempfile.mkdtemp(prefix="preview_autostart_reg_")
    out_dir = os.path.join(tmp, "out")
    chrome_dir = os.path.join(tmp, "chrome")
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(chrome_dir, exist_ok=True)

    # Create minimal synthetic packed region (-1, 0)
    with open(os.path.join(out_dir, "-1.0.kt1r"), "wb") as f:
        f.write(b"KT1r" + b"\x00" * 64)
    with open(os.path.join(out_dir, "-1.0.kt1f"), "wb") as f:
        f.write(b"KT1f" + b"\x00" * 64)
    with open(os.path.join(out_dir, "-1.0.kt1b"), "wb") as f:
        f.write(b"KT1b" + b"\x00" * 64)
    with open(os.path.join(out_dir, "regions_index.json"), "w") as f:
        json.dump([{
            "rx": -1, "rz": 0, "key": "r.-1.0",
            "chunks": 1024, "nonEmptyChunks": 1,
            "culledBlocks": 0, "keptBlocks": 1,
            "packMs": 1.0, "kt1rBytes": 68, "kt1fBytes": 68, "kt1bBytes": 68,
            "version": 1, "updatedAtMs": 1700000000000,
        }], f)

    backend_port = free_port()
    proxy_port = free_port()
    srv = subprocess.Popen([
        bin_path, "serve",
        "--out", out_dir,
        "--web-dir", os.path.join(WORKSPACE_DIR, "web"),
        "--bind", f"127.0.0.1:{backend_port}",
        "--base-path", "/preview",
        "--read-only",
        "--regions", "r.-1.0",
    ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    proxy = DelayedRegionsProxy(("127.0.0.1", proxy_port), make_proxy_handler(backend_port, regions_delay_s=0.6))
    proxy_thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    proxy_thread.start()

    chrome_proc = None
    cdp = None
    try:
        wait_for_http(f"http://127.0.0.1:{backend_port}/preview/api/config", timeout=15.0)
        chrome_proc, page_ws = launch_chrome_headless(chrome_dir)
        cdp = CdpWebSocket(page_ws, timeout=20.0)
        cdp.call("Page.enable")
        cdp.call("Runtime.enable")

        cdp.call("Page.navigate", {"url": f"http://127.0.0.1:{proxy_port}/preview/"})

        deadline = time.monotonic() + 15.0
        result = None
        while time.monotonic() < deadline:
            time.sleep(0.25)
            state = cdp_eval(cdp, """(() => {
              const app = window.__SPECTRUM_APP__;
              const tour = window.__PREVIEW_TOUR__;
              if (!app || !app.regions || !app.regions.length) return null;
              return {
                href: window.location.href,
                hash: window.location.hash,
                regions: app.regions.length,
                tour: tour ? tour.getStatus() : null,
              };
            })()""")
            if state:
                result = state
                break

        print(json.dumps(result, indent=2))
        if not result or not result.get("tour"):
            print("FAIL: preview tour missing after delayed /preview/api/regions load", file=sys.stderr)
            return 1
        tour = result["tour"]
        if tour.get("state") != "playing" or not tour.get("hudVisible") or tour.get("shotCount") != 6:
            print(f"FAIL: tour did not auto-start when /preview/api/regions was delayed 600ms: {result}", file=sys.stderr)
            return 1
        if result.get("hash") != "":
            print(f"FAIL: premature URL hash leaked during delayed /preview/api/regions load: {result['hash']!r}", file=sys.stderr)
            return 1
        print("PASS: preview tour auto-started cleanly despite 600ms /preview/api/regions delay")
        return 0
    finally:
        if cdp:
            cdp.close()
        if chrome_proc:
            chrome_proc.terminate()
            try:
                chrome_proc.wait(timeout=5)
            except Exception:
                chrome_proc.kill()
        proxy.shutdown()
        proxy.server_close()
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
