#!/usr/bin/env bash
# Start both the Vite dev server and the BLE backend server.
# Usage: ./start.sh [--no-ble]

set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
BLE_PID=""

cleanup() {
  [ -n "$BLE_PID" ] && kill "$BLE_PID" 2>/dev/null
  wait 2>/dev/null
}
trap cleanup EXIT

# Python deps live in a project-local venv (Ubuntu 23.04+ blocks system/--user
# pip installs per PEP 668). websockets >= 11 is required: uvicorn passes a
# `logger` kwarg that older versions reject.
VENV="$DIR/server/.venv"
PY="$VENV/bin/python"
if [ ! -x "$PY" ]; then
  echo "[start] Creating Python venv at $VENV..."
  python3 -m venv "$VENV" || {
    echo "[start] venv creation failed - install it with: sudo apt install python3-venv" >&2
    exit 1
  }
fi
if ! "$PY" -c "import fastapi, uvicorn, bleak, Crypto, pygatt, pexpect; import websockets; from packaging.version import Version; assert Version(websockets.__version__) >= Version('11.0')" 2>/dev/null; then
  echo "[start] Installing Python dependencies..."
  "$PY" -m pip install -q --upgrade pip
  "$PY" -m pip install -q -r "$DIR/server/requirements.txt" packaging
fi

# Start BLE server unless --no-ble
if [ "$1" != "--no-ble" ]; then
  echo "[start] Starting BLE server on :5051..."
  "$PY" "$DIR/server/ble_server.py" &
  BLE_PID=$!
fi

# Start Vite
echo "[start] Starting Vite dev server..."
npx --prefix "$DIR" vite --host

