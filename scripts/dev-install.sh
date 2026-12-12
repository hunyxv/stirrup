#!/usr/bin/env bash
# Build + install the VS Code extension, then print the bridge install string
# for the current commit. This is the whole daily loop.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OWNER="hunyxv"
REPO="stirrup"

SHA="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo WORKTREE)"

find_code() {
  if command -v code >/dev/null 2>&1; then
    command -v code
    return 0
  fi
  local candidates=(
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
    "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code"
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor"
  )
  for candidate in "${candidates[@]}"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

echo "==> packaging extension"
pnpm --dir "$ROOT" --filter stirrup package

VSIX="$(ls -t "$ROOT"/packages/extension/*.vsix 2>/dev/null | head -1)"
if [ -z "$VSIX" ]; then
  echo "!! no vsix produced" >&2
  exit 1
fi

if CODE_CLI="$(find_code)"; then
  echo "==> installing $VSIX via $CODE_CLI"
  "$CODE_CLI" --install-extension "$VSIX" --force
  echo "    reload the VS Code window to pick it up"
else
  echo "!! 'code' CLI not found. Install it from VS Code:"
  echo "   Command Palette -> \"Shell Command: Install 'code' command in PATH\""
  echo "   or install manually: $VSIX"
fi

cat <<EOF

==> DSH bridge install string (paste into DeepSeek Harness' Plugins page or an agent):

git+https://github.com/${OWNER}/${REPO}.git#${SHA}&path:/packages/bridge

Note: replacing an installed bundle requires restarting DeepSeek Harness.
EOF
