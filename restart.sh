#!/usr/bin/env bash
#
# restart.sh — start / stop / restart the AgenticFlow dev stack.
#
#   ./restart.sh              # restart both (default)
#   ./restart.sh start        # start whatever isn't running
#   ./restart.sh stop         # stop both
#   ./restart.sh status       # what's up, on which ports, with which pids
#   ./restart.sh restart backend      # act on one side only
#   ./restart.sh logs frontend        # tail a log
#
# Both services are the *dev* servers (tsx watch / vite), which is how this app
# is meant to be run — there is no backend build step. Each is launched in its
# own process group via setsid so that stopping it kills npm, the shell it
# spawns and the node process underneath, not just the npm wrapper.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# node/npm live under nvm on this box and are symlinked into ~/.local/bin;
# a non-login shell (cron, systemd, an editor terminal) may not have it.
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac
export PATH

RUN_DIR="$ROOT/.run"
BACKEND_LOG="$ROOT/backend-dev.log"
FRONTEND_LOG="$ROOT/frontend-dev.log"

# Backend port comes from backend/.env (PORT=...) so the script and the server
# never disagree; the frontend is Vite's default unless FRONTEND_PORT says else.
BACKEND_PORT="${PORT:-$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*\([0-9]\{1,\}\).*/\1/p' backend/.env 2>/dev/null | tail -1)}"
BACKEND_PORT="${BACKEND_PORT:-4100}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"

STOP_GRACE_SECS=10
START_TIMEOUT_SECS=60

log()  { printf '%s\n' "$*"; }
warn() { printf '!! %s\n' "$*" >&2; }

pidfile() { printf '%s/%s.pid' "$RUN_DIR" "$1"; }

port_of() { [ "$1" = backend ] && printf '%s' "$BACKEND_PORT" || printf '%s' "$FRONTEND_PORT"; }
log_of()  { [ "$1" = backend ] && printf '%s' "$BACKEND_LOG" || printf '%s' "$FRONTEND_LOG"; }

# --- discovery -------------------------------------------------------------

# Pid listening on a TCP port, if any. lsof is the reliable one here; ss is the
# fallback for boxes without it.
pid_on_port() {
  local port="$1" pid=''
  if command -v lsof >/dev/null 2>&1; then
    pid="$(lsof -ti "TCP:$port" -s TCP:LISTEN 2>/dev/null | head -1)"
  elif command -v ss >/dev/null 2>&1; then
    pid="$(ss -lptnH "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]\+' | head -1 | cut -d= -f2)"
  fi
  printf '%s' "$pid"
}

# The pid we should signal: prefer the recorded process-group leader (killing
# the group takes the whole npm -> sh -> node tree), else whoever holds the port.
running_pid() {
  local svc="$1" f pid
  f="$(pidfile "$svc")"
  if [ -f "$f" ]; then
    pid="$(cat "$f" 2>/dev/null)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then printf '%s' "$pid"; return 0; fi
    rm -f "$f"
  fi
  printf '%s' "$(pid_on_port "$(port_of "$svc")")"
}

port_open() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -lntH "sport = :$port" 2>/dev/null | grep -q .
  else
    [ -n "$(pid_on_port "$port")" ]
  fi
}

# --- stop ------------------------------------------------------------------

# Signal a process group if we own the pidfile (leader == group), otherwise the
# lone pid we found on the port.
signal_target() {
  local pid="$1" sig="$2"
  kill "-$sig" -- "-$pid" 2>/dev/null || kill "-$sig" "$pid" 2>/dev/null || true
}

# This script's own pid and every ancestor up to init. `pgrep -f` matches whole
# command lines, so the shell that invoked us — or the terminal above it — can
# match a pattern merely by mentioning it, and killing an ancestor kills this
# script mid-restart. Observed: a shell whose command line contained
# "tsx watch src/index.ts" was swept as a stray, truncating the run and
# returning 1 after a restart that had in fact succeeded.
self_chain() {
  local pid=$$ chain=''
  while [ -n "$pid" ] && [ "$pid" != 0 ] && [ "$pid" != 1 ]; do
    chain="$chain $pid"
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
  done
  printf '%s' "$chain"
}

# When a service was started outside this script there is no process group to
# signal, so killing the port holder leaves its `tsx watch` / npm wrappers
# alive — and a surviving watcher will happily respawn a server onto the port
# we just freed. Sweep anything left over that (a) matches this service's
# command, (b) is running out of this checkout, and (c) is actually a node or
# shell process rather than something that merely mentions the pattern on its
# command line — an editor, a grep, a tail, or the shell running this script.
# (a) and (b) alone are not enough: `pgrep -f` is a substring match over the
# whole command line, so without (c) and the ancestor check this sweep can kill
# its own caller.
#
# (c) tests /proc/PID/exe, NOT `ps -o comm=`. Node reports its comm as
# "MainThread" (it names the main thread), and the sh wrapper's is "sh" while
# its exe is /usr/bin/dash — so a comm allowlist skips the very `node ... tsx
# watch` processes this exists to sweep, leaving an orphaned watcher that can
# respawn a server onto the port. That is not hypothetical; it survived a
# restart during the fix for this function.
sweep_strays() {
  local svc="$1" pat pid cwd exe skip
  command -v pgrep >/dev/null 2>&1 || return 0
  if [ "$svc" = backend ]; then pat='tsx watch src/index.ts'; else pat='node_modules/.bin/vite'; fi
  skip=" $(self_chain) "
  for pid in $(pgrep -f "$pat" 2>/dev/null); do
    case "$skip" in *" $pid "*) continue ;; esac
    exe="$(basename "$(readlink -f "/proc/$pid/exe" 2>/dev/null)" 2>/dev/null)"
    case "$exe" in node|sh|dash) ;; *) continue ;; esac
    cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" || continue
    case "$cwd" in
      "$ROOT"|"$ROOT"/*)
        kill -KILL "$pid" 2>/dev/null && log "   $svc: swept stray pid $pid"
        ;;
    esac
  done
}

stop_service() {
  local svc="$1" pid
  pid="$(running_pid "$svc")"
  if [ -z "$pid" ]; then
    log "   $svc: not running"
    rm -f "$(pidfile "$svc")"
    return 0
  fi

  log "   $svc: stopping (pid $pid)"
  signal_target "$pid" TERM

  local waited=0
  while [ "$waited" -lt "$STOP_GRACE_SECS" ]; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
    waited=$((waited + 1))
  done

  if kill -0 "$pid" 2>/dev/null; then
    warn "$svc did not exit in ${STOP_GRACE_SECS}s — sending KILL"
    signal_target "$pid" KILL
    sleep 1
  fi

  # tsx watch and vite both hand the socket to a child; make sure the port is
  # actually free before we try to bind it again.
  local port; port="$(port_of "$svc")"
  waited=0
  while port_open "$port" && [ "$waited" -lt 5 ]; do
    local stray; stray="$(pid_on_port "$port")"
    [ -n "$stray" ] && signal_target "$stray" KILL
    sleep 1
    waited=$((waited + 1))
  done
  port_open "$port" && warn "$svc: port $port is still in use by someone else"

  sweep_strays "$svc"
  rm -f "$(pidfile "$svc")"
  log "   $svc: stopped"
}

# --- start -----------------------------------------------------------------

# Ready check per service: the backend answers /health (exempt from AUTH_TOKEN),
# the frontend just has to serve its index.
ready() {
  local svc="$1" port; port="$(port_of "$svc")"
  if [ "$svc" = backend ]; then
    curl -sfm 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1
  else
    curl -sfm 2 -o /dev/null "http://127.0.0.1:$port/" 2>/dev/null || port_open "$port"
  fi
}

start_service() {
  local svc="$1" logfile pid existing
  existing="$(running_pid "$svc")"
  if [ -n "$existing" ]; then
    log "   $svc: already running (pid $existing) — leaving it alone"
    return 0
  fi

  mkdir -p "$RUN_DIR"
  logfile="$(log_of "$svc")"
  printf '\n===== %s started %s =====\n' "$svc" "$(date -Is)" >>"$logfile"

  if [ "$svc" = backend ]; then
    # Port comes from backend/.env, so no arguments to pass through.
    setsid npm run dev:backend >>"$logfile" 2>&1 < /dev/null &
  else
    # Deliberately NOT `npm run dev:frontend -- --port N` from the root: that
    # root script is itself an `npm run --workspace` delegation, and the outer
    # npm eats `--port` as one of its own config flags ("5173 is being parsed
    # as a normal command line argument"), leaving Vite to treat 5173 as its
    # root directory and serve 404s. Running the workspace's own script from
    # the workspace directory passes the flag straight to Vite.
    setsid sh -c 'cd "$1" && exec npm run dev -- --port "$2"' _ "$ROOT/frontend" "$FRONTEND_PORT" \
      >>"$logfile" 2>&1 < /dev/null &
  fi
  pid=$!
  printf '%s\n' "$pid" > "$(pidfile "$svc")"
  log "   $svc: launched (pid $pid) -> ${logfile#$ROOT/}"

  local waited=0
  while [ "$waited" -lt "$START_TIMEOUT_SECS" ]; do
    if ready "$svc"; then
      log "   $svc: ready on http://localhost:$(port_of "$svc")"
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      warn "$svc died on startup — last lines of ${logfile#$ROOT/}:"
      tail -20 "$logfile" >&2
      rm -f "$(pidfile "$svc")"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done

  warn "$svc still not answering after ${START_TIMEOUT_SECS}s (pid $pid is alive; check ${logfile#$ROOT/})"
  return 1
}

# --- status ----------------------------------------------------------------

status_service() {
  local svc="$1" pid port state; port="$(port_of "$svc")"
  pid="$(running_pid "$svc")"
  if [ -z "$pid" ]; then
    printf '   %-9s stopped   port %-5s\n' "$svc" "$port"
    return 1
  fi
  ready "$svc" && state=ready || state='starting/unhealthy'
  printf '   %-9s %-9s port %-5s pid %-7s http://localhost:%s\n' "$svc" "$state" "$port" "$pid" "$port"
}

# --- cli -------------------------------------------------------------------

usage() {
  sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

cmd="${1:-restart}"
[ $# -gt 0 ] && shift
target="${1:-both}"

case "$target" in
  both|all|'')     services=(backend frontend) ;;
  backend|api)     services=(backend) ;;
  frontend|web|ui) services=(frontend) ;;
  *) warn "unknown target '$target'"; usage 2 ;;
esac

rc=0
case "$cmd" in
  stop)
    log "Stopping:"
    for s in "${services[@]}"; do stop_service "$s"; done
    ;;
  start)
    log "Starting:"
    for s in "${services[@]}"; do start_service "$s" || rc=1; done
    ;;
  restart|'')
    log "Stopping:"
    for s in "${services[@]}"; do stop_service "$s"; done
    log "Starting:"
    for s in "${services[@]}"; do start_service "$s" || rc=1; done
    ;;
  status)
    log "Status:"
    for s in "${services[@]}"; do status_service "$s" || rc=1; done
    ;;
  logs|tail)
    files=(); for s in "${services[@]}"; do files+=("$(log_of "$s")"); done
    tail -n 40 -f "${files[@]}"
    ;;
  -h|--help|help) usage 0 ;;
  *) warn "unknown command '$cmd'"; usage 2 ;;
esac

exit "$rc"
