# Static Publish Skill 安装包

这是一个通用的 AI agent skill，用于把本地静态站点发布到 Static Publish Platform。

## 安装方式

### 方式一：自动安装（推荐）

把压缩包解压到任意目录，然后运行：

```bash
./install.sh
```

脚本会自动检测当前项目中的 skill 目录（`.qoder/skills`、`.opencode/skills`、`.agents/skills`）或用户级目录（`~/.qoder-cn/skills`、`~/.config/opencode/skills`），并把 skill 复制过去，同时在 `commands/` 目录写入 `/static-publish` 斜杠命令，确保它出现在命令与 `/skills` 列表中。

也可以手动指定目标目录：

```bash
./install.sh /path/to/your/.qoder/skills
```

安装完成后，重启 agent 会话或运行对应的 skill 重载命令。

### 方式二：手动安装

直接把 `static-publish/` 目录复制到 agent 的 skill 目录即可：

```bash
# Qoder CLI
cp -r static-publish .qoder/skills/static-publish

# OpenCode
cp -r static-publish .opencode/skills/static-publish
```

## 使用

在 agent 中输入：

```text
/static-publish
```

首次使用会交互式引导配置 API Key，之后只需提供应用 slug 即可发布。

## 目录结构

```
static-publish/
├── SKILL.md              # skill 元信息与交互说明
└── scripts/
    ├── publish.js        # 构建 + 打包 + 发布
    ├── list-apps.js      # 列出应用
    ├── list-versions.js  # 列出版本
    ├── rollback.js       # 回滚版本
    ├── verify.js         # 验证 API Key
    └── lib/              # 公共库：配置、API、zip、构建识别
```

## 配置

默认控制台地址：`https://console.agentic-ai.ali.bba.cloud.bmw`

可通过以下方式覆盖：

- 命令行：`--api-url`、`--api-key`
- 环境变量：`STATIC_PUBLISH_API_URL`、`STATIC_PUBLISH_API_KEY`
- 配置文件：项目根目录 `.static-publish.json`

如果控制台使用自签名 HTTPS 证书，加上 `--insecure` 或设置 `STATIC_PUBLISH_INSECURE=1`。
