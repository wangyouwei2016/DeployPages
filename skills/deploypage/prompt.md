# Install DeployPage Skill

You are an AI coding agent helping the user install the `deploypage` skill.
**Do NOT clone the entire repository** — download only the `skills/deploypage` files listed below.

## 1. Check Prerequisites

Verify Node.js `>= 20.15` is available (`node -v`). All scripts use built-in Node.js modules only — **no `npm install` is required**.

## 2. Choose Target Directory

Install into the skills directory appropriate for your agent:

- Universal / `.agents` convention (recommended): `~/.agents/skills/deploypage`
- Claude Code: `~/.claude/skills/deploypage` (and optionally copy `command.md` to `~/.claude/commands/deploypage.md` if slash commands are stored separately)
- Project-local: `<project>/.agents/skills/deploypage` or `<project>/.claude/skills/deploypage`

## 3. Download Skill Files (Lightweight, ~12 Files Only)

Base URL:

`https://raw.githubusercontent.com/wangyouwei2016/DeployPages/ulises/skills/deploypage`

Files to download (12 files total):

- `SKILL.md`
- `command.md`
- `package.json`
- `scripts/list-apps.js`
- `scripts/list-versions.js`
- `scripts/publish.js`
- `scripts/rollback.js`
- `scripts/verify.js`
- `scripts/lib/api.js`
- `scripts/lib/build.js`
- `scripts/lib/config.js`
- `scripts/lib/zip.js`

You can download all 12 files in one cross-platform command using Node.js 20+ (change `SKILL_DIR` if installing to another path):

```bash
node -e '
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const base = "https://raw.githubusercontent.com/wangyouwei2016/DeployPages/ulises/skills/deploypage";
const target = process.env.SKILL_DIR || path.join(os.homedir(), ".agents", "skills", "deploypage");
const files = [
  "SKILL.md", "command.md", "package.json",
  "scripts/list-apps.js", "scripts/list-versions.js",
  "scripts/publish.js", "scripts/rollback.js", "scripts/verify.js",
  "scripts/lib/api.js", "scripts/lib/build.js", "scripts/lib/config.js", "scripts/lib/zip.js"
];
(async () => {
  for (const f of files) {
    const res = await fetch(`${base}/${f}`);
    if (!res.ok) throw new Error(`Failed to fetch ${f}: ${res.status}`);
    const dest = path.join(target, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, await res.text(), "utf8");
  }
  console.log("Installed deploypage skill to:", target);
})();
'
```

### Fallback (if `raw.githubusercontent.com` is unreachable)

Use shallow sparse checkout to fetch only `skills/deploypage` into a temporary directory, copy it to `target`, and remove the temporary directory:

```bash
TMP_DIR=$(mktemp -d)
git clone --depth=1 --filter=blob:none --sparse -b ulises https://github.com/wangyouwei2016/DeployPages.git "$TMP_DIR/repo"
git -C "$TMP_DIR/repo" sparse-checkout set skills/deploypage
mkdir -p ~/.agents/skills && cp -R "$TMP_DIR/repo/skills/deploypage" ~/.agents/skills/deploypage
rm -rf "$TMP_DIR"
```

## 4. Finish

Confirm to the user that the `deploypage` skill is installed, and tell them they can run `/deploypage` inside any frontend or static site project to configure their API Key (default console URL: `https://deploypage.weigeai.com`) and publish static sites.
