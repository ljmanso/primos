#!/usr/bin/env bash
# Serves Primos on http://localhost:8000
# (browsers only allow camera access on localhost or HTTPS).
cd "$(dirname "$0")"
PORT="${1:-8000}"
echo "Primos is running at http://localhost:$PORT"
echo "Press Ctrl+C to stop."
python3 -m http.server "$PORT" --bind 127.0.0.1
