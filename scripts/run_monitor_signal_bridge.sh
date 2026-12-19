#!/bin/zsh
set -u

ROOT="${STOCK_DASHBOARD_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PYTHON_BIN="${PYTHON_BIN:-$HOME/.local/bin/python3}"
[ -x "$PYTHON_BIN" ] || PYTHON_BIN="/usr/bin/python3"
weekday=$(date +%u)
hhmm=$(date +%H%M)

# A sleeping Mac may miss 15:05–15:10. The runner checks the trading
# calendar and skips an already finalized session without touching files.
if [ "$weekday" -gt 5 ] || [ "$hhmm" -lt 0850 ]; then
  exit 0
fi

cd "$ROOT" || exit 1
exec "$PYTHON_BIN" scripts/live_market.py
