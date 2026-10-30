#!/usr/bin/env bash
set -e

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SKILL_NAME="static-publish"
SKILL_SRC="$SCRIPT_DIR/$SKILL_NAME"

usage() {
  echo "Usage: ./install.sh [target-dir]"
  echo ""
  echo "Auto-detected targets (in order):"
  echo "  ./.qoder/skills"
  echo "  ./.opencode/skills"
  echo "  ./.agents/skills"
  echo "  ~/.qoder-cn/skills"
  echo "  ~/.config/opencode/skills"
  exit 1
}

detect_target() {
  if [ -d "./.qoder/skills" ]; then
    echo "./.qoder/skills"
  elif [ -d "./.opencode/skills" ]; then
    echo "./.opencode/skills"
  elif [ -d "./.agents/skills" ]; then
    echo "./.agents/skills"
  elif [ -d "$HOME/.qoder-cn/skills" ]; then
    echo "$HOME/.qoder-cn/skills"
  elif [ -d "$HOME/.config/opencode/skills" ]; then
    echo "$HOME/.config/opencode/skills"
  fi
}

TARGET="${1:-}"

if [ -z "$TARGET" ]; then
  TARGET=$(detect_target)
fi

if [ -z "$TARGET" ]; then
  echo "Error: Could not detect a supported agent skill directory."
  usage
fi

mkdir -p "$TARGET"
rm -rf "$TARGET/$SKILL_NAME"
cp -R "$SKILL_SRC" "$TARGET/$SKILL_NAME"

echo "Installed $SKILL_NAME to $TARGET/$SKILL_NAME"
echo "Restart your agent session or run the agent's skill reload command."
