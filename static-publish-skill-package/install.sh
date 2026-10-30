#!/usr/bin/env bash
set -e

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SKILL_NAME="static-publish"
SKILL_SRC="$SCRIPT_DIR/$SKILL_NAME"
COMMAND_SRC="$SKILL_SRC/command.md"

usage() {
  echo "Usage: ./install.sh [skills-dir]"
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

# 安装 slash 命令（OpenCode / Claude Code），让 /static-publish 出现在命令与 /skills 列表中。
# skills 目录的上一级若存在 commands/ 则一并写入。
COMMAND_DIR="$(dirname "$TARGET")/commands"
if [ -f "$COMMAND_SRC" ]; then
  if mkdir -p "$COMMAND_DIR" 2>/dev/null; then
    cp "$COMMAND_SRC" "$COMMAND_DIR/$SKILL_NAME.md"
    echo "Installed slash command to $COMMAND_DIR/$SKILL_NAME.md"
  else
    echo "Skipped slash command (cannot create $COMMAND_DIR)"
  fi
fi

echo "Restart your agent session or run the agent's skill reload command."
echo "Then type /static-publish - it will show an interactive menu."
