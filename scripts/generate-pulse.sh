#!/bin/bash
# Market pulse generator — the landing page's 2–3 sentence market snapshot.
#
# Fired by cron at :05/:35 on weekdays; prepare-pulse-input.ts self-gates to
# trading days 8:35–16:05 ET (exit 10 = skip). Each live tick: fetch quotes →
# one `claude -p` session (web search/fetch for the "why") replies with JSON →
# save-pulse.ts appends it to market_pulse.
#
# The session is sandboxed to WebSearch + WebFetch: no file, shell, or MCP
# access, and no permission bypass. WebFetch is there because search results
# are bare link titles with no dates, so without opening a page the model can't
# confirm a "why X is up today" story is from today (prompt rule 3) and drops
# every stock. The prompt holds only public market data, so a fetch has nothing
# to leak. The market data is inlined into the prompt and the wrapper (not the
# model) writes the reply to disk, so untrusted web content can't steer it into
# doing anything but answering. The session streams its events (stream-json)
# to disk so save-pulse.ts can log which searches/fetches it ran, not just its
# final reply.
#
# Required env (from .env.local): SUPABASE_URL, SUPABASE_SERVICE_KEY.
# Required on PATH: claude, npx, node. FORCE=1 bypasses the time gate.

set -euo pipefail

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# Pinned for the same reason as NEWS_MODEL in generate-news.sh (a usage cap on
# the ambient default would kill this job too). Override for one run with
# PULSE_MODEL=... bash scripts/generate-pulse.sh
PULSE_MODEL="${PULSE_MODEL:-claude-sonnet-5-5}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
cd "$PROJECT_DIR"

OUT_DIR="$PROJECT_DIR/scripts/pulse-output"
LOG_FILE="$PROJECT_DIR/scripts/pulse.log"
LOCK_FILE="$PROJECT_DIR/scripts/pulse.lock"
log() { echo "[$(date -u +%FT%TZ)] generate-pulse: $*" >> "$LOG_FILE"; }

# A slow session must not overlap the next tick. A post-pull restart (below)
# inherits fd 9 and so already holds the lock.
if [ -z "${PULSE_RESTARTED:-}" ]; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log "previous run still going, skipping"
    exit 0
  fi
fi

set -a
# shellcheck source=/dev/null
source "$PROJECT_DIR/.env.local"
set +a

# Gate first (cheap) so off-window ticks don't git pull or call the model.
FORCE_FLAG=()
[ "${FORCE:-}" = "1" ] && FORCE_FLAG=(--force)
set +e
npx tsx "$PROJECT_DIR/scripts/prepare-pulse-input.ts" ${FORCE_FLAG[@]+"${FORCE_FLAG[@]}"} >> "$LOG_FILE" 2>&1
RC=$?
set -e
if [ "$RC" -eq 10 ]; then exit 0; fi
if [ "$RC" -ne 0 ]; then log "prepare failed (rc=$RC)"; exit "$RC"; fi

# Self-sync with main so edits propagate without SSH. Done after the gate, so
# off-window ticks never touch GitHub. bash keeps executing the copy of this
# script it started with, and prepare-pulse-input.ts has already run, so when
# the pull brings in a new commit we restart from the top (once — the restart
# pulls again but finds nothing new) and the whole run uses the new code.
# flock: shared with the other crons so concurrent pulls never race on FETCH_HEAD.
HEAD_BEFORE="$(git rev-parse HEAD)"
if flock -w 120 "$PROJECT_DIR/scripts/git-pull.lock" git pull --ff-only origin main >> "$LOG_FILE" 2>&1; then
  log "git pull OK at $(git rev-parse --short HEAD)"
  if [ "$(git rev-parse HEAD)" != "$HEAD_BEFORE" ] && [ -z "${PULSE_RESTARTED:-}" ]; then
    log "new commit pulled, restarting on it"
    PULSE_RESTARTED=1 exec bash "$SCRIPT_DIR/generate-pulse.sh"
  fi
else
  log "git pull FAILED at $(git rev-parse --short HEAD); proceeding"
fi

# Clear the previous session so a failed one can't re-save a stale pulse.
rm -f "$OUT_DIR/session.jsonl"

log "starting claude session ($PULSE_MODEL)"
PROMPT="$(cat "$PROJECT_DIR/scripts/pulse-prompt.md")
$(cat "$OUT_DIR/input.json")"
claude -p "$PROMPT" \
  --model "$PULSE_MODEL" \
  --tools WebSearch,WebFetch \
  --allowedTools WebSearch,WebFetch \
  --strict-mcp-config \
  --disable-slash-commands \
  --output-format stream-json \
  --verbose \
  < /dev/null \
  > "$OUT_DIR/session.jsonl" 2>> "$LOG_FILE"
log "claude session exited"

npx tsx "$PROJECT_DIR/scripts/save-pulse.ts" "$PULSE_MODEL" >> "$LOG_FILE" 2>&1
log "done"
