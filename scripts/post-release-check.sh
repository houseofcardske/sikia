#!/usr/bin/env bash
set -euo pipefail
API="${API_URL:-http://localhost:4001}"
curl -fsS "$API/health" > /dev/null && echo "API ok"
red=$(curl -fsS "$API/channels/health" | grep -c '"state":"RED"' || true)
if [ "$red" -gt 0 ]; then echo "FAIL: $red channel(s) red"; exit 1; fi
echo "Channel checks passed"
