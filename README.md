# 🦖 Dino Run 3D — hand-controlled endless runner

A beautiful 3D take on the Chrome dino game, built with **Three.js** (frontend)
and a **Python backend** powered by **OpenCV + MediaPipe**: raise your
**index finger ☝️** and the dino jumps.

```
webcam ──OpenCV──▶ frames ──MediaPipe Hands──▶ landmarks
                                                  │  index chain drawn GREEN,
                                                  │  landmarks drawn YELLOW
                                                  ▼
        ┌──────────────── server.py (aiohttp) ────────────────┐
        │  GET /video   → MJPEG annotated camera stream       │
        │  GET /ws      → {"type":"state"} + {"type":"jump"}  │
        │  GET / , /static  → Three.js game (HTML/CSS/JS)     │
        └─────────────────────────────────────────────────────┘
                        │                        ▲
             <img src="/video">     ws.onmessage → dino jumps 🦖
```

## Quick start

```bash
cd dino3d
python3 -m venv .venv          # (if this fails: sudo apt install python3.12-venv)
source .venv/bin/activate
pip install -r requirements.txt
python server.py               # → http://localhost:8000
```

Or just: **`./run.sh`** — creates the venv on first run, then launches the server.
(A venv is required on Ubuntu 24.04+: system pip refuses installs with
`error: externally-managed-environment`.)

Open **http://localhost:8000** — grant nothing in the browser (the *server*
reads the webcam, not the browser). Options:

```bash
python server.py --camera 1        # pick another webcam index
python server.py --port 8080
python server.py --no-camera       # keyboard-only mode (no webcam)
```

## 🖐 The gesture — "green & yellow landmarks"

MediaPipe Hands returns 21 landmarks per hand. This project tracks the
**index finger** (landmark chain `5 → 6 → 7 → 8`, MCP → PIP → DIP → TIP):

* the index-finger chain is drawn in **green**,
* the index landmarks (`5,6,7,8`) are drawn as **yellow** dots — the tip is a
  bigger yellow dot with a white ring,
* a dashed **yellow JUMP LINE** is drawn at 45 % frame height.

When the yellow index **tip crosses above the line** (rising edge, with a
300 ms cooldown), the server emits `{"type":"jump"}` over the WebSocket and
the dino jumps. One raised finger = one jump — hold it up as long as you like.

Tips: face the camera from ~50–80 cm, keep your hand fully in frame, decent
lighting. Tweak `JUMP_LINE` at the top of `server.py` to move the trigger line.

## 🎮 Controls

| Action  | Gesture            | Keyboard      |
|---------|--------------------|---------------|
| Jump    | raise index finger | Space / ↑ / W |
| Restart | point again        | Space / R     |
| Start   | point / click PLAY | Space         |

Space works as a full fallback, and everything degrades gracefully: if
MediaPipe or the camera is missing, the game tells you and keyboard-only
mode continues.

## 🌄 What's in the game

* Low-poly 3D desert: gradient sky, sun/moon arc, stars, drifting clouds,
  distant mesas, scrolling sand road, day → **night cycle** (like Chrome dino).
* Procedural dino with run cycle (swinging legs, tail wag, body bob),
  squash-and-stretch jumps and landing dust.
* Cactus clusters + pterodactyls that you must **run under** (jumping into
  them is deadly — aim your finger jumps carefully).
* Arcade score + persistent high score (localStorage), speed ramp,
  milestone flashes, procedural WebAudio SFX.

## 📁 Project layout

```
dino3d/
├── server.py              ← aiohttp backend: OpenCV + MediaPipe + MJPEG + WS
├── requirements.txt
├── README.md
└── web/
    ├── index.html
    ├── css/style.css
    └── js/
        ├── game.js        ← the whole Three.js game
        └── vendor/three.min.js   (CDN fallback wired in index.html)
```

## 🔧 Troubleshooting

| Symptom | Fix |
|---|---|
| `camera → NOT FOUND` | close other apps using the webcam, or try `--camera 1` |
| "MediaPipe missing — keyboard only" | `pip install mediapipe` (Python 3.9–3.12) |
| Hand not detected | more light, hand fully inside the frame, palm facing camera |
| Jumps feel too eager/late | change `JUMP_LINE` (0.30 = sensitive, 0.55 = late) in `server.py` |
| `error: externally-managed-environment` | use the venv: `source .venv/bin/activate` (or `./run.sh`) |
| `mp.solutions.hands` missing / keyboard-only | keep `mediapipe==0.10.13` — the legacy API was removed in later 0.10.x and 1.x releases |
| Headless Linux server | `pip install opencv-python-headless` |
