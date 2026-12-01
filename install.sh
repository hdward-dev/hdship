#!/usr/bin/env bash
# install.sh — put hdship / hdshipd where they expect to live.
#
#   ./install.sh              install (backs up anything it overwrites)
#   ./install.sh --dry-run    show what would happen
#
# Paths are fixed because the daemon and its adapters reference each other:
#   bin/                -> ~/.local/bin
#   channels/           -> ~/.local/lib/hdshipd/channels   (built-in adapters)
#   herdr-plugin/       -> ~/.herdr-plugins/hdship-notify
#   docs/agent-skill.md -> ~/.agents/skills/hdship/SKILL.md
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1

say() { printf '%s\n' "$*"; }
run() {
  if (( DRY )); then
    say "  would: $*"
  else
    "$@"
  fi
}

install_file() { # src dst [mode]
  local src="$1" dst="$2" mode="${3:-644}"
  if [[ -e "$dst" ]]; then
    if cmp -s "$src" "$dst"; then
      say "  same:    $dst"
      return 0
    fi
    say "  backup:  $dst.bak"
    run cp -p "$dst" "$dst.bak"
  fi
  say "  write:   $dst"
  run mkdir -p "$(dirname "$dst")"
  run install -m "$mode" "$src" "$dst"
}

say "hdship installer"
say ""
say "binaries:"
install_file "$HERE/bin/hdship"         "$HOME/.local/bin/hdship"         755
install_file "$HERE/bin/hdshipd"        "$HOME/.local/bin/hdshipd"        755
install_file "$HERE/bin/hdship-backend" "$HOME/.local/bin/hdship-backend" 755

say ""
say "built-in channel adapters:"
for f in "$HERE"/channels/*.mjs; do
  install_file "$f" "$HOME/.local/lib/hdshipd/channels/$(basename "$f")" 644
done

say ""
say "herdr notification plugin:"
install_file "$HERE/herdr-plugin/herdr-plugin.toml" "$HOME/.herdr-plugins/hdship-notify/herdr-plugin.toml" 644
install_file "$HERE/herdr-plugin/notify.mjs"        "$HOME/.herdr-plugins/hdship-notify/notify.mjs"        755

say ""
say "agent skill:"
install_file "$HERE/docs/agent-skill.md" "$HOME/.agents/skills/hdship/SKILL.md" 644

say ""
say "config:"
CFG="$HOME/.config/hdshipd/config.json"
if [[ -e "$CFG" ]]; then
  say "  keep:    $CFG (existing config left untouched)"
else
  say "  write:   $CFG  (from examples/config.example.json)"
  run mkdir -p "$HOME/.config/hdshipd"
  run install -m 600 "$HERE/examples/config.example.json" "$CFG"
fi

say ""
say "next steps"
say "  1. fill in ~/.config/hdshipd/config.json (feishu appId/appSecret, routes)"
say "  2. the feishu adapter needs the official SDK for its long connection (optional):"
say "       cd ~/.local/lib/hdshipd && npm i @larksuiteoapi/node-sdk"
say "  3. keep the gateway running:"
say "       hdshipd install-service && systemctl --user daemon-reload"
say "       systemctl --user enable --now hdshipd"
say "  4. check it:"
say "       hdshipd doctor && hdshipd channels && hdshipd box list"
say "  5. enable the notification plugin:"
say "       herdr plugin link ~/.herdr-plugins/hdship-notify"
