#!/usr/bin/env python3
"""
Comprehensive automated verification for Kryeit Spectrum:
  1. True Orthographic Top-Down Projection (Square / Flat-View button)
  2. Exact BlueMap 5.7 Desktop Controls Parity (Mouse + Keyboard + Free-Flight)
  3. Exact BlueMap 5.7 Mobile / Touch Controls Parity + Mobile Responsive Layout (390x844)

Pure-Python stdlib CDP WebSocket harness running headless Flatpak Google Chrome
against a dedicated local test server (default port 18086; never touches 8188).
"""

import argparse
import base64
import json
import math
import os
import sys
import tempfile
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

from verify_browser import (
    CdpWebSocket,
    analyze_screenshot_pixels,
    cdp_eval,
    drain_cdp_events,
    launch_chrome,
    start_server,
    wait_for_http,
)


def assert_true(cond, msg, failures):
    if not cond:
        failures.append(msg)
        print(f"  [FAIL] {msg}")
    else:
        print(f"  [PASS] {msg}")


def angle_diff_deg(a: float, b: float) -> float:
    d = (b - a + 180.0) % 360.0 - 180.0
    return d


def dispatch_mouse_drag(cdp: CdpWebSocket, x0: float, y0: float, x1: float, y1: float,
                        button: str = "left", modifiers: int = 0, steps: int = 8):
    btn_mask = {"left": 1, "right": 2, "middle": 4}.get(button, 1)
    cdp.call("Input.dispatchMouseEvent", {
        "type": "mousePressed",
        "x": x0,
        "y": y0,
        "button": button,
        "buttons": btn_mask,
        "clickCount": 1,
        "modifiers": modifiers,
    })
    for i in range(1, steps + 1):
        u = i / steps
        cdp.call("Input.dispatchMouseEvent", {
            "type": "mouseMoved",
            "x": x0 + (x1 - x0) * u,
            "y": y0 + (y1 - y0) * u,
            "button": button,
            "buttons": btn_mask,
            "modifiers": modifiers,
        })
        time.sleep(0.015)
    cdp.call("Input.dispatchMouseEvent", {
        "type": "mouseReleased",
        "x": x1,
        "y": y1,
        "button": button,
        "buttons": 0,
        "clickCount": 1,
        "modifiers": modifiers,
    })
    time.sleep(0.12)


def hold_key(cdp: CdpWebSocket, code: str, key: str, vk: int, modifiers: int = 0, duration: float = 0.22):
    if modifiers & 1:
        cdp.call("Input.dispatchKeyEvent", {
            "type": "rawKeyDown",
            "code": "AltLeft",
            "key": "Alt",
            "windowsVirtualKeyCode": 18,
            "modifiers": 1,
        })
    cdp.call("Input.dispatchKeyEvent", {
        "type": "rawKeyDown",
        "code": code,
        "key": key,
        "windowsVirtualKeyCode": vk,
        "modifiers": modifiers,
    })
    time.sleep(duration)
    cdp.call("Input.dispatchKeyEvent", {
        "type": "keyUp",
        "code": code,
        "key": key,
        "windowsVirtualKeyCode": vk,
        "modifiers": modifiers,
    })
    if modifiers & 1:
        cdp.call("Input.dispatchKeyEvent", {
            "type": "keyUp",
            "code": "AltLeft",
            "key": "Alt",
            "windowsVirtualKeyCode": 18,
            "modifiers": 0,
        })
    time.sleep(0.06)


def dispatch_touch_seq(cdp: CdpWebSocket, frames: list[list[dict]], step_s: float = 0.02):
    """
    frames: list of touch-point lists per step, each point dict has {id, x, y}.
    First frame sends touchStart, middle frames send touchMove, final sends touchEnd.
    """
    if not frames:
        return
    cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": frames[0]})
    time.sleep(step_s)
    for pts in frames[1:]:
        cdp.call("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": pts})
        time.sleep(step_s)
    cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    time.sleep(0.12)


def get_cam(cdp: CdpWebSocket) -> dict:
    return cdp_eval(cdp, """(() => {
      const r = window.__SPECTRUM_APP__.renderer;
      return {
        ...r.cam,
        flat: r.flat,
        ortho: Boolean(r.lastView && r.lastView.ortho),
      };
    })()""")


def reset_camera(cdp: CdpWebSocket, mode: str = "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48):
    cdp_eval(cdp, f"""(() => {{
      const a = window.__SPECTRUM_APP__.adapter;
      const r = window.__SPECTRUM_APP__.renderer;
      r.clearInertia();
      r.cancelAnim();
      a.setCameraMode({json.dumps(mode)});
      r.cam.x = {x}; r.cam.y = {y}; r.cam.z = {z};
      r.cam.dist = {dist}; r.cam.yaw = {yaw};
      if ({json.dumps(mode)} !== 'flat') r.cam.pitch = {pitch};
      r.moved();
      r.draw(performance.now());
    }})()""")
    time.sleep(0.08)


def run_suite(port: int, timeout: int) -> tuple[bool, dict]:
    server_proc = None
    chrome_proc = None
    cdp = None
    failures = []
    report = {}

    with (
        tempfile.TemporaryDirectory(prefix="spectrum_ctl_out_") as tmp_out,
        tempfile.TemporaryDirectory(prefix="spectrum_ctl_chrome_") as tmp_chrome,
    ):
        try:
            server_proc = start_server(tmp_out, port)
            base_url = f"http://127.0.0.1:{port}"
            wait_for_http(f"{base_url}/api/regions", timeout=min(45.0, float(timeout)))

            chrome_proc, page_ws = launch_chrome(tmp_chrome)
            cdp = CdpWebSocket(page_ws, timeout=30.0)
            cdp.call("Page.enable")
            cdp.call("Runtime.enable")
            cdp.call("Log.enable")
            cdp.call("Network.enable")
            cdp.call("Emulation.setDeviceMetricsOverride", {
                "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": False,
            })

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

            # Wait for initial terrain render
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                cdp.pump_events(0.15)
                drain_cdp_events(cdp, net_state)
                dbg = cdp_eval(cdp, "window.__SPECTRUM_DEBUG__ || null")
                if isinstance(dbg, dict) and dbg.get("regionsReady", 0) >= 2 and dbg.get("quadCount", 0) > 1000 and dbg.get("assetWorkerReady"):
                    break
                time.sleep(0.2)
            time.sleep(0.4)

            # ===============================================================
            # SUITE 1: REAL ORTHOGRAPHIC TOP-DOWN PROJECTION (SQUARE BUTTON)
            # ===============================================================
            print("\n=== Suite 1: Real Orthographic Top-Down Projection ===")
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)

            # Measure perspective parallax first
            persp_info = cdp_eval(cdp, """(() => {
              const r = window.__SPECTRUM_APP__.renderer;
              const v = r.lastView;
              const pLow = r.project([-40 + 60, 64, 256 - 40]);
              const pHigh = r.project([-40 + 60, 160, 256 - 40]);
              return {
                flat: r.flat,
                ortho: v.ortho,
                proj11: v.proj[11],
                proj15: v.proj[15],
                m15: v.m[15],
                parallaxPx: pLow && pHigh ? Math.hypot(pLow[0] - pHigh[0], pLow[1] - pHigh[1]) : 0,
              };
            })()""")
            assert_true(persp_info["flat"] is False and persp_info["ortho"] is False, "Initial mode is Perspective", failures)
            assert_true(persp_info["proj15"] == 0 and persp_info["parallaxPx"] > 10.0,
                        f"Perspective mode has real height parallax ({persp_info['parallaxPx']:.1f}px)", failures)

            # Click the Square (Flat-View) button in the BlueMap control bar
            cdp_eval(cdp, "document.querySelector('[data-bm-role=\"mode-flat\"]').click();")
            time.sleep(0.35)

            ortho_info = cdp_eval(cdp, """(() => {
              const r = window.__SPECTRUM_APP__.renderer;
              r.draw(performance.now());
              const v = r.lastView;
              const pLow = r.project([-40 + 60, 64, 256 - 40]);
              const pHigh = r.project([-40 + 60, 160, 256 - 40]);
              const picked = r.pick(v.w / 2, v.h / 2);
              const gCenter = r.ground(v, v.w / 2, v.h / 2, r.cam.y);
              return {
                flat: r.flat,
                mode: window.__SPECTRUM_APP__.adapter.getCamera().mode,
                ortho: v.ortho,
                proj11: v.proj[11],
                proj15: v.proj[15],
                m11: v.m[11],
                m15: v.m[15],
                f: v.f,
                pLow,
                pHigh,
                parallaxPx: pLow && pHigh ? Math.hypot(pLow[0] - pHigh[0], pLow[1] - pHigh[1]) : 999,
                picked,
                gCenter,
                quads: r.info.quads,
              };
            })()""")
            report["ortho"] = ortho_info
            assert_true(ortho_info["flat"] is True and ortho_info["ortho"] is True and ortho_info["mode"] == "flat",
                        "Square button enables true Orthographic Flat-View", failures)
            assert_true(ortho_info["proj15"] == 1 and ortho_info["proj11"] == 0 and ortho_info["m15"] == 1 and ortho_info["m11"] == 0,
                        f"Projection matrix is true orthographic (proj[15]={ortho_info['proj15']}, proj[11]={ortho_info['proj11']})", failures)
            assert_true(ortho_info["parallaxPx"] < 1e-6,
                        f"Zero perspective parallax for y=64 vs y=160 at same (x,z) (diff={ortho_info['parallaxPx']}px)", failures)
            assert_true(ortho_info["quads"] > 500, f"Orthographic terrain renders quads ({ortho_info['quads']})", failures)
            assert_true(ortho_info["gCenter"] is not None and abs(ortho_info["gCenter"][0] - (-40)) < 1.0 and abs(ortho_info["gCenter"][1] - 256) < 1.0,
                        f"Orthographic ground() ray hits center accurately ({ortho_info['gCenter']})", failures)
            assert_true(ortho_info["picked"] is not None and -64 <= ortho_info["picked"][1] <= 320,
                        f"Orthographic depth pick() returns valid block height ({ortho_info['picked']})", failures)

            # Capture Orthographic Flat-View PNG screenshot & verify crisp non-blank pixels
            shot_ortho = cdp.call("Page.captureScreenshot", {"format": "png"})
            ortho_pixels = analyze_screenshot_pixels(base64.b64decode(shot_ortho["data"]))
            report["orthoPixels"] = ortho_pixels
            assert_true(
                ortho_pixels["nonBlackRatio"] > 0.80 and ortho_pixels["rgbStdDev"] > 10.0 and ortho_pixels["distinctColorBuckets"] > 20,
                f"Orthographic Flat-View renders crisp varied terrain ({ortho_pixels})",
                failures,
            )

            # Right-drag in Flat-View: yaw rotates cleanly while pitch stays locked top-down
            before_flat_rot = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 740, 490, button="right")
            after_flat_rot = get_cam(cdp)
            assert_true(abs(angle_diff_deg(before_flat_rot["yaw"], after_flat_rot["yaw"])) > 10.0,
                        f"Right-drag rotates yaw in Flat-View ({before_flat_rot['yaw']:.1f} -> {after_flat_rot['yaw']:.1f})", failures)
            assert_true(after_flat_rot["flat"] is True and abs(after_flat_rot["pitch"] - before_flat_rot["pitch"]) < 0.01,
                        "Pitch stays locked top-down in Orthographic Flat-View", failures)

            # Click Perspective button -> restores perspective & saved pitch (~48)
            cdp_eval(cdp, "document.querySelector('[data-bm-role=\"mode-perspective\"]').click();")
            time.sleep(0.25)
            after_persp_restore = get_cam(cdp)
            assert_true(after_persp_restore["flat"] is False and abs(after_persp_restore["pitch"] - 48.0) < 1.0,
                        f"Perspective button restores perspective mode & pitch ({after_persp_restore['pitch']:.1f})", failures)

            # Unrestricted perspective pitch angles (can go low e.g. 15° even at dist=600)
            low_pitch_ok = cdp_eval(cdp, """(() => {
              const r = window.__SPECTRUM_APP__.renderer;
              r.cam.dist = 600;
              r.cam.pitch = 16;
              r.turn(0, -2, 1);
              return r.cam.pitch;
            })()""")
            assert_true(low_pitch_ok <= 15.0, f"Unrestricted perspective low pitch angles preserved ({low_pitch_ok}°)", failures)

            # ===============================================================
            # SUITE 2: DESKTOP BLUEMAP CONTROLS PARITY
            # ===============================================================
            print("\n=== Suite 2: Desktop BlueMap Controls Parity ===")
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)

            # 2a. Left-drag pans (x, z) without changing yaw/pitch
            c0 = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 760, 470, button="left")
            time.sleep(0.2)
            c1 = get_cam(cdp)
            pan_dist = math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"])
            assert_true(pan_dist > 15.0 and abs(angle_diff_deg(c0["yaw"], c1["yaw"])) < 0.01 and abs(c1["pitch"] - c0["pitch"]) < 0.01,
                        f"Left-drag pans (delta={pan_dist:.1f}m) without rotating/tilting", failures)

            # 2b. Right-drag rotates yaw + tilts pitch AND suppresses context menu
            c0 = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 730, 460, button="right")
            time.sleep(0.2)
            c1 = get_cam(cdp)
            ctx_hidden_after_drag = cdp_eval(cdp, "document.querySelector('[data-bm-role=\"context-menu\"]').classList.contains('hidden')")
            assert_true(abs(angle_diff_deg(c0["yaw"], c1["yaw"])) > 10.0 and abs(c1["pitch"] - c0["pitch"]) > 5.0,
                        f"Right-drag rotates yaw & tilts pitch (dyaw={angle_diff_deg(c0['yaw'], c1['yaw']):.1f}, dpitch={c1['pitch']-c0['pitch']:.1f})", failures)
            assert_true(ctx_hidden_after_drag is True, "Right-drag suppresses context menu", failures)

            # 2c. Stationary right-click DOES open context menu
            cdp.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": 640, "y": 400, "button": "right", "buttons": 2, "clickCount": 1})
            time.sleep(0.03)
            cdp.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": 640, "y": 400, "button": "right", "buttons": 0, "clickCount": 1})
            time.sleep(0.12)
            ctx_open_after_click = cdp_eval(cdp, "!document.querySelector('[data-bm-role=\"context-menu\"]').classList.contains('hidden')")
            assert_true(ctx_open_after_click is True, "Stationary right-click opens context menu", failures)
            # Dismiss context menu
            cdp.call("Input.dispatchKeyEvent", {"type": "rawKeyDown", "code": "Escape", "key": "Escape", "windowsVirtualKeyCode": 27})
            cdp.call("Input.dispatchKeyEvent", {"type": "keyUp", "code": "Escape", "key": "Escape", "windowsVirtualKeyCode": 27})
            time.sleep(0.05)

            # 2d. Middle-click + drag rotates/tilts
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 710, 450, button="middle")
            c1 = get_cam(cdp)
            assert_true(abs(angle_diff_deg(c0["yaw"], c1["yaw"])) > 8.0 and abs(c1["pitch"] - c0["pitch"]) > 4.0,
                        "Middle-click + drag rotates yaw & tilts pitch", failures)

            # 2e. Alt + Left-drag rotates/tilts without panning
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 720, 350, button="left", modifiers=1)
            c1 = get_cam(cdp)
            alt_pan = math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"])
            assert_true(abs(angle_diff_deg(c0["yaw"], c1["yaw"])) > 8.0 and abs(c1["pitch"] - c0["pitch"]) > 4.0 and alt_pan < 0.1,
                        f"Alt + Left-drag rotates/tilts without panning (pan={alt_pan:.2f})", failures)

            # 2f. Mouse wheel zooms dist smoothly
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            cdp.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 640, "y": 400, "deltaX": 0, "deltaY": -180})
            time.sleep(0.25)
            c1 = get_cam(cdp)
            cdp.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 640, "y": 400, "deltaX": 0, "deltaY": 360})
            time.sleep(0.25)
            c2 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.90 and c2["dist"] > c1["dist"] * 1.10,
                        f"Mouse wheel zooms smoothly ({c0['dist']:.1f} -> {c1['dist']:.1f} -> {c2['dist']:.1f})", failures)

            # 2g. Double-click zooms in toward clicked spot
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=400, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            for cnt in (1, 2):
                cdp.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": 760, "y": 440, "button": "left", "buttons": 1, "clickCount": cnt})
                cdp.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": 760, "y": 440, "button": "left", "buttons": 0, "clickCount": cnt})
                time.sleep(0.04)
            time.sleep(0.45)
            c1 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.65 and math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"]) > 5.0,
                        f"Double-click smoothly zooms in & centers ({c0['dist']:.1f} -> {c1['dist']:.1f})", failures)

            # 2h. Keyboard BlueMap exact bindings
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            # Focus canvas
            cdp_eval(cdp, "document.getElementById('cv').focus();")

            c0 = get_cam(cdp)
            hold_key(cdp, "KeyW", "w", 87)
            c1 = get_cam(cdp)
            assert_true(c1["z"] < c0["z"] - 5.0, f"KeyW moves forward (-Z): {c0['z']:.1f} -> {c1['z']:.1f}", failures)

            c0 = get_cam(cdp)
            hold_key(cdp, "KeyD", "d", 68)
            c1 = get_cam(cdp)
            assert_true(c1["x"] > c0["x"] + 5.0, f"KeyD moves right (+X): {c0['x']:.1f} -> {c1['x']:.1f}", failures)

            c0 = get_cam(cdp)
            hold_key(cdp, "ArrowDown", "ArrowDown", 40)
            c1 = get_cam(cdp)
            assert_true(c1["z"] > c0["z"] + 5.0, f"ArrowDown moves backward (+Z): {c0['z']:.1f} -> {c1['z']:.1f}", failures)

            c0 = get_cam(cdp)
            hold_key(cdp, "ArrowLeft", "ArrowLeft", 37)
            c1 = get_cam(cdp)
            assert_true(c1["x"] < c0["x"] - 5.0, f"ArrowLeft moves left (-X): {c0['x']:.1f} -> {c1['x']:.1f}", failures)

            # Alt + ArrowLeft rotates yaw without panning
            c0 = get_cam(cdp)
            hold_key(cdp, "ArrowLeft", "ArrowLeft", 37, modifiers=1)
            c1 = get_cam(cdp)
            assert_true(angle_diff_deg(c0["yaw"], c1["yaw"]) < -4.0 and abs(c1["x"] - c0["x"]) < 0.1,
                        f"Alt + ArrowLeft rotates yaw left ({c0['yaw']:.1f} -> {c1['yaw']:.1f})", failures)

            # Alt + ArrowUp tilts pitch without panning
            c0 = get_cam(cdp)
            hold_key(cdp, "ArrowUp", "ArrowUp", 38, modifiers=1)
            c1 = get_cam(cdp)
            assert_true(c1["pitch"] > c0["pitch"] + 3.0 and abs(c1["z"] - c0["z"]) < 0.1,
                        f"Alt + ArrowUp tilts pitch ({c0['pitch']:.1f} -> {c1['pitch']:.1f})", failures)

            # Delete / End rotate yaw
            c0 = get_cam(cdp)
            hold_key(cdp, "Delete", "Delete", 46)
            c1 = get_cam(cdp)
            hold_key(cdp, "End", "End", 35)
            c2 = get_cam(cdp)
            assert_true(angle_diff_deg(c0["yaw"], c1["yaw"]) < -4.0 and angle_diff_deg(c1["yaw"], c2["yaw"]) > 4.0,
                        "Delete / End rotate yaw left / right", failures)

            # PageUp / PageDown tilt pitch
            c0 = get_cam(cdp)
            hold_key(cdp, "PageDown", "PageDown", 34)
            c1 = get_cam(cdp)
            hold_key(cdp, "PageUp", "PageUp", 33)
            c2 = get_cam(cdp)
            assert_true(c1["pitch"] < c0["pitch"] - 3.0 and c2["pitch"] > c1["pitch"] + 3.0,
                        "PageUp / PageDown tilt pitch up / down", failures)

            # Insert / Home zoom in / out
            c0 = get_cam(cdp)
            hold_key(cdp, "Insert", "Insert", 45)
            c1 = get_cam(cdp)
            hold_key(cdp, "Home", "Home", 36)
            c2 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.90 and c2["dist"] > c1["dist"] * 1.10,
                        f"Insert / Home zoom in / out ({c0['dist']:.1f} -> {c1['dist']:.1f} -> {c2['dist']:.1f})", failures)

            # NumpadAdd / NumpadSubtract zoom in / out
            c0 = get_cam(cdp)
            hold_key(cdp, "NumpadAdd", "+", 107)
            c1 = get_cam(cdp)
            hold_key(cdp, "NumpadSubtract", "-", 109)
            c2 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.90 and c2["dist"] > c1["dist"] * 1.10,
                        f"NumpadAdd / NumpadSubtract zoom in / out ({c0['dist']:.1f} -> {c1['dist']:.1f} -> {c2['dist']:.1f})", failures)

            # 2i. Free-Flight (Player button)
            cdp_eval(cdp, "document.querySelector('[data-bm-role=\"mode-free\"]').click();")
            time.sleep(0.15)
            c0 = get_cam(cdp)
            assert_true(c0["mode"] == "fly" and c0["flat"] is False, "Player button enters Free-Flight mode", failures)
            hold_key(cdp, "KeyW", "w", 87)
            c1 = get_cam(cdp)
            hold_key(cdp, "Space", " ", 32)
            c2 = get_cam(cdp)
            hold_key(cdp, "ShiftLeft", "Shift", 16)
            c3 = get_cam(cdp)
            dispatch_mouse_drag(cdp, 640, 400, 720, 440, button="left")
            c4 = get_cam(cdp)
            assert_true(math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"]) > 3.0, "Free-Flight WASD flies forward", failures)
            assert_true(c2["y"] > c1["y"] + 3.0 and c3["y"] < c2["y"] - 3.0, "Free-Flight Space/Shift ascends/descends", failures)
            assert_true(abs(angle_diff_deg(c3["yaw"], c4["yaw"])) > 5.0 and abs(c4["pitch"] - c3["pitch"]) > 2.0,
                        "Free-Flight drag look rotates yaw & pitch", failures)

            # ===============================================================
            # SUITE 3: MOBILE / TOUCH CONTROLS PARITY (390x844 + CDP TOUCH)
            # ===============================================================
            print("\n=== Suite 3: Mobile / Touch Controls Parity (390x844) ===")
            cdp.call("Emulation.setDeviceMetricsOverride", {
                "width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True,
            })
            cdp.call("Emulation.setTouchEmulationEnabled", {
                "enabled": True, "maxTouchPoints": 5,
            })
            time.sleep(0.25)

            # 3a. Mobile layout verification (zero overflow, zero overlap)
            layout = cdp_eval(cdp, """(() => {
              const sw = document.documentElement.scrollWidth;
              const iw = window.innerWidth;
              const cb = document.querySelector('[data-bm-role="control-bar"]').getBoundingClientRect();
              const coord = document.querySelector('[data-bm-role="coord-bar"]').getBoundingClientRect();
              const zoom = document.querySelector('[data-bm-role="zoom-buttons"]').getBoundingClientRect();
              const overlapCoordZoom = !(coord.right <= zoom.left || zoom.right <= coord.left || coord.bottom <= zoom.top || zoom.bottom <= coord.top);
              const cvTouchAction = getComputedStyle(document.getElementById('cv')).touchAction;
              return {
                scrollWidth: sw,
                innerWidth: iw,
                cbRight: cb.right,
                overlapCoordZoom,
                cvTouchAction,
              };
            })()""")
            report["mobileLayout"] = layout
            assert_true(layout["scrollWidth"] <= layout["innerWidth"],
                        f"Mobile 390x844 has zero horizontal overflow ({layout['scrollWidth']} <= {layout['innerWidth']})", failures)
            assert_true(layout["cbRight"] <= layout["innerWidth"] + 1,
                        f"Control bar fits inside 390px viewport (right={layout['cbRight']})", failures)
            assert_true(not layout["overlapCoordZoom"], "Coord bar and zoom buttons do not overlap on mobile", failures)
            assert_true(layout["cvTouchAction"] == "none", f"Canvas touch-action is 'none' ({layout['cvTouchAction']})", failures)

            # 3b. 1-finger touch drag pans in Perspective
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            frames_pan = [[{"id": 1, "x": 195 + i * 12, "y": 420 + i * 8}] for i in range(9)]
            dispatch_touch_seq(cdp, frames_pan)
            time.sleep(0.2)
            c1 = get_cam(cdp)
            assert_true(math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"]) > 15.0,
                        f"1-finger touch drag pans in Perspective (delta={math.hypot(c1['x']-c0['x'], c1['z']-c0['z']):.1f}m)", failures)

            # 3c. 2-finger pinch zooms in Perspective
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=400, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            frames_pinch = [
                [
                    {"id": 1, "x": 195 - (35 + i * 12), "y": 420},
                    {"id": 2, "x": 195 + (35 + i * 12), "y": 420},
                ]
                for i in range(8)
            ]
            dispatch_touch_seq(cdp, frames_pinch)
            c1 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.70,
                        f"2-finger pinch zooms in ({c0['dist']:.1f} -> {c1['dist']:.1f})", failures)

            # 3d. 2-finger twist rotates yaw in Perspective
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            frames_twist = []
            for i in range(9):
                ang = math.radians(i * 6.0)
                dx = math.cos(ang) * 70.0
                dy = math.sin(ang) * 70.0
                frames_twist.append([
                    {"id": 1, "x": 195 - dx, "y": 420 - dy},
                    {"id": 2, "x": 195 + dx, "y": 420 + dy},
                ])
            dispatch_touch_seq(cdp, frames_twist)
            c1 = get_cam(cdp)
            assert_true(abs(angle_diff_deg(c0["yaw"], c1["yaw"])) > 25.0,
                        f"2-finger twist rotates yaw ({c0['yaw']:.1f} -> {c1['yaw']:.1f})", failures)

            # 3e. 2-finger parallel vertical drag tilts pitch in Perspective
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            frames_tilt = [
                [
                    {"id": 1, "x": 145, "y": 460 - i * 12},
                    {"id": 2, "x": 245, "y": 460 - i * 12},
                ]
                for i in range(9)
            ]
            dispatch_touch_seq(cdp, frames_tilt)
            c1 = get_cam(cdp)
            assert_true(c1["pitch"] < c0["pitch"] - 10.0,
                        f"2-finger vertical drag tilts pitch in Perspective ({c0['pitch']:.1f} -> {c1['pitch']:.1f})", failures)

            # 3f. Switch to Flat-View on mobile: 1-finger pan + 2-finger pinch + 2-finger twist work, 2-finger vertical drag keeps pitch locked!
            reset_camera(cdp, "flat", x=-40, y=72, z=256, dist=360, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            dispatch_touch_seq(cdp, frames_pan)
            c1 = get_cam(cdp)
            assert_true(c1["flat"] is True and math.hypot(c1["x"] - c0["x"], c1["z"] - c0["z"]) > 15.0,
                        "1-finger touch drag pans in Orthographic Flat-View", failures)

            c0 = get_cam(cdp)
            dispatch_touch_seq(cdp, frames_tilt)
            c1 = get_cam(cdp)
            assert_true(c1["flat"] is True and abs(c1["pitch"] - c0["pitch"]) < 0.01,
                        "2-finger vertical drag keeps Flat-View locked top-down", failures)

            # 3g. 1-finger double-tap zooms in
            reset_camera(cdp, "perspective", x=-40, y=72, z=256, dist=420, yaw=0, pitch=48)
            c0 = get_cam(cdp)
            for _ in range(2):
                cdp.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"id": 1, "x": 210, "y": 430}]})
                time.sleep(0.03)
                cdp.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                time.sleep(0.09)
            time.sleep(0.45)
            c1 = get_cam(cdp)
            assert_true(c1["dist"] < c0["dist"] * 0.65,
                        f"1-finger double-tap smoothly zooms in ({c0['dist']:.1f} -> {c1['dist']:.1f})", failures)

            # Final error audit
            cdp.pump_events(0.15)
            drain_cdp_events(cdp, net_state)
            assert_true(len(net_state["js_exceptions"]) == 0,
                        f"Zero JS exceptions ({net_state['js_exceptions']})", failures)
            assert_true(len(net_state["console_errors"]) == 0,
                        f"Zero console errors ({net_state['console_errors']})", failures)
            assert_true(len(net_state["log_errors"]) == 0,
                        f"Zero browser log/WebGL errors ({net_state['log_errors']})", failures)

            ok = len(failures) == 0
            report["passed"] = ok
            report["failures"] = failures
            return ok, report
        finally:
            if cdp:
                cdp.close()
            if chrome_proc:
                chrome_proc.terminate()
                try:
                    chrome_proc.wait(timeout=5)
                except Exception:
                    chrome_proc.kill()
            if server_proc:
                server_proc.terminate()
                try:
                    server_proc.wait(timeout=5)
                except Exception:
                    server_proc.kill()


def main():
    parser = argparse.ArgumentParser(description="Verify Orthographic Flat-View & BlueMap Desktop/Mobile Controls Parity")
    parser.add_argument("--port", type=int, default=18086, help="Local test HTTP port (default: 18086)")
    parser.add_argument("--timeout", type=int, default=90, help="Timeout seconds (default: 90)")
    args = parser.parse_args()

    ok, report = run_suite(args.port, args.timeout)
    print("\n" + ("ALL CONTROLS & ORTHO CHECKS PASSED" if ok else f"FAILED ({len(report['failures'])} failure(s))"))
    if not ok:
        for f in report["failures"]:
            print("  -", f, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
