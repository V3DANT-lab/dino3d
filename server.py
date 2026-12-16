#!/usr/bin/env python3
"""
════════════════════════════════════════════════════════════════════════
 DINO RUN 3D — Python backend
 OpenCV (webcam capture) + MediaPipe Hands (index-finger tracking)
 + MJPEG video streaming + WebSocket game events + static file serving
════════════════════════════════════════════════════════════════════════

 Endpoints
   GET /          → the Three.js game            (web/index.html)
   GET /static/…  → game assets (css / js / three.js)
   GET /video     → MJPEG webcam stream with hand landmarks drawn
   GET /ws        → WebSocket events:
                      {"type":"hello","mediapipe":bool,"camera":bool}
                      {"type":"state","hand":{present,pointing,tip,…}}
                      {"type":"jump"}                       ← the dino jumps
                      {"type":"status","msg":"…"}

 Gesture ("green & yellow landmarks")
   The MediaPipe index-finger chain  (landmarks 5-6-7-8, i.e. MCP→PIP→DIP→TIP)
   is drawn in GREEN with YELLOW landmark dots. When the yellow index TIP
   rises above the yellow dashed JUMP LINE, a jump event fires (rising edge
   + cooldown, so one raised finger = one jump).

 Run
   pip install -r requirements.txt
   python server.py [--camera 0] [--port 8000] [--host 0.0.0.0] [--no-camera]
"""
import argparse
import asyncio
import threading
import time
from pathlib import Path

from aiohttp import web, WSMsgType

import numpy as np

try:
    import cv2
except ImportError:
    cv2 = None

try:
    import mediapipe as mp
    HAS_MP = hasattr(mp, "solutions") and hasattr(mp.solutions, "hands")
except Exception:  # pragma: no cover - mediapipe optional
    mp = None
    HAS_MP = False

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"

# ── colours (OpenCV is BGR) ─────────────────────────────────────────────
GREEN  = (0, 255, 0)      # index-finger chain
YELLOW = (0, 255, 255)    # index-finger landmarks + jump line
WHITE  = (245, 245, 245)
GRAY   = (160, 160, 160)

FONT = cv2.FONT_HERSHEY_SIMPLEX if cv2 else None

# 21-landmark hand skeleton connections
HAND_CONNS = [(0, 1), (1, 2), (2, 3), (3, 4), (0, 5), (5, 6), (6, 7), (7, 8),
              (5, 9), (9, 10), (10, 11), (11, 12), (9, 13), (13, 14), (14, 15),
              (15, 16), (13, 17), (17, 18), (18, 19), (19, 20), (0, 17)]

# the index-finger chain  base → MCP → PIP → DIP → TIP  (drawn GREEN)
IDX_CONNS  = [(0, 5), (5, 6), (6, 7), (7, 8)]
IDX_POINTS = [5, 6, 7, 8]                      # drawn YELLOW, tip highlighted
TIP, PIP   = 8, 6

# fingertip must rise above this normalized-y line (0 = top of frame)
JUMP_LINE     = 0.45
JUMP_COOLDOWN = 0.30     # seconds between emitted jumps


def dashed_line(img, p1, p2, color, thickness=2, dash=14, gap=10):
    """Draw a dashed line (used for the yellow JUMP LINE)."""
    x1, y1 = p1
    x2, y2 = p2
    length = ((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5
    if length <= 0:
        return
    dx, dy = (x2 - x1) / length, (y2 - y1) / length
    x, y, step = float(x1), float(y1), 0.0
    while step < length:
        end = min(step + dash, length)
        cv2.line(img, (int(x), int(y)),
                 (int(x + dx * (end - step)), int(y + dy * (end - step))),
                 color, thickness, cv2.LINE_AA)
        x += dx * (end - step + gap)
        y += dy * (end - step + gap)
        step = end + gap


class HandTracker:
    """Background thread: webcam → OpenCV → MediaPipe → JPEG + gesture state."""

    def __init__(self, camera_id=0, no_camera=False):
        self.camera_id = camera_id
        self.no_camera = no_camera
        self.lock = threading.Lock()
        self.jpeg = None
        self.state = {"present": False, "pointing": False,
                      "tip": [0.5, 0.5], "progress": 0.0, "fps": 0.0}
        self.jumps = []
        self.camera_ok = False
        self.stop_flag = False
        self._prev_pointing = False
        self._last_jump = 0.0
        self._fps = 0.0

    # ── shared state accessors ──────────────────────────────────────────
    def get_jpeg(self):
        with self.lock:
            return self.jpeg

    def snapshot(self):
        with self.lock:
            return dict(self.state)

    def drain_jumps(self):
        with self.lock:
            out, self.jumps = self.jumps[:], []
        return out

    # ── the capture / inference loop ────────────────────────────────────
    def run(self):
        cap = None
        hands = None
        last_t = time.time()

        if HAS_MP:
            hands = mp.solutions.hands.Hands(
                static_image_mode=False,
                max_num_hands=1,
                model_complexity=0,               # lite model → low latency
                min_detection_confidence=0.6,
                min_tracking_confidence=0.5,
            )
        else:
            print("[warn] MediaPipe not installed → keyboard-only mode "
                  "(pip install mediapipe)")

        while not self.stop_flag:
            # ---- (re)open the camera if needed --------------------------
            if cap is None and not self.no_camera and cv2 is not None:
                cap = cv2.VideoCapture(self.camera_id)
                if cap.isOpened():
                    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
                    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 360)
                    cap.set(cv2.CAP_PROP_FPS, 30)
                    self.camera_ok = True
                    print(f"[cam ] opened camera {self.camera_id}")
                else:
                    cap.release()
                    cap = None
                    self.camera_ok = False
                    time.sleep(2.0)

            frame = None
            if cap is not None:
                ok, frame = cap.read()
                if not ok or frame is None:
                    cap.release()
                    cap = None
                    self.camera_ok = False
                    frame = None

            if frame is None:
                # no camera → informative placeholder frame (~6 fps)
                if cv2 is not None:
                    self._publish(self._placeholder(), False, False, 0.5, 0.0)
                time.sleep(0.16)
                continue

            frame = cv2.flip(frame, 1)                       # mirror view
            frame = cv2.resize(frame, (640, 360))

            now = time.time()
            dt = max(1e-3, now - last_t)
            last_t = now
            self._fps = self._fps * 0.9 + 0.1 * (1.0 / dt)

            # ---- MediaPipe inference ------------------------------------
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            res = hands.process(rgb) if hands else None

            hand = res.multi_hand_landmarks[0] if (res and res.multi_hand_landmarks) else None

            # ---- gesture: index fingertip above the JUMP LINE -----------
            pointing = False
            progress = 0.0
            tip_xy = [0.5, 0.5]
            if hand is not None:
                lm = hand.landmark
                tip_xy = [lm[TIP].x, lm[TIP].y]
                # fingertip above the line AND actually pointing up
                pointing = (lm[TIP].y < JUMP_LINE) and (lm[TIP].y < lm[PIP].y - 0.02)
                progress = min(1.0, max(0.0, (JUMP_LINE - lm[TIP].y) / JUMP_LINE))

                if pointing and not self._prev_pointing and (now - self._last_jump) > JUMP_COOLDOWN:
                    with self.lock:
                        self.jumps.append(time.time())
                    self._last_jump = now
                    print("[jump] index finger raised → jump event")
            self._prev_pointing = pointing

            self._publish(self._annotate(frame, hand, pointing, progress, tip_xy),
                          hand is not None, pointing, tip_xy, progress)

            if hands:
                pass  # keep the tracker alive; hands.close() on shutdown

    # ── publish frame + state ───────────────────────────────────────────
    def _publish(self, frame, present, pointing, tip, progress):
        if not isinstance(tip, (list, tuple)):
            tip = [tip, tip]
        ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
        with self.lock:
            if ok:
                self.jpeg = buf.tobytes()
            self.state = {"present": present, "pointing": pointing,
                          "tip": [round(tip[0], 3), round(tip[1], 3)],
                          "progress": round(progress, 3),
                          "fps": round(self._fps, 1)}

    # ── drawing: green index chain + yellow landmarks + HUD ─────────────
    def _annotate(self, frame, hand, pointing, progress, tip_xy):
        h, w = frame.shape[:2]

        # yellow dashed JUMP LINE across the frame
        y_line = int(JUMP_LINE * h)
        dashed_line(frame, (0, y_line), (w, y_line), YELLOW, 2)
        cv2.putText(frame, "JUMP LINE", (10, y_line - 8),
                    FONT, 0.45, YELLOW, 1, cv2.LINE_AA)

        if hand is not None:
            pts = [(int(lm.x * w), int(lm.y * h)) for lm in hand.landmark]

            # faint white skeleton for context
            for a, b in HAND_CONNS:
                cv2.line(frame, pts[a], pts[b], GRAY, 1, cv2.LINE_AA)
            for p in pts:
                cv2.circle(frame, p, 2, WHITE, -1, cv2.LINE_AA)

            # ★ GREEN index-finger chain + YELLOW landmarks ★
            for a, b in IDX_CONNS:
                cv2.line(frame, pts[a], pts[b], GREEN, 3, cv2.LINE_AA)
            for i in IDX_POINTS:
                cv2.circle(frame, pts[i], 5, YELLOW, -1, cv2.LINE_AA)

            tip = pts[TIP]
            cv2.circle(frame, tip, 9, YELLOW, -1, cv2.LINE_AA)
            cv2.circle(frame, tip, 13, WHITE, 2, cv2.LINE_AA)
            cv2.putText(frame, "INDEX -> JUMP", (tip[0] + 18, tip[1] + 5),
                        FONT, 0.5, GREEN, 1, cv2.LINE_AA)

            # fingertip height progress bar (yellow → green when crossed)
            bw = int(w * 0.42)
            bx, by = int(w * 0.5 - bw / 2), h - 26
            cv2.rectangle(frame, (bx, by), (bx + bw, by + 10), GRAY, 1, cv2.LINE_AA)
            bar_color = GREEN if pointing else YELLOW
            cv2.rectangle(frame, (bx, by), (bx + int(bw * progress), by + 10),
                          bar_color, -1)

            state_txt = "JUMP!" if pointing else "RAISE INDEX TIP ABOVE LINE"
            color = GREEN if pointing else WHITE
        else:
            state_txt = "SHOW YOUR HAND TO THE CAMERA  ✋"
            color = WHITE

        cv2.putText(frame, state_txt, (10, 24), FONT, 0.55, color, 2, cv2.LINE_AA)
        cv2.putText(frame, f"{self._fps:4.1f} fps", (w - 92, h - 10),
                    FONT, 0.45, GRAY, 1, cv2.LINE_AA)
        return frame

    # ── placeholder frame when no camera is available ───────────────────
    def _placeholder(self):
        f = np.zeros((360, 640, 3), np.uint8)
        f[:] = (22, 16, 12)
        reason = ("NO CAMERA FOUND — running in keyboard-only mode"
                  if not self.no_camera else
                  "CAMERA DISABLED (--no-camera) — keyboard-only mode")
        cv2.putText(f, reason, (60, 160), FONT, 0.62, YELLOW, 2, cv2.LINE_AA)
        cv2.putText(f, "dino3d backend is running normally", (120, 205),
                    FONT, 0.55, WHITE, 1, cv2.LINE_AA)
        dashed_line(f, (0, 80), (640, 80), GREEN, 2)
        return f

    def stop(self):
        self.stop_flag = True


# ── HTTP / WebSocket handlers ───────────────────────────────────────────
tracker: HandTracker = None  # set in main()


async def index_handler(request):
    return web.FileResponse(WEB / "index.html")


async def favicon_handler(request):
    return web.Response(status=204)


async def video_handler(request):
    """MJPEG stream of the annotated camera feed."""
    if cv2 is None:
        return web.Response(status=503,
                            text="OpenCV is not installed on the server (pip install opencv-python)")
    resp = web.StreamResponse(status=200)
    resp.headers["Content-Type"] = "multipart/x-mixed-replace; boundary=dino3dframe"
    resp.headers["Cache-Control"] = "no-store"
    await resp.prepare(request)
    boundary = b"--dino3dframe\r\n"
    try:
        while not tracker.stop_flag:
            jpg = tracker.get_jpeg()
            if jpg is None:
                await asyncio.sleep(0.08)
                continue
            await resp.write(boundary +
                             b"Content-Type: image/jpeg\r\nContent-Length: " +
                             str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n")
            await asyncio.sleep(1 / 30)
    except (ConnectionResetError, asyncio.CancelledError):
        pass
    return resp


async def ws_handler(request):
    """WebSocket: pushes hand state (~20 Hz) and instant jump events."""
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)

    capabilities = {"type": "hello",
                    "mediapipe": HAS_MP,
                    "camera": tracker.camera_ok}
    await ws.send_json(capabilities)
    if not HAS_MP:
        await ws.send_json({"type": "status",
                            "msg": "MediaPipe missing on server — keyboard only"})
    elif not tracker.camera_ok:
        await ws.send_json({"type": "status",
                            "msg": "No camera available — keyboard only"})

    async def sender():
        i = 0
        while True:
            for _ in tracker.drain_jumps():          # instant jump events
                await ws.send_json({"type": "jump"})
            await ws.send_json({"type": "state", "hand": tracker.snapshot()})
            i += 1
            await asyncio.sleep(0.05)                # ≈20 Hz

    send_task = asyncio.create_task(sender())
    try:
        async for msg in ws:
            if msg.type == WSMsgType.ERROR:
                break
            # client messages (pings etc.) are ignored
    finally:
        send_task.cancel()
    return ws


# ── app assembly ────────────────────────────────────────────────────────
def build_app():
    app = web.Application()
    app.router.add_get("/", index_handler)
    app.router.add_get("/favicon.ico", favicon_handler)
    app.router.add_get("/video", video_handler)
    app.router.add_get("/ws", ws_handler)
    app.router.add_static("/static/", str(WEB))
    return app


def main():
    global tracker
    ap = argparse.ArgumentParser(description="Dino Run 3D — MediaPipe + OpenCV backend")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--camera", type=int, default=0, help="webcam index (try 0, 1, 2…)")
    ap.add_argument("--no-camera", action="store_true", help="disable webcam (keyboard-only)")
    args = ap.parse_args()

    tracker = HandTracker(camera_id=args.camera, no_camera=args.no_camera)
    threading.Thread(target=tracker.run, daemon=True).start()

    url = f"http://localhost:{args.port}"
    print("══════════════════════════════════════════════════")
    print("  DINO RUN 3D  —  hand-controlled endless runner")
    print("══════════════════════════════════════════════════")
    print(f"  game      → {url}")
    print(f"  mediapipe → {'READY (index-finger tracking on)' if HAS_MP else 'NOT INSTALLED — keyboard only'}")
    print(f"  camera    → {'starting…' if not args.no_camera else 'disabled (--no-camera)'}")
    print("  gesture   → raise your INDEX finger ☝️ above the yellow line = JUMP")
    print("══════════════════════════════════════════════════")

    try:
        web.run_app(build_app(), host=args.host, port=args.port, print=None)
    finally:
        # let the capture thread release the camera / close mediapipe cleanly
        tracker.stop()
        time.sleep(0.3)


if __name__ == "__main__":
    main()
