#!/usr/bin/env bash
#
# start.sh — boot entry point for the AgenticFlow stack (backend + web GUI).
#
#   ./start.sh                # start whatever isn't already running
#   ./start.sh --install      # run this on every reboot, from now on
#   ./start.sh --uninstall    # stop doing that
#   ./start.sh --status       # is the boot wiring in place, and is it up?
#
# The actual process management lives in restart.sh — this script only adds the
# things a boot context needs and an interactive shell already has: a PATH that
# can find nvm's node, a bounded wait for DNS (the pipeline makes git network
# calls), and dependencies on disk. It is idempotent: restart.sh leaves a
# service that is already running alone, so running this twice is harmless.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

SERVICE_NAME="agenticflow"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_FILE="$UNIT_DIR/$SERVICE_NAME.service"
BOOT_LOG="$ROOT/boot.log"

# How long to wait for name resolution before starting anyway. Non-fatal: the
# server binds a local port and is useful offline; only git remote operations
# need the network, and those happen much later than boot.
NET_WAIT_SECS=45

log()  { printf '%s\n' "$*"; }
warn() { printf '!! %s\n' "$*" >&2; }

# --- boot environment ------------------------------------------------------

# A systemd user unit starts with a near-empty PATH, so node/npm must be found
# explicitly. ~/.local/bin holds the symlinks this box uses; if those are gone
# or broken, fall back to the newest nvm install directly.
ensure_node_on_path() {
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac
  export PATH

  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return 0
  fi

  local candidate
  candidate="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
  if [ -n "$candidate" ] && [ -x "$candidate/node" ]; then
    PATH="$candidate:$PATH"
    export PATH
    log "   node: using $candidate (~/.local/bin symlinks missing or broken)"
  fi

  if ! command -v node >/dev/null 2>&1; then
    warn "node is not on PATH and no nvm install was found under ~/.nvm — cannot start"
    return 1
  fi
}

# Boot races DNS. Bounded and non-fatal on purpose: refusing to start the whole
# pipeline because a name server wasn't up yet would be a worse failure than
# starting without it.
wait_for_network() {
  local waited=0
  command -v getent >/dev/null 2>&1 || return 0
  while [ "$waited" -lt "$NET_WAIT_SECS" ]; do
    getent hosts github.com >/dev/null 2>&1 && return 0
    sleep 2
    waited=$((waited + 2))
  done
  warn "no DNS after ${NET_WAIT_SECS}s — starting anyway (git remote calls may fail until the network is up)"
  return 0
}

# Only ever installs when the tree has no dependencies at all — the normal
# reboot case finds them present and skips straight past. Never `npm ci`, which
# would delete and rebuild a working node_modules on every boot.
ensure_dependencies() {
  [ -d "$ROOT/node_modules" ] && [ -d "$ROOT/backend/node_modules" ] && return 0
  log "   deps: node_modules missing — running npm install (this takes a minute)"
  npm install --prefix "$ROOT" >>"$BOOT_LOG" 2>&1 || {
    warn "npm install failed — see ${BOOT_LOG#"$ROOT"/}"
    return 1
  }
}

do_start() {
  printf '\n===== boot start %s =====\n' "$(date -Is)" >>"$BOOT_LOG"
  ensure_node_on_path || return 1
  wait_for_network
  ensure_dependencies || return 1
  log "Starting AgenticFlow:"
  "$ROOT/restart.sh" start both
}

# --- reboot wiring ---------------------------------------------------------

# Type=oneshot + RemainAfterExit: restart.sh backgrounds each service into its
# own process group and returns once both answer, so there is no single
# foreground process for systemd to track. ExecStop hands teardown back to the
# same script that knows about the pidfiles and the stray-watcher sweep.
#
# Deliberately no After=network-online.target: that target does not exist in
# the *user* manager, so the line would look like a guarantee while doing
# nothing. wait_for_network above is the real thing.
write_unit() {
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=AgenticFlow pipeline server (backend + web GUI)

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=$ROOT
ExecStart=$ROOT/start.sh
ExecStop=$ROOT/restart.sh stop both
TimeoutStartSec=600

[Install]
WantedBy=default.target
UNIT
  log "   wrote $UNIT_FILE"
}

# A user unit only runs at boot if the user lingers; without it systemd starts
# the user manager at login and stops it at logout. Enabling linger for your own
# account is normally permitted without sudo, but not on every polkit config —
# hence the explicit check and the sudo hint rather than a silent half-install.
ensure_linger() {
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = yes ]; then
    log "   linger: already enabled"
    return 0
  fi
  if loginctl enable-linger "$USER" 2>/dev/null; then
    log "   linger: enabled for $USER"
    return 0
  fi
  warn "could not enable linger — the service will start at LOGIN, not at BOOT."
  warn "Run this once to fix that:  sudo loginctl enable-linger $USER"
  return 1
}

do_install() {
  command -v systemctl >/dev/null 2>&1 || { warn "systemd not available; cannot install"; return 1; }
  log "Installing reboot wiring:"
  write_unit
  systemctl --user daemon-reload || return 1
  systemctl --user enable "$SERVICE_NAME.service" >/dev/null 2>&1 || { warn "systemctl --user enable failed"; return 1; }
  log "   enabled $SERVICE_NAME.service (starts on boot)"
  ensure_linger || true
  log ""
  log "Starting it now so the running state matches the installed state:"
  systemctl --user start "$SERVICE_NAME.service" || { warn "start failed — journalctl --user -u $SERVICE_NAME -n 50"; return 1; }
  "$ROOT/restart.sh" status both
}

do_uninstall() {
  command -v systemctl >/dev/null 2>&1 || { warn "systemd not available"; return 1; }
  log "Removing reboot wiring:"
  systemctl --user disable --now "$SERVICE_NAME.service" >/dev/null 2>&1
  rm -f "$UNIT_FILE"
  systemctl --user daemon-reload
  log "   removed $UNIT_FILE (services stopped; linger left as-is)"
}

do_status() {
  if [ -f "$UNIT_FILE" ]; then
    log "Boot wiring:"
    printf '   unit      %s\n' "$(systemctl --user is-enabled "$SERVICE_NAME.service" 2>&1)"
    printf '   state     %s\n' "$(systemctl --user is-active "$SERVICE_NAME.service" 2>&1)"
    printf '   linger    %s' "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)"
    [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = yes ] \
      && printf '  (starts at boot)\n' || printf '  (starts at login only)\n'
  else
    log "Boot wiring: not installed — run ./start.sh --install"
  fi
  log ""
  "$ROOT/restart.sh" status both
}

case "${1:-start}" in
  start|'')            do_start ;;
  --install|install)   do_install ;;
  --uninstall|uninstall) do_uninstall ;;
  --status|status)     do_status ;;
  -h|--help|help)      sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) warn "unknown argument '$1'"; sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
