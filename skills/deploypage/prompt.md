# Install DeployPage Skill

You are an AI coding agent helping the user install the `deploypage` skill from this repository (`skills/deploypage`).

## Installation Steps

1. Locate the current repository's `skills/deploypage` directory (containing `SKILL.md`, `command.md`, `package.json`, and `scripts/`).
2. Copy the entire `skills/deploypage` directory into the user's Agent skills directory according to your agent's convention, for example:
   - Universal / `.agents` convention: `~/.agents/skills/deploypage`
   - Claude Code: `~/.claude/skills/deploypage` (and optionally copy `command.md` to `~/.claude/commands/deploypage.md` if slash commands are stored separately)
   - Project-local: `<project>/.agents/skills/deploypage` or `<project>/.claude/skills/deploypage`
3. Verify that Node.js `>= 20.15` is available (`node -v`). All scripts use built-in Node.js modules only — **no `npm install` is required**.
4. Confirm to the user that the `deploypage` skill is installed, and tell them they can run `/deploypage` inside any frontend or static site project to configure their DeployPages console URL (`apiUrl`) + API Key (`apiKey`) and publish static sites.
