#!/usr/bin/env bash
# cuddy uninstaller — undoes what install.sh did.
#
# Run from the repo root:
#   ./uninstall.sh           # interactive — leaves ~/.cuddy/ data alone
#   ./uninstall.sh --yes     # accept all prompts
#   ./uninstall.sh --purge   # also delete ~/.cuddy/ (db, registry, caddyfile)
#   ./uninstall.sh --help    # print this header

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SRC="$REPO_ROOT/bin/cuddy"
BIN_DEST="$HOME/.local/bin/cuddy"
DATA_DIR="$HOME/.cuddy"
MARKER_BEGIN="# >>> cuddy managed >>>"
MARKER_END="# <<< cuddy managed <<<"

YES=0
PURGE=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=1 ;;
    --purge)  PURGE=1 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }

confirm() {
  [ "$YES" -eq 1 ] && return 0
  printf '  %s [y/N] ' "$1"
  local ans=""
  read -r ans || true
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# Portable XML escaping (works identically on macOS BSD awk and GNU/mawk).
xml_escape() {
  awk 'BEGIN {
    s = ARGV[1]
    gsub(/&/, "\\&amp;", s)
    gsub(/</, "\\&lt;", s)
    gsub(/>/, "\\&gt;", s)
    gsub(/"/, "\\&quot;", s)
    gsub(/\047/, "\\&apos;", s)
    printf "%s", s
  }' "$1"
}

# ── 0. Stop & remove the background service if it runs this repo ──────────────
UNIT_NAME="cuddy.service"
UNIT_FILE="$HOME/.config/systemd/user/$UNIT_NAME"

# What systemd has loaded must be this checkout's too: no drop-in, that file, its ExecStart this launcher's.
loaded_unit_is_ours() {
  command -v systemctl >/dev/null 2>&1 || return 0
  local frag exec drops
  frag="$(systemctl --user show -p FragmentPath --value "$UNIT_NAME" 2>/dev/null || true)"
  exec="$(systemctl --user show -p ExecStart --value "$UNIT_NAME" 2>/dev/null || true)"
  drops="$(systemctl --user show -p DropInPaths --value "$UNIT_NAME" 2>/dev/null || true)"
  if [ -n "$drops" ] || { [ -n "$frag" ] && [ "$frag" != "$UNIT_FILE" ]; }; then
    warn "leaving $UNIT_FILE alone: what systemd has loaded for $UNIT_NAME isn't this checkout's (${exec:-$frag})"
    return 1
  fi
  case "$exec" in
    ''|*"{ path=$BIN_SRC ; argv[]=$BIN_SRC serve ;"*) return 0 ;;
  esac
  warn "leaving $UNIT_FILE alone: what systemd has loaded for $UNIT_NAME isn't this checkout's ($exec)"
  return 1
}

if [ -f "$UNIT_FILE" ] && grep -qxF "ExecStart=\"$BIN_SRC\" serve" "$UNIT_FILE" && loaded_unit_is_ours; then
  if confirm "Stop and remove the background service ($UNIT_FILE)?"; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true
    fi
    rm -f "$UNIT_FILE"
    command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload 2>/dev/null || true
    ok "removed $UNIT_FILE"
  else
    warn "leaving $UNIT_FILE in place"
  fi
fi

LAUNCH_AGENT_LABEL="com.cuddy.serve"
PLIST_FILE="$HOME/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist"
if [ -f "$PLIST_FILE" ] && grep -qF "<string>$(xml_escape "$BIN_SRC")</string>" "$PLIST_FILE"; then
  if confirm "Stop and remove the background LaunchAgent ($PLIST_FILE)?"; then
    if command -v launchctl >/dev/null 2>&1; then
      launchctl bootout "gui/$(id -u)/$LAUNCH_AGENT_LABEL" 2>/dev/null || true
    fi
    rm -f "$PLIST_FILE"
    ok "removed $PLIST_FILE"
  else
    warn "leaving $PLIST_FILE in place"
  fi
fi

# ── 1. Remove the symlink (only if it points at this repo) ─────────────────────
if [ -L "$BIN_DEST" ]; then
  target="$(readlink "$BIN_DEST")"
  if [ "$target" = "$BIN_SRC" ]; then
    rm -f "$BIN_DEST"
    ok "removed symlink $BIN_DEST"
  else
    warn "leaving $BIN_DEST alone (points at $target, not this repo)"
  fi
elif [ -e "$BIN_DEST" ]; then
  warn "leaving $BIN_DEST alone (not a symlink we created)"
fi
# A cuddy command left in place belongs to another checkout, which still needs its shell wrapper.
KEPT_OTHER_BIN=0
if [ -e "$BIN_DEST" ] || [ -L "$BIN_DEST" ]; then KEPT_OTHER_BIN=1; fi

# ── 2. Strip the managed blocks from rc files ──────────────────────────────────
# Whether a file holds exactly one begin marker and exactly one end marker, in that order: a block safe to strip.
rc_block_well_formed() {
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '
    $0 == b { nb++; if (!bl) bl = NR }
    $0 == e { ne++; if (!el) el = NR }
    END { exit !(nb == 1 && ne == 1 && bl < el) }
  ' "$1"
}

strip_rc_block() {
  local rc="$1"
  [ -f "$rc" ] || return 0
  grep -qxF "$MARKER_BEGIN" "$rc" || grep -qxF "$MARKER_END" "$rc" || return 0
  if ! rc_block_well_formed "$rc"; then
    warn "left ${rc/#$HOME/~} as it is: its markers aren't one \"$MARKER_BEGIN\" before one \"$MARKER_END\"; remove the block by hand"
    return 0
  fi
  # Portable POSIX awk (no GNU sed -i): remove the managed block, drop a single
  # separator blank line written before it, and avoid leaving stray trailing blanks.
  # Written back through the file itself, so its permissions and a link to it stay.
  local tmp; tmp="$(mktemp "${TMPDIR:-/tmp}/cuddy-rc.XXXXXX")"
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '
    $0 == b {
      in_block = 1
      if (blanks > 0) blanks--
      next
    }
    in_block && $0 == e { in_block = 0; next }
    in_block { next }
    $0 == "" { blanks++; next }
    {
      if (printed) {
        while (blanks > 0) { print ""; blanks-- }
      } else {
        blanks = 0
      }
      print
      printed = 1
    }
  ' "$rc" > "$tmp"
  cat "$tmp" > "$rc"
  rm -f "$tmp"
  ok "stripped the managed block from ${rc/#$HOME/~}"
}

if [ "$KEPT_OTHER_BIN" -eq 1 ]; then
  warn "leaving shell integration in place (another cuddy install owns $BIN_DEST)"
else
  for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile"; do
    strip_rc_block "$rc"
  done
fi

# ── 3. Optionally purge user data ──────────────────────────────────────────────
if [ "$PURGE" -eq 1 ]; then
  if [ -d "$DATA_DIR" ]; then
    if confirm "Delete $DATA_DIR (registry, sqlite db, caddyfile, logs)? This cannot be undone."; then
      rm -rf "$DATA_DIR"
      ok "deleted $DATA_DIR"
    else
      warn "skipped $DATA_DIR"
    fi
  fi
else
  if [ -d "$DATA_DIR" ]; then
    warn "left $DATA_DIR in place (pass --purge to delete)"
  fi
fi

echo
ok "cuddy uninstalled. Reload your shell to drop the wrapper: exec \$SHELL"
echo "(The repo at $REPO_ROOT was not touched. Delete it manually if desired.)"
