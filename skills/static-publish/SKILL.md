---
name: static-publish
description: Publish local static websites to a self-hosted Static Publish Platform via REST API. Detects the project tech stack, builds the output, zips it, and uploads a new version. Also supports listing apps/versions and rollback. Use when the user asks to deploy, publish, release, upload, list, or rollback a static site, or says things like "把 dist 发布到静态平台" or "回滚 my-site 到版本 2".
argument-hint: [dir] [--app <slug>] [--title <title>] [--build] [--no-build] [--insecure]
---

# Static Publish Platform Skill

把本地静态站点发布到 Static Publish Platform。核心流程：识别技术栈 → 构建 → 打包 → 发布。也支持列出应用、列出版本、回滚和验证 API Key。

默认控制台地址：`https://console.agentic-ai.ali.bba.cloud.bmw`。如果该平台使用自签名 HTTPS 证书，所有脚本调用都加上 `--insecure` 或设置 `STATIC_PUBLISH_INSECURE=1`。

## 触发示例

- `/static-publish`
- `/static-publish ./dist --app my-site`
- `把当前目录发布到静态平台`
- `列出我的应用`
- `回滚 my-site 到版本 2`

## 前置要求

- Node.js >= 20（使用内置 `fetch` / `FormData`）
- 系统已安装 `zip` 命令（Linux/macOS 自带；Windows 请使用 Git Bash / WSL）
- 有效的平台 API Key

## 交互式首次配置

如果缺少 API Key（脚本返回 `MISSING_CONFIG`），不要猜测任何值，必须按以下流程引导用户：

1. 向用户说明：
   > 首次使用 static-publish skill，需要先配置 API Key。请打开 https://console.agentic-ai.ali.bba.cloud.bmw/，登录后在「配额与 API Keys」区域点击「创建 API Key」，然后将完整的 Key 粘贴到对话里。
2. 等待用户粘贴 API Key。
3. 用 `scripts/verify.js --api-key <key> [--insecure]` 验证 Key 是否有效。
4. 验证通过后，询问用户是否将配置写入 `.static-publish.json`：
   - 是：用 Write 工具写入 `{ "apiUrl": "https://console.agentic-ai.ali.bba.cloud.bmw", "apiKey": "..." }`，并提醒用户该文件已加入 `.gitignore`，不要提交。
   - 否：仅本次会话使用，后续仍可通过环境变量或配置文件配置。

## 配置方式（优先级从高到低）

1. 命令行：`--api-url` / `--api-key`
2. 环境变量：`STATIC_PUBLISH_API_URL` / `STATIC_PUBLISH_API_KEY`
3. 项目配置文件：从当前目录向上查找 `.static-publish.json`

   ```json
   {
     "apiUrl": "https://console.agentic-ai.ali.bba.cloud.bmw",
     "apiKey": "spk_..."
   }
   ```

如未设置 API URL，skill 会默认使用 `https://console.agentic-ai.ali.bba.cloud.bmw`。

## 自签名证书

如果控制台使用自签名 HTTPS 证书：

```bash
node scripts/verify.js --insecure
STATIC_PUBLISH_INSECURE=1 node scripts/publish.js --app my-site
```

> 注意：`--insecure` 会关闭 TLS 证书校验，仅建议在可信内网或测试环境使用。

## 脚本位置

所有脚本位于 skill 目录下的 `scripts/`：

- `publish.js` — 构建、打包、发布
- `list-apps.js` — 列出应用
- `list-versions.js --app <slug>` — 列出版本
- `rollback.js --app <slug> --version <n>` — 回滚
- `verify.js` — 验证 API Key

脚本统一输出 JSON 到 stdout，错误时退出码非 0。

## 交互式主菜单

当用户只触发 `/static-publish` 或自然语言但未给出完整参数时，使用 `AskUserQuestion` 展示主菜单：

| 选项 | 后续操作 |
|------|----------|
| 发布静态站点 | 只询问应用 slug；标题默认与 slug 相同；构建输出目录由脚本自动识别（`dist`/`build`/`out` 或框架默认值）；zip 自动打包。如项目无可识别构建脚本，则使用当前目录。 |
| 列出我的应用 | 直接调用 `list-apps.js` |
| 查看应用版本 | 询问应用 slug，调用 `list-versions.js` |
| 回滚到指定版本 | 询问应用 slug 和目标版本号，调用 `rollback.js` |
| 验证 API 连接 | 直接调用 `verify.js` |

收集完必要参数后再调用对应脚本，不要提前假设任何值。发布场景下除非目录不明确，否则不再额外询问目录。

## 发布工作流

1. 解析参数与配置。
2. 如果项目根目录存在 `package.json` 且用户没有指定 `--no-build`：
   - 读取 `scripts.build` 与依赖，识别框架（Vite、CRA、Next.js、Nuxt、SvelteKit、Astro、Angular 等）。
   - 执行构建（自动选择 npm / yarn / pnpm）。
   - 切换到对应输出目录（Vite/Next.js→`dist`/`out`，详见 `scripts/lib/build.js`）。
3. 如果用户指定了 `--dir`，则优先使用该目录；未指定时由 `detectSourceDir()` 自动识别成果物目录：先按框架推断，再依次检查 `dist`/`build`/`out`，最后回退到当前目录。
4. 检查目录存在且包含静态资源。
5. 调用 `scripts/lib/zip.js` 生成 zip：
   - 按平台白名单过滤扩展名（html/css/js/json/图片/字体/音频等）。
   - 预检 2000 文件 / 200MB 解压大小 / 50MB zip 大小限制。
6. 调用平台 API：
   - `GET /api/apps` 查找应用；不存在则 `POST /api/apps` 自动创建。
   - `POST /api/apps/:slug/versions` 上传 zip（multipart，字段名 `bundle`）。
7. 读取 `GET /api/apps/config` 获取 `siteDomain`，拼接访问地址 `https://{slug}.{siteDomain}`。
8. 向用户展示版本号、URL、文件数、大小；如有被跳过的文件也一并列出。

## 常用命令

```bash
# 发布当前项目（自动识别构建）
node scripts/publish.js --app my-site --title "My Site"

# 发布指定目录，跳过构建
node scripts/publish.js --dir ./dist --app my-site --no-build

# 验证配置
node scripts/verify.js

# 列出应用
node scripts/list-apps.js

# 列出版本
node scripts/list-versions.js --app my-site

# 回滚
node scripts/rollback.js --app my-site --version 1
```

## 错误处理

脚本输出 JSON 后，根据 `code` 向用户解释：

| 错误码 | 含义 | 处理 |
|--------|------|------|
| `MISSING_CONFIG` | 缺少 API URL/Key | 引导首次配置流程 |
| `INVALID_SLUG` | slug 格式错误 | 提示规则：`^[a-z][a-z0-9-]*$` |
| `SOURCE_NOT_FOUND` / `SOURCE_NOT_DIR` | 目录不存在 | 检查路径 |
| `ZIP_ERROR` | zip 失败或超限 | 提示文件数/大小限制，建议清理 |
| `APP_ERROR` 409 | slug 被占用 | 提示更换 slug |
| `UPLOAD_ERROR` 401/403 | Key 无效或权限不足 | 提示检查 API Key |

## 安全提示

- API Key 拥有对应账号的完整 API 权限，不要提交到仓库。
- 脚本输出中不会暴露完整 API Key。
- `.static-publish.json` 必须加入 `.gitignore`。
