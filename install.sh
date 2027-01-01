#!/usr/bin/env bash
# cuddy installer — checks & installs dependencies (Bun, git, hc/tmux, optional
# Caddy & gh), symlinks bin/cuddy, wires the shell wrapper, configures core
# settings (~/.cuddy/config.yaml), builds the Chrome extension, and optionally
# enables the background service (Linux systemd or macOS launchd).
#
# Run from the repo root:
#   ./install.sh           # interactive
#   ./install.sh --yes     # non-interactive & deterministic defaults
#   ./install.sh --help    # print this header

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_SRC="$REPO_ROOT/bin/cuddy"
BIN_DEST_DIR="$HOME/.local/bin"
BIN_DEST="$BIN_DEST_DIR/cuddy"
MARKER_BEGIN="# >>> cuddy managed >>>"
MARKER_END="# <<< cuddy managed <<<"
MIN_BUN_VERSION="1.4.3"
UNIT_NAME="cuddy.service"
LAUNCH_AGENT_LABEL="com.cuddy.serve"

YES=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=1 ;;
    -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

# ── helpers ────────────────────────────────────────────────────────────────────
say()  { printf '\033[1m▸\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

confirm() {
  [ "$YES" -eq 1 ] && return 0
  printf '  %s [y/N] ' "$1"
  local ans=""
  read -r ans || true
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

PROMPT_VAL=""
prompt_value() {
  local label="$1" def="$2"
  if [ "$YES" -eq 1 ]; then
    PROMPT_VAL="$def"
    return 0
  fi
  printf '  %s [%s]: ' "$label" "$def"
  local ans=""
  read -r ans || true
  ans="$(printf '%s' "$ans" | awk '{ gsub(/^[ \t]+|[ \t]+$/, ""); print }')"
  PROMPT_VAL="${ans:-$def}"
}

has() { command -v "$1" >/dev/null 2>&1; }

# Returns 0 if semver $1 >= $2 (numeric major.minor.patch, ignoring prerelease suffix).
version_ge() {
  local v1="${1#v}" v2="${2#v}"
  v1="${v1%%-*}"
  v2="${v2%%-*}"
  local IFS=.
  local a1 a2 a3 b1 b2 b3
  read -r a1 a2 a3 <<< "$v1"
  read -r b1 b2 b3 <<< "$v2"
  a1="${a1:-0}"; a2="${a2:-0}"; a3="${a3:-0}"
  b1="${b1:-0}"; b2="${b2:-0}"; b3="${b3:-0}"
  case "$a1$a2$a3$b1$b2$b3" in
    *[!0-9]*) return 1 ;;
  esac
  if [ "$a1" -ne "$b1" ]; then [ "$a1" -gt "$b1" ]; return $?; fi
  if [ "$a2" -ne "$b2" ]; then [ "$a2" -gt "$b2" ]; return $?; fi
  [ "$a3" -ge "$b3" ]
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

hc_server_running() {
  if has timeout; then
    timeout 3 hc server status >/dev/null 2>&1
  else
    hc server status >/dev/null 2>&1
  fi
}

# ── sanity ─────────────────────────────────────────────────────────────────────
[ -f "$BIN_SRC" ] || die "Cannot find $BIN_SRC. Run this script from the cuddy repo root."
[ -x "$BIN_SRC" ] || chmod +x "$BIN_SRC"

OS="$(uname -s)"
case "$OS" in Linux|Darwin) ;; *) die "Unsupported OS: $OS" ;; esac

CONFIG_HOME="${CUDDY_HOME:-$HOME}"
CONFIG_FILE="$CONFIG_HOME/.cuddy/config.yaml"

# ── 1. Bun (>= 1.4.3, required) ────────────────────────────────────────────────
if ! has bun && [ -x "$HOME/.bun/bin/bun" ]; then
  export PATH="$HOME/.bun/bin:$PATH"
fi
if ! has bun; then
  say "bun not found (Bun >= $MIN_BUN_VERSION is required)"
  if confirm "Install bun via the official installer (curl https://bun.sh/install | bash)?"; then
    curl -fsSL https://bun.sh/install | bash
    # Make bun visible to this shell for the rest of the install.
    export PATH="$HOME/.bun/bin:$PATH"
    has bun || die "bun install ran but 'bun' is still not on PATH. Open a new shell and re-run."
  else
    die "bun >= $MIN_BUN_VERSION is required. Install it from https://bun.sh and re-run."
  fi
fi

BUN_VERSION="$(bun --version 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
if [ -n "$BUN_VERSION" ] && version_ge "$BUN_VERSION" "$MIN_BUN_VERSION"; then
  ok "bun present ($BUN_VERSION)"
else
  warn "bun ${BUN_VERSION:-unknown} is older than $MIN_BUN_VERSION (older Bun can wedge on Bun.spawnSync; see oven-sh/bun#34069)."
  if [ "$YES" -eq 0 ] && confirm "Upgrade bun now via 'bun upgrade'?"; then
    if bun upgrade; then
      BUN_VERSION="$(bun --version 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
      if [ -n "$BUN_VERSION" ] && version_ge "$BUN_VERSION" "$MIN_BUN_VERSION"; then
        ok "bun upgraded ($BUN_VERSION)"
      else
        warn "bun is now ${BUN_VERSION:-unknown} (still below $MIN_BUN_VERSION); continuing anyway."
      fi
    else
      warn "'bun upgrade' failed; continuing with bun ${BUN_VERSION:-unknown}. Upgrade manually later."
    fi
  else
    warn "Continuing with bun ${BUN_VERSION:-unknown}. Run 'bun upgrade' to reach >= $MIN_BUN_VERSION."
  fi
fi

# ── 1b. Homebrew (macOS only, optional — unlocks tmux, caddy, gh) ─────────────
BREW_INSTALLED_NOW=0
BREW_BIN=""
if [ "$OS" = "Darwin" ] && ! has brew; then
  for brew_candidate in ${CUDDY_BREW_PATHS-/opt/homebrew/bin/brew /usr/local/bin/brew}; do
    if [ -x "$brew_candidate" ]; then
      eval "$("$brew_candidate" shellenv)"
      BREW_BIN="$brew_candidate"
      ok "Homebrew found at $brew_candidate"
      break
    fi
  done
fi
if [ "$OS" = "Darwin" ] && ! has brew && [ "$YES" -eq 0 ]; then
  if ! has git || { ! has hc && ! has tmux; } || ! has caddy || ! has gh; then
    say "Homebrew not found (used on macOS to install tmux, caddy, and gh)"
    if confirm "Install Homebrew now via the official installer (https://brew.sh)?"; then
      if /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"; then
        for brew_candidate in ${CUDDY_BREW_PATHS-/opt/homebrew/bin/brew /usr/local/bin/brew}; do
          if [ -x "$brew_candidate" ]; then
            eval "$("$brew_candidate" shellenv)"
            BREW_BIN="$brew_candidate"
            BREW_INSTALLED_NOW=1
            ok "Homebrew installed ($brew_candidate)"
            break
          fi
        done
        if [ "$BREW_INSTALLED_NOW" -eq 1 ] && [ -n "$BREW_BIN" ]; then
          ZPROFILE="$HOME/.zprofile"
          if ! [ -f "$ZPROFILE" ] || ! grep -qF "$BREW_BIN shellenv" "$ZPROFILE"; then
            if confirm "Add 'eval \"\$($BREW_BIN shellenv)\"' to ~/.zprofile so brew stays on PATH in new shells?"; then
              printf '\neval "$(%s shellenv)"\n' "$BREW_BIN" >> "$ZPROFILE"
              ok "added Homebrew shellenv to ~/.zprofile"
            fi
          fi
        fi
      else
        warn "Homebrew install did not complete; continuing without Homebrew."
      fi
    fi
  fi
fi

# ── 2. git (required) ──────────────────────────────────────────────────────────
if has git; then
  GIT_VER="$(git --version 2>/dev/null | awk '{print $3}' || true)"
  ok "git present${GIT_VER:+ ($GIT_VER)}"
else
  say "git not found (required for workspaces and upgrades)"
  if [ "$YES" -eq 0 ]; then
    if [ "$OS" = "Darwin" ]; then
      if has brew; then
        if confirm "Install git via 'brew install git'?"; then
          brew install git || warn "brew install git failed"
        fi
      else
        warn "Install Xcode Command Line Tools ('xcode-select --install') or Homebrew (https://brew.sh) to get git."
      fi
    elif has apt-get; then
      if confirm "Install git via 'sudo apt-get install -y git'?"; then
        (sudo apt-get update && sudo apt-get install -y git) || warn "apt-get install git failed"
      fi
    else
      warn "Install git via your package manager (e.g. 'sudo dnf install -y git' or 'sudo pacman -S git')."
    fi
  fi
  has git || die "git is required. Install git and re-run ./install.sh."
  GIT_VER="$(git --version 2>/dev/null | awk '{print $3}' || true)"
  ok "git installed${GIT_VER:+ ($GIT_VER)}"
fi

# ── 3. Terminal multiplexer (hc / tmux) ────────────────────────────────────────
say "checking terminal multiplexers"
HC_PRESENT=0
TMUX_PRESENT=0
if has hc; then
  HC_PRESENT=1
  HC_VER="$(hc --version 2>/dev/null | head -n1 || true)"
  ok "hc (Herdr Core) present${HC_VER:+ ($HC_VER)}"
else
  warn "hc (Herdr Core) not found on PATH"
fi

if has tmux; then
  TMUX_PRESENT=1
  TMUX_VER="$(tmux -V 2>/dev/null | head -n1 || true)"
  ok "tmux present${TMUX_VER:+ ($TMUX_VER)}"
else
  warn "tmux not found on PATH"
fi

if [ "$HC_PRESENT" -eq 1 ]; then
  DEFAULT_BACKEND="hc"
elif [ "$TMUX_PRESENT" -eq 1 ]; then
  DEFAULT_BACKEND="tmux"
else
  DEFAULT_BACKEND="hc"
fi

# Read an explicit top-level `terminal_backend` from config.yaml (handles quoted keys and values via Bun's YAML/js-yaml parser).
read_yaml_backend() {
  local cfg="$1"
  [ -f "$cfg" ] || return 0
  (cd "$REPO_ROOT" && bun -e '
    import { readFileSync } from "fs";
    const text = readFileSync(process.argv[1], "utf8");
    let doc: unknown = null;
    try {
      const yaml = (await import("js-yaml")).default;
      doc = yaml.load(text);
    } catch {
      // Before bun install on a fresh checkout, Bun.YAML (built into Bun >= 1.2) parses YAML natively.
      try {
        doc = (Bun as unknown as { YAML?: { parse(s: string): unknown } }).YAML?.parse(text) ?? null;
      } catch {}
    }
    if (doc && typeof doc === "object" && !Array.isArray(doc) && Object.prototype.hasOwnProperty.call(doc, "terminal_backend")) {
      const val = (doc as Record<string, unknown>).terminal_backend;
      console.log(`1\t${typeof val === "string" ? val.trim() : ""}`);
    } else {
      console.log("0\t");
    }
  ' "$cfg") 2>/dev/null || true
}

# In interactive mode, respect an existing terminal_backend choice in config.yaml (even when quoted) as the default.
EXISTING_BACKEND_INFO="$(read_yaml_backend "$CONFIG_FILE")"
CONFIG_HAS_BACKEND=0
CONFIG_YAML_BACKEND=""
if [ -n "$EXISTING_BACKEND_INFO" ]; then
  IFS=$'\t' read -r CONFIG_HAS_BACKEND CONFIG_YAML_BACKEND <<< "$EXISTING_BACKEND_INFO"
fi
if [ "$YES" -eq 0 ] && [ "$CONFIG_HAS_BACKEND" -eq 1 ]; then
  case "$CONFIG_YAML_BACKEND" in
    hc|tmux) DEFAULT_BACKEND="$CONFIG_YAML_BACKEND" ;;
  esac
fi

CHOSEN_BACKEND="$DEFAULT_BACKEND"
if [ "$YES" -eq 1 ]; then
  if [ "$HC_PRESENT" -eq 0 ] && [ "$TMUX_PRESENT" -eq 0 ]; then
    if [ "$OS" = "Darwin" ]; then
      warn "Neither hc nor tmux is on PATH. Install tmux ('brew install tmux') or Herdr Core (hc) for live browser terminals."
    else
      warn "Neither hc nor tmux is on PATH. Install tmux ('sudo apt install tmux') or Herdr Core (hc) for live browser terminals."
    fi
  fi
else
  if [ "$HC_PRESENT" -eq 0 ] && [ "$TMUX_PRESENT" -eq 0 ]; then
    say "Neither hc (Herdr Core, for live browser terminals) nor tmux is installed yet."
  fi
  prompt_value "Terminal multiplexer to configure (hc or tmux)" "$DEFAULT_BACKEND"
  case "$PROMPT_VAL" in
    hc|tmux) CHOSEN_BACKEND="$PROMPT_VAL" ;;
    *)
      warn "Unknown multiplexer '$PROMPT_VAL'; using '$DEFAULT_BACKEND'."
      CHOSEN_BACKEND="$DEFAULT_BACKEND"
      ;;
  esac
fi

if [ "$CHOSEN_BACKEND" = "hc" ]; then
  if [ "$HC_PRESENT" -eq 1 ]; then
    if hc_server_running; then
      ok "hc server is running"
    else
      warn "hc server does not appear to be running. Start it with: hc server start"
    fi
  elif [ "$YES" -eq 0 ]; then
    warn "Herdr Core (hc) is not on PATH yet — install hc onto PATH to use live browser terminals."
    if confirm "Switch to tmux instead (you can switch back anytime with 'cuddy config set --terminal_backend hc')?"; then
      CHOSEN_BACKEND="tmux"
    else
      warn "Keeping hc selected. Install hc onto PATH afterwards, or switch later with 'cuddy config set --terminal_backend tmux'."
    fi
  fi
fi

if [ "$CHOSEN_BACKEND" = "tmux" ]; then
  if [ "$TMUX_PRESENT" -eq 0 ] && [ "$YES" -eq 0 ]; then
    if [ "$OS" = "Darwin" ]; then
      if has brew; then
        if confirm "Install tmux via 'brew install tmux'?"; then
          brew install tmux || warn "brew install tmux failed; continuing anyway."
        fi
      else
        warn "Homebrew not found. Install tmux manually (install Homebrew from https://brew.sh, then 'brew install tmux')."
      fi
    elif has apt-get; then
      if confirm "Install tmux via 'sudo apt-get install -y tmux'?"; then
        (sudo apt-get update && sudo apt-get install -y tmux) || warn "apt-get install tmux failed; continuing anyway."
      fi
    else
      warn "Install tmux with your package manager (e.g. 'sudo dnf install -y tmux' or 'sudo pacman -S tmux')."
    fi
    if has tmux; then
      TMUX_PRESENT=1
      TMUX_VER="$(tmux -V 2>/dev/null | head -n1 || true)"
      ok "tmux installed${TMUX_VER:+ ($TMUX_VER)}"
    else
      warn "tmux is not on PATH yet — workspaces and the Chrome extension still install cleanly; install tmux before launching agents."
    fi
  elif [ "$TMUX_PRESENT" -eq 1 ]; then
    ok "selected tmux as terminal multiplexer"
  fi
fi

# ── 4. Caddy (optional — never fatal) ──────────────────────────────────────────
if has caddy; then
  ok "caddy present ($(caddy version 2>/dev/null | awk '{print $1}' || echo ok))"
else
  say "caddy not found (optional — only needed for *.dev.localhost URLs)"
  if [ "$YES" -eq 1 ]; then
    warn "Skipping optional Caddy install under --yes. Workspaces and the Chrome extension still work; Caddy is only needed for *.dev.localhost URLs."
  else
    if [ "$OS" = "Darwin" ]; then
      if has brew; then
        if confirm "Install optional Caddy via 'brew install caddy'?"; then
          brew install caddy || warn "brew install caddy failed; continuing without Caddy."
        else
          warn "Skipping Caddy. Workspaces and the Chrome extension still work; Caddy is only needed for *.dev.localhost URLs."
        fi
      else
        warn "Homebrew not found; skipping optional Caddy install. Workspaces and the Chrome extension still work; Caddy is only needed for *.dev.localhost URLs."
      fi
    else
      if has apt-get; then
        if confirm "Install optional Caddy via the official Cloudsmith apt repo (uses sudo)?"; then
          (
            sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
            curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
              | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
            curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
              | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
            sudo apt-get update
            sudo apt-get install -y caddy
          ) || warn "Caddy install did not complete; continuing without Caddy."
        else
          warn "Skipping Caddy. Workspaces and the Chrome extension still work; Caddy is only needed for *.dev.localhost URLs."
        fi
      else
        warn "No apt-get found; skipping optional Caddy install. Workspaces and the Chrome extension still work; Caddy is only needed for *.dev.localhost URLs (https://caddyserver.com/docs/install)."
      fi
    fi
    if has caddy; then
      ok "caddy installed ($(caddy version 2>/dev/null | awk '{print $1}' || echo ok))"
    fi
  fi
fi

# ── 5. GitHub CLI (optional — never fatal) ─────────────────────────────────────
if has gh; then
  GH_VER="$(gh --version 2>/dev/null | head -n1 | awk '{print $3}' || true)"
  ok "gh present${GH_VER:+ ($GH_VER)}"
else
  if [ "$YES" -eq 1 ]; then
    warn "gh (GitHub CLI) not found (optional — enables PR/review status). Install later: https://cli.github.com"
  else
    say "gh (GitHub CLI) not found (optional — enables PR and review status)"
    if [ "$OS" = "Darwin" ] && has brew; then
      if confirm "Install optional GitHub CLI via 'brew install gh'?"; then
        brew install gh || warn "brew install gh failed; continuing without gh."
      else
        warn "Skipping gh (PR/review status stays off until gh is installed and authenticated with 'gh auth login')."
      fi
    elif [ "$OS" = "Linux" ] && has apt-get; then
      if confirm "Install optional GitHub CLI via 'sudo apt-get install -y gh'?"; then
        (sudo apt-get update && sudo apt-get install -y gh) || warn "apt-get install gh failed; continuing without gh."
      else
        warn "Skipping gh. Install later ('sudo apt install gh' or https://cli.github.com) and run 'gh auth login'."
      fi
    else
      warn "Optional: install GitHub CLI (https://cli.github.com) and run 'gh auth login' for PR/review status."
    fi
    if has gh; then
      ok "gh installed (run 'gh auth login' when ready)"
    fi
  fi
fi

# ── 6. Agent CLIs (informational) ──────────────────────────────────────────────
FOUND_AGENTS=""
for agent_cli in claude codex agy pi; do
  if has "$agent_cli"; then
    FOUND_AGENTS="${FOUND_AGENTS:+$FOUND_AGENTS }$agent_cli"
  fi
done
if [ -n "$FOUND_AGENTS" ]; then
  ok "agent CLIs detected: $FOUND_AGENTS"
else
  warn "no agent CLIs (claude, codex, agy, pi) found on PATH yet — install one when you're ready to launch agents"
fi

# ── 7. Symlink the binary into ~/.local/bin ────────────────────────────────────
mkdir -p "$BIN_DEST_DIR"
if [ -L "$BIN_DEST" ] && [ "$(readlink "$BIN_DEST")" = "$BIN_SRC" ]; then
  ok "symlink already in place: $BIN_DEST → $BIN_SRC"
elif [ -e "$BIN_DEST" ] || [ -L "$BIN_DEST" ]; then
  warn "$BIN_DEST exists and is not the expected symlink"
  if confirm "Replace it with a symlink to $BIN_SRC?"; then
    ln -sf "$BIN_SRC" "$BIN_DEST"
    ok "symlinked $BIN_DEST → $BIN_SRC"
  else
    die "Refusing to clobber $BIN_DEST."
  fi
else
  ln -s "$BIN_SRC" "$BIN_DEST"
  ok "symlinked $BIN_DEST → $BIN_SRC"
fi

# ── 8. Wire the shell wrapper into rc files ────────────────────────────────────
USER_SHELL="${SHELL:-}"
WANT_CREATE_ZSHRC=0
WANT_CREATE_BASHRC=0
case "$USER_SHELL" in
  */zsh)  [ ! -f "$HOME/.zshrc" ] && WANT_CREATE_ZSHRC=1 ;;
  */bash) [ ! -f "$HOME/.bashrc" ] && WANT_CREATE_BASHRC=1 ;;
esac
if [ "$OS" = "Darwin" ] && [ ! -f "$HOME/.zshrc" ] && [ ! -f "$HOME/.bashrc" ]; then
  WANT_CREATE_ZSHRC=1
fi

print_rc_block() {
  local shell="$1"
  printf '%s\n' "$MARKER_BEGIN"
  printf '# Ensures ~/.local/bin (and ~/.bun/bin if present) is on PATH and loads the cuddy cd wrapper.\n'
  printf '# Edit at your own risk — `./uninstall.sh` keys off these markers.\n'
  printf 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n'
  printf 'if [ -d "$HOME/.bun/bin" ]; then case ":$PATH:" in *":$HOME/.bun/bin:"*) ;; *) export PATH="$HOME/.bun/bin:$PATH" ;; esac; fi\n'
  printf 'eval "$(cuddy completion %s)"\n' "$shell"
  printf '%s\n' "$MARKER_END"
}

write_rc_block() {
  local rc="$1" shell="$2" allow_create="${3:-0}"
  if [ ! -f "$rc" ]; then
    if [ "$allow_create" -ne 1 ]; then
      return 0
    fi
    if ! confirm "Create ${rc/#$HOME/~} and add cuddy shell wrapper?"; then
      warn "Skipping ${rc/#$HOME/~}. To activate manually, add ~/.local/bin to PATH and: eval \"\$(cuddy completion $shell)\""
      return 0
    fi
    print_rc_block "$shell" > "$rc"
    ok "created ${rc/#$HOME/~} with cuddy block"
    return 0
  fi

  if grep -qF "$MARKER_BEGIN" "$rc"; then
    ok "${rc/#$HOME/~} already has cuddy block"
    return 0
  fi
  if ! confirm "Append cuddy shell wrapper to ${rc/#$HOME/~}?"; then
    warn "Skipping ${rc/#$HOME/~}. To activate manually, add: eval \"\$(cuddy completion $shell)\""
    return 0
  fi
  {
    printf '\n'
    print_rc_block "$shell"
  } >> "$rc"
  ok "appended cuddy block to ${rc/#$HOME/~}"
}

write_rc_block "$HOME/.zshrc"  zsh  "$WANT_CREATE_ZSHRC"
write_rc_block "$HOME/.bashrc" bash "$WANT_CREATE_BASHRC"
# macOS login shells (Terminal.app) read ~/.bash_profile, not ~/.bashrc.
if [ "$OS" = "Darwin" ]; then
  write_rc_block "$HOME/.bash_profile" bash 0
fi

# ── 9. Install dependencies & build Chrome extension ───────────────────────────
say "installing dependencies"
(cd "$REPO_ROOT" && bun install --silent)
ok "dependencies installed"

if [ -f "$REPO_ROOT/extension/build.ts" ]; then
  say "building Chrome Canvas extension"
  (cd "$REPO_ROOT" && bun extension/build.ts >/dev/null)
  ok "built Chrome extension -> $REPO_ROOT/extension/dist"
fi

# ── 10. Core settings (~/.cuddy/config.yaml) ───────────────────────────────────
CUR_ORG="cuddy"
CUR_BASE_DOMAIN="dev.localhost"
CUR_BACKEND="hc"
CUR_SERVE_HOST="127.0.0.1"
CONFIG_HAS_BACKEND=0
EXISTING_BACKEND_INFO="$(cd "$REPO_ROOT" && read_yaml_backend "$CONFIG_FILE")"
if [ -n "$EXISTING_BACKEND_INFO" ]; then
  IFS=$'\t' read -r CONFIG_HAS_BACKEND _ <<< "$EXISTING_BACKEND_INFO"
fi

CONFIG_JSON="$("$BIN_SRC" config show --json 2>/dev/null || true)"
if [ -n "$CONFIG_JSON" ]; then
  PARSED_CFG="$(printf '%s' "$CONFIG_JSON" | bun -e '
    const text = await new Response(Bun.stdin.stream()).text();
    try {
      const data = JSON.parse(text);
      const c = data?.config ?? {};
      const clean = (v: unknown, d: string) => (typeof v === "string" && v && !/[\r\n\t]/.test(v) ? v : d);
      console.log([
        clean(c.org, "cuddy"),
        clean(c.base_domain, "dev.localhost"),
        clean(c.terminal_backend, "hc"),
        clean(c.serve_host, "127.0.0.1"),
      ].join("\t"));
    } catch {}
  ' 2>/dev/null || true)"
  if [ -n "$PARSED_CFG" ]; then
    IFS=$'\t' read -r CUR_ORG CUR_BASE_DOMAIN CUR_BACKEND CUR_SERVE_HOST <<< "$PARSED_CFG"
  fi
fi

if [ "$YES" -eq 1 ]; then
  if [ "$CONFIG_HAS_BACKEND" -eq 0 ] && [ "$CHOSEN_BACKEND" != "$CUR_BACKEND" ]; then
    if "$BIN_SRC" config set --terminal_backend "$CHOSEN_BACKEND" >/dev/null 2>&1; then
      ok "configured terminal_backend=$CHOSEN_BACKEND in ${CONFIG_FILE/#$HOME/~}"
    else
      warn "Could not set terminal_backend=$CHOSEN_BACKEND in ${CONFIG_FILE/#$HOME/~} (run 'cuddy config set --terminal_backend $CHOSEN_BACKEND' later)."
    fi
  fi
else
  say "Core settings (${CONFIG_FILE/#$HOME/~})"

  # terminal_backend (selected in step 3)
  if [ "$CHOSEN_BACKEND" != "$CUR_BACKEND" ]; then
    if "$BIN_SRC" config set --terminal_backend "$CHOSEN_BACKEND" >/dev/null; then
      ok "set terminal_backend=$CHOSEN_BACKEND"
    else
      warn "Could not set terminal_backend=$CHOSEN_BACKEND (run 'cuddy config set --terminal_backend $CHOSEN_BACKEND' later)."
    fi
  else
    ok "terminal_backend: $CUR_BACKEND"
  fi

  # org (ticket slug prefix)
  prompt_value "Ticket slug prefix (org)" "$CUR_ORG"
  NEW_ORG="$PROMPT_VAL"
  if [ "$NEW_ORG" != "$CUR_ORG" ]; then
    if "$BIN_SRC" config set --org "$NEW_ORG" >/dev/null; then
      ok "set org=$NEW_ORG"
    else
      warn "Could not set org='$NEW_ORG' (must be lowercase letters, digits, and dashes). Set later with: cuddy config set --org <name>"
    fi
  else
    ok "org: $CUR_ORG"
  fi

  # base_domain (only prompt if Caddy is present)
  if has caddy; then
    prompt_value "Caddy base domain (base_domain)" "$CUR_BASE_DOMAIN"
    NEW_DOMAIN="$PROMPT_VAL"
    if [ "$NEW_DOMAIN" != "$CUR_BASE_DOMAIN" ]; then
      if "$BIN_SRC" config set --base_domain "$NEW_DOMAIN" >/dev/null; then
        ok "set base_domain=$NEW_DOMAIN"
      else
        warn "Could not set base_domain='$NEW_DOMAIN'. Set later with: cuddy config set --base_domain <domain>"
      fi
    else
      ok "base_domain: $CUR_BASE_DOMAIN"
    fi
  fi

  # serve_host (file-only setting: 127.0.0.1 local-only vs 0.0.0.0 LAN)
  if [ "$CUR_SERVE_HOST" = "0.0.0.0" ]; then
    ok "serve_host: 0.0.0.0 (LAN access already enabled in ${CONFIG_FILE/#$HOME/~})"
  else
    if confirm "Allow LAN access to cuddy serve (set serve_host: 0.0.0.0; default is local-only 127.0.0.1)?"; then
      if (cd "$REPO_ROOT" && bun -e 'import { saveUserConfig } from "./src/core/user-config.ts"; saveUserConfig({ serve_host: "0.0.0.0" });') >/dev/null 2>&1; then
        CUR_SERVE_HOST="0.0.0.0"
        ok "set serve_host=0.0.0.0 in ${CONFIG_FILE/#$HOME/~}"
      else
        warn "Could not update serve_host automatically. Add 'serve_host: 0.0.0.0' to ${CONFIG_FILE/#$HOME/~}."
      fi
    else
      ok "serve_host: $CUR_SERVE_HOST (local only — add 'serve_host: 0.0.0.0' to ${CONFIG_FILE/#$HOME/~} later for LAN access)"
    fi
  fi
fi

# ── 11. Enable automatic background service (systemd on Linux, launchd on macOS) ─
SERVICE_ENABLED=0

if [ "$OS" = "Linux" ] && has systemctl && systemctl --user show-environment >/dev/null 2>&1; then
  if [ -n "${CUDDY_HOME:-}" ] && [ "$CUDDY_HOME" != "$HOME" ]; then
    warn "CUDDY_HOME ($CUDDY_HOME) differs from HOME ($HOME); skipping systemd user service setup so the real user service is not touched."
  else
    UNIT_FILE="$HOME/.config/systemd/user/$UNIT_NAME"
    LOADED_UNIT="$(systemctl --user show -p FragmentPath --value "$UNIT_NAME" 2>/dev/null || true)"
    LOADED_EXEC="$(systemctl --user show -p ExecStart --value "$UNIT_NAME" 2>/dev/null || true)"
    LOADED_DROPINS="$(systemctl --user show -p DropInPaths --value "$UNIT_NAME" 2>/dev/null || true)"
    UNIT_OWNED=1
    OTHER_UNIT_DESC=""
    if [ -f "$UNIT_FILE" ] && ! grep -qxF "ExecStart=\"$BIN_SRC\" serve" "$UNIT_FILE"; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="$(grep -m1 '^ExecStart=' "$UNIT_FILE" || echo "$UNIT_FILE")"
    elif [ -n "$LOADED_UNIT" ] && [ "$LOADED_UNIT" != "$UNIT_FILE" ]; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="loaded unit at $LOADED_UNIT"
    elif [ -n "$LOADED_DROPINS" ] || { [ -d "${UNIT_FILE}.d" ] && ls "${UNIT_FILE}.d"/*.conf >/dev/null 2>&1; }; then
      UNIT_OWNED=0
      OTHER_UNIT_DESC="systemd drop-in overrides"
    elif [ -n "$LOADED_EXEC" ]; then
      case "$LOADED_EXEC" in
        *"{ path=$BIN_SRC ; argv[]=$BIN_SRC serve ;"*) ;;
        *) UNIT_OWNED=0; OTHER_UNIT_DESC="running $LOADED_EXEC" ;;
      esac
    fi

    PROCEED_SERVICE=0
    if [ "$UNIT_OWNED" -eq 0 ]; then
      warn "Existing $UNIT_NAME points at another checkout or custom drop-in ($OTHER_UNIT_DESC)."
      if [ "$YES" -eq 1 ]; then
        warn "Leaving $UNIT_FILE alone (--yes never repoints a service owned by another checkout or drop-in). Run ./install.sh interactively to replace it."
      elif confirm "Replace existing $UNIT_NAME ($OTHER_UNIT_DESC) with $BIN_SRC and restart it?"; then
        PROCEED_SERVICE=1
      else
        warn "Leaving existing $UNIT_NAME alone."
      fi
    else
      if confirm "Install and enable the cuddy background service ($UNIT_NAME on ${CUR_SERVE_HOST}:8558)?"; then
        PROCEED_SERVICE=1
      else
        warn "Skipped $UNIT_NAME. Enable later with: cuddy serve install && systemctl --user enable --now cuddy"
      fi
    fi

    if [ "$PROCEED_SERVICE" -eq 1 ]; then
      if "$BIN_SRC" serve install >/dev/null 2>&1; then
        systemctl --user daemon-reload || true
        RELOADED_EXEC="$(systemctl --user show -p ExecStart --value "$UNIT_NAME" 2>/dev/null || true)"
        RELOADED_DROPINS="$(systemctl --user show -p DropInPaths --value "$UNIT_NAME" 2>/dev/null || true)"
        if [ -n "$RELOADED_DROPINS" ]; then
          warn "Skipped starting $UNIT_NAME: systemd drop-in overrides ($RELOADED_DROPINS) remain active after daemon-reload."
        elif [ -n "$RELOADED_EXEC" ] && case "$RELOADED_EXEC" in *"{ path=$BIN_SRC ; argv[]=$BIN_SRC serve ;"*) false ;; *) true ;; esac; then
          warn "Skipped starting $UNIT_NAME: reloaded ExecStart ($RELOADED_EXEC) does not match $BIN_SRC serve."
        else
          systemctl --user enable "$UNIT_NAME" >/dev/null 2>&1 || true
          if systemctl --user is-active --quiet "$UNIT_NAME"; then
            if systemctl --user restart "$UNIT_NAME"; then
              ok "updated and restarted $UNIT_NAME (enabled at login)"
              SERVICE_ENABLED=1
            else
              warn "Couldn't restart $UNIT_NAME (systemctl --user status $UNIT_NAME; journalctl --user -u $UNIT_NAME)."
            fi
          elif systemctl --user start "$UNIT_NAME"; then
            ok "enabled and started $UNIT_NAME (starts automatically at login)"
            SERVICE_ENABLED=1
          else
            warn "Couldn't start $UNIT_NAME (systemctl --user status $UNIT_NAME; journalctl --user -u $UNIT_NAME)."
          fi
          if [ -d /var/lib/systemd/linger ] && [ ! -e "/var/lib/systemd/linger/$(id -un)" ]; then
            warn "linger is off for $(id -un); run 'loginctl enable-linger' to keep $UNIT_NAME running after logout"
          fi
        fi
      else
        warn "Skipped $UNIT_NAME (if migrations are pending, run 'cuddy db backup && cuddy db rehearse && cuddy db migrate', then 'cuddy serve install && systemctl --user enable --now cuddy')."
      fi
    fi
  fi
elif [ "$OS" = "Darwin" ]; then
  if [ -n "${CUDDY_HOME:-}" ] && [ "$CUDDY_HOME" != "$HOME" ]; then
    warn "CUDDY_HOME ($CUDDY_HOME) differs from HOME ($HOME); skipping launchd LaunchAgent setup so the real user service is not touched."
  elif ! has launchctl; then
    warn "launchctl not found; start the hub manually with: cuddy serve"
  else
    PLIST_FILE="$HOME/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist"
    LAUNCH_UID="$(id -u)"
    BIN_SRC_XML="$(xml_escape "$BIN_SRC")"
    PLIST_OWNED=1
    OTHER_PLIST_DESC=""
    if [ -f "$PLIST_FILE" ] && ! grep -qF "<string>${BIN_SRC_XML}</string>" "$PLIST_FILE"; then
      PLIST_OWNED=0
      OTHER_PLIST_DESC="$(awk '/<key>ProgramArguments<\/key>/{f=1;next} f && /<string>/{gsub(/.*<string>|<\/string>.*/, ""); print; exit}' "$PLIST_FILE" 2>/dev/null || echo "$PLIST_FILE")"
      [ -n "$OTHER_PLIST_DESC" ] || OTHER_PLIST_DESC="$PLIST_FILE"
    else
      # Also verify any already-loaded LaunchAgent under this label (even if the expected plist is absent).
      LOADED_AGENT="$(launchctl print "gui/${LAUNCH_UID}/${LAUNCH_AGENT_LABEL}" 2>/dev/null || true)"
      if [ -n "$LOADED_AGENT" ]; then
        LOADED_PATH="$(printf '%s\n' "$LOADED_AGENT" | awk -F' = ' '/^[[:space:]]*path = / {print $2; exit}')"
        LOADED_PROG="$(printf '%s\n' "$LOADED_AGENT" | awk -F' = ' '/^[[:space:]]*program = / {print $2; exit}')"
        if [ -n "$LOADED_PROG" ] && [ "$LOADED_PROG" != "$BIN_SRC" ]; then
          PLIST_OWNED=0
          OTHER_PLIST_DESC="loaded program $LOADED_PROG"
        elif [ -n "$LOADED_PATH" ] && [ "$LOADED_PATH" != "$PLIST_FILE" ]; then
          PLIST_OWNED=0
          OTHER_PLIST_DESC="loaded plist $LOADED_PATH"
        fi
      fi
    fi

    PROCEED_SERVICE=0
    if [ "$PLIST_OWNED" -eq 0 ]; then
      warn "Existing ${LAUNCH_AGENT_LABEL}.plist points at another checkout ($OTHER_PLIST_DESC)."
      if [ "$YES" -eq 1 ]; then
        warn "Leaving $PLIST_FILE alone (--yes never repoints a LaunchAgent owned by another checkout). Run ./install.sh interactively to replace it."
      elif confirm "Replace existing ${LAUNCH_AGENT_LABEL}.plist ($OTHER_PLIST_DESC) with $BIN_SRC and reload it?"; then
        PROCEED_SERVICE=1
      else
        warn "Leaving existing ${LAUNCH_AGENT_LABEL}.plist alone."
      fi
    else
      if confirm "Install and enable the cuddy background LaunchAgent (${LAUNCH_AGENT_LABEL} on ${CUR_SERVE_HOST}:8558)?"; then
        PROCEED_SERVICE=1
      else
        warn "Skipped ${LAUNCH_AGENT_LABEL} LaunchAgent. Start manually with: cuddy serve"
      fi
    fi

    if [ "$PROCEED_SERVICE" -eq 1 ]; then
      if "$BIN_SRC" serve install >/dev/null 2>&1; then
        # launchctl bootout tears down running services asynchronously; wait until
        # launchd drops the job before calling bootstrap, otherwise macOS returns
        # "Bootstrap failed: 5: Input/output error".
        if launchctl print "gui/${LAUNCH_UID}/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then
          launchctl bootout "gui/${LAUNCH_UID}/${LAUNCH_AGENT_LABEL}" 2>/dev/null \
            || launchctl bootout "gui/${LAUNCH_UID}" "$PLIST_FILE" 2>/dev/null || true
          wait_i=0
          while [ "$wait_i" -lt 25 ] && launchctl print "gui/${LAUNCH_UID}/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; do
            sleep 0.2
            wait_i=$((wait_i + 1))
          done
          sleep 0.2
        fi
        launchctl enable "gui/${LAUNCH_UID}/${LAUNCH_AGENT_LABEL}" 2>/dev/null || true
        BOOT_OK=0
        for boot_try in 1 2 3; do
          if [ "$boot_try" -lt 3 ]; then
            if launchctl bootstrap "gui/${LAUNCH_UID}" "$PLIST_FILE" 2>/dev/null; then
              BOOT_OK=1
              break
            fi
            sleep 0.5
          else
            if launchctl bootstrap "gui/${LAUNCH_UID}" "$PLIST_FILE"; then
              BOOT_OK=1
            fi
          fi
        done
        if [ "$BOOT_OK" -eq 1 ]; then
          ok "installed and started ${LAUNCH_AGENT_LABEL} LaunchAgent (starts automatically at login)"
          SERVICE_ENABLED=1
        else
          warn "Could not load $PLIST_FILE with launchctl. Start manually with: cuddy serve"
        fi
      else
        warn "Skipped ${LAUNCH_AGENT_LABEL} LaunchAgent (if migrations are pending, run 'cuddy db backup && cuddy db rehearse && cuddy db migrate', then 'cuddy serve install')."
      fi
    fi
  fi
fi

# ── done ───────────────────────────────────────────────────────────────────────
echo
ok "cuddy installed."
echo
echo "Next steps:"
echo "  1. Reload your shell:     exec \$SHELL"
if [ "$CUR_SERVE_HOST" = "0.0.0.0" ]; then
  HUB_URL_DESC="http://127.0.0.1:8558 (LAN enabled on 0.0.0.0:8558)"
else
  HUB_URL_DESC="http://${CUR_SERVE_HOST}:8558"
fi
if [ "$SERVICE_ENABLED" -eq 1 ]; then
  echo "  2. Hub is running:        $HUB_URL_DESC (background service enabled)"
else
  echo "  2. Start the hub:         cuddy serve  (serves $HUB_URL_DESC)"
fi
echo "  3. Load Chrome extension: open chrome://extensions → turn on Developer mode → Load unpacked → choose:"
echo "                            $REPO_ROOT/extension/dist"
echo "  4. Connect Chrome:        run 'cuddy chrome token', open the cuddy Side Panel → Settings (⚙) → paste token → Connect"
echo "                            (tip: use Saved Hubs to switch between a local Mac and a remote Linux VM)"
echo "  5. Bootstrap a project:   cd <your-project> && cuddy init"
