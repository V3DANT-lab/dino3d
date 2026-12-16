#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════
#  DINO RUN 3D — one-shot launcher
#  Creates the virtualenv on first run, then starts the
#  OpenCV + MediaPipe backend and serves the game.
#  Usage: ./run.sh [server.py options, e.g. --camera 1]
# ═══════════════════════════════════════════════════════
set -e
cd "$(dirname "$0")"

if [ ! -x .venv/bin/python ]; then
  echo "[setup] creating virtual environment (.venv)…"
  python3 -m venv .venv
  .venv/bin/pip install --quiet --upgrade pip
  echo "[setup] installing dependencies (this can take a few minutes)…"
  .venv/bin/pip install -r requirements.txt
fi

echo "[run  ] starting Dino Run 3D backend…"
exec .venv/bin/python server.py "$@"
