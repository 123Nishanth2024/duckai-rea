#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

if [ ! -d node_modules ] || [ ! -d node_modules/express ]; then
  echo "[start] installing node dependencies..."
  npm install
fi

export PYTHON="${PYTHON:-python3}"
if command -v "$PYTHON" >/dev/null 2>&1; then
  if ! "$PYTHON" -c "import onnxruntime, PIL, numpy" >/dev/null 2>&1; then
    echo "[start] installing python dependencies for captcha solver..."
    "$PYTHON" -m pip install -r captcha/requirements.txt
  fi
else
  echo "[start] Python interpreter not found: $PYTHON" >&2
  exit 1
fi

for asset in captcha/mobilenetv2-7.onnx captcha/imagenet_classes.txt; do
  if [ ! -s "$asset" ]; then
    echo "[start] missing ONNX solver asset: $asset" >&2
    exit 1
  fi
done

CAPTCHA_HOST="${CAPTCHA_HOST:-127.0.0.1}"
CAPTCHA_PORT="${CAPTCHA_PORT:-9977}"
export CAPTCHA_SOLVER="${CAPTCHA_SOLVER:-http://${CAPTCHA_HOST}:${CAPTCHA_PORT}/topk}"

CAP_PID=""
MAIN_PID=""
cleanup() {
  echo "[start] shutting down..."
  for pid in "$CAP_PID" "$MAIN_PID"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "[start] captcha solver -> http://${CAPTCHA_HOST}:${CAPTCHA_PORT}"
HOST="$CAPTCHA_HOST" PORT="$CAPTCHA_PORT" node captcha/server.js &
CAP_PID=$!

echo "[start] duck-main -> http://${HOST:-127.0.0.1}:${PORT:-8899}"
node duck-main/server.js &
MAIN_PID=$!

if wait -n "$CAP_PID" "$MAIN_PID"; then
  echo "[start] a service stopped unexpectedly" >&2
  exit 1
else
  status=$?
  echo "[start] a service exited unexpectedly" >&2
  exit "$status"
fi
