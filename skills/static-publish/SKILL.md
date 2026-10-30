---
name: static-publish
description: Publish local static websites to a self-hosted Static Publish Platform via REST API. Detects the project tech stack, builds the output, zips it, and uploads a new version. Also supports listing apps/versions and rollback. On every run it FIRST checks the project for .static-publish.json, validates that config is complete, interactively guides setup when missing or incomplete, then ALWAYS opens an interactive menu when the user triggers /static-publish without complete parameters. Use when the user asks to deploy, publish, release, upload, list, or rollback a static site, or says things like "把 dist 发布到静态平台" or "回滚 my-site 到版本 2".
argument-hint: [subcommand] [dir] [--app <slug>] [--title <title>] [--build] [--no-build] [--insecure]
---

# Static Publish Platform Skill

把本地静态站点发布到 Static Publish Platform。核心流程：识别技术栈 → 构建 → 打包 → 发布。也支持列出应用、列出版本、回滚和验证 API Key。

默认控制台地址：`https://console.agentic-ai.ali.bba.cloud.bmw`。如果该平台使用自签名 HTTPS 证书，所有脚本调用都加上 `--insecure` 或设置 `STATIC_PUBLISH_INSECURE=1`。

## 🚨 强制交互规则（每次触发必读）

**只要用户触发 `/static-publish` 而没有任何子命令或参数，绝对不要直接执行任何脚本。必须按以下顺序：先做「配置体检」，再展示菜单，最后等待用户选择。**

判定规则：

| 用户输入 | 行为 |
|----------|------|
| `/static-publish` | **必须展示菜单**，等待用户选择 |
| `/static-publish` + 空参数 / 只有空白 | **必须展示菜单**，等待用户选择 |
| `/static-publish publish` / `publish ./dist --app x` | 参数完整则直接执行；缺少 slug 时只问 slug |
| 自然语言"发布这个项目"（无 slug） | 展示菜单或只问 slug，不要猜测 |
| 自然语言命令已含完整参数（如"把 my-site 回滚到版本 2"） | 直接执行对应脚本 |

不允许的行为：

- ❌ 不要在没有用户选择的情况下直接跑 `publish.js` / `list-apps.js` 等任何脚本。
- ❌ 不要跳过「配置体检」——即使用户带了完整参数，也先确认 `.static-publish.json` 完整可用。
- ❌ 不要替用户猜 slug、标题、目录、版本号。
- ❌ 不要把菜单当成纯文字列表发出去就结束回合——必须调用交互工具等待真实选择。

## 🚨 启动前置：配置体检（每次执行第一步）

**在任何菜单交互或脚本调用之前，先检查项目配置。** 用户第一次（或每次）执行 `/static-publish`，都按以下顺序体检 `.static-publish.json`。

### 第 0 步：定位配置文件

从**当前项目目录**开始向上逐级查找 `.static-publish.json`（与 `scripts/lib/config.js` 的 `findConfigFile()` 行为一致，直到文件系统根目录）。同时检查环境变量兜底：

```bash
# 查找配置文件（从当前目录向上）
node -e "const {existsSync}=require('fs');const {resolve,dirname,join}=require('path');let d=resolve('.');while(true){const p=join(d,'.static-publish.json');if(existsSync(p)){console.log(p);process.exit(0)}const up=dirname(d);if(up===d)break;d=up}console.log('NOT_FOUND')"

# 环境变量兜底（未设置时输出空）
echo "STATIC_PUBLISH_API_KEY=${STATIC_PUBLISH_API_KEY:+SET} STATIC_PUBLISH_API_URL=${STATIC_PUBLISH_API_URL:-<unset>}"
```

不要跳过这一步直接跑业务脚本。

### 第 1 步：判定配置状态

按下表归类。**只有状态 A 才直接进入主菜单**，B/C/D 都必须先走交互式修复，修好之前不要发起任何发布/列表/回滚操作。

| 状态 | 情况 | 判定 |
|------|------|------|
| **A 完整** | 文件存在，且 `apiKey` 存在（`apiUrl` 可缺省，缺省时用默认控制台地址） | ✅ 进入主菜单 |
| **B 文件存在但配置不完整** | 文件存在，但缺 `apiKey`（或 `apiKey` 为空 / 仍是 `spk_...` 之类的占位符）、或 JSON 解析失败 | ⚠️ 引导交互式补全 |
| **C 文件不存在，但有环境变量** | 无文件，但 `STATIC_PUBLISH_API_KEY` 已设置 | ✅ 视为可用；用 `question` 询问是否**持久化**到 `.static-publish.json` |
| **D 文件不存在，也无环境变量** | 无文件且无 `STATIC_PUBLISH_API_KEY` | ⚠️ 首次配置引导 |

字段校验规则：

- `apiKey`：必填，非空字符串，不能包含空白；不应是占位符（如 `spk_...`、`YOUR_KEY`、`<api-key>`）。
- `apiUrl`：可选，缺省时用 `https://console.agentic-ai.ali.bba.cloud.bmw`；若存在则必须是 `http://` 或 `https://` 开头的合法 URL。
- 文件必须是合法 JSON，且是对象（不能是数组/字符串）。
- 兼容字段：`url` 等同 `apiUrl`，`key` 等同 `apiKey`（只看不改，不主动迁移）。

### 第 2 步：交互式配置引导（B / C / D）

按状态分别处理，**每一轮都用 `question` 交互，不要用纯文字列表了事**。

#### 状态 D —— 首次配置（无文件、无环境变量）

1. 先用 `question` 告知并提供选项：

   ```
   question({
     header: "static-publish",
     question: "未检测到 .static-publish.json，首次使用需要配置 API Key。是否现在配置？",
     options: [
       { label: "现在配置 API Key", description: "打开控制台创建 Key 后粘贴给我（推荐）" },
       { label: "我有现成的 API Key", description: "直接把 Key 粘贴在下一条消息" },
       { label: "稍后再说", description: "本次跳过配置，仅查看帮助/菜单" }
     ]
   })
   ```

2. 选「现在配置」或「我有现成的」→ 输出获取 Key 的步骤：
   > 打开 https://console.agentic-ai.ali.bba.cloud.bmw/ → 登录 → 「配额与 API Keys」→「创建 API Key」→ 复制完整 Key 并粘贴到对话。

3. 用户粘贴 Key 后：
   - 先执行 `node scripts/verify.js --api-key <key> [--insecure]` 校验。
   - **校验失败**：用 `question` 提供 `{ 重新输入 Key, 检查控制台地址(自定义 apiUrl), 跳过 }`，不要直接写坏配置。
   - **校验成功**：用 `question` 询问写入位置：

     ```
     question({
       header: "保存配置",
       question: "API Key 验证通过。要保存到哪个位置？",
       options: [
         { label: "项目根目录 .static-publish.json", description: "当前项目专属，已加入 .gitignore（推荐）" },
         { label: "仅本次会话", description: "不落盘，下次仍需重新输入" }
       ]
     })
     ```

4. 落盘时用 Write 工具写入项目根目录 `.static-publish.json`：

   ```json
   { "apiUrl": "https://console.agentic-ai.ali.bba.cloud.bmw", "apiKey": "spk_..." }
   ```

   写入后提醒：该文件已在 `.gitignore` 中，切勿提交；并复查一次（再次执行第 0/1 步确认状态变为 A）。

#### 状态 B —— 文件存在但配置不完整

1. 先诊断并**明确告诉用户缺什么**（文件路径 + 具体缺陷），例如：
   > 检测到 `./.static-publish.json`，但缺少 `apiKey`（或 JSON 格式有误：`xxx`）。
2. 用 `question` 提供修复选项：

   ```
   question({
     header: "补全配置",
     question: ".static-publish.json 配置不完整（<具体原因>），如何处理？",
     options: [
       { label: "粘贴 API Key 补全", description: "保留现有 apiUrl，只补 apiKey（推荐）" },
       { label: "重新完整填写", description: "同时设置 apiUrl 和 apiKey" },
       { label: "改用环境变量", description: "不改文件，改为提供命令供你设置 STATIC_PUBLISH_API_KEY" },
       { label: "跳过", description: "本次不使用发布功能" }
     ]
   })
   ```

3. 「粘贴补全」：
   - **先读现有文件内容**，保留已有字段（尤其 `apiUrl`），只合并修正 `apiKey` / 修复 JSON 语法。
   - 用 Write 覆盖写回，不要整份丢弃用户已有配置。
   - 再次 `verify.js` 校验成功后，复查状态回到 A。
4. 「重新完整填写」：重新走 D 的步骤 2-4。
5. 「改用环境变量」：给出可直接执行的设置命令（注意 shell 差异），并说明只对当前终端/会话生效。
6. 任何写入操作前，提醒 `.static-publish.json` 属于密钥文件，不能提交。

#### 状态 C —— 无文件但有环境变量

用 `question` 询问是否持久化：

```
question({
  header: "持久化配置",
  question: "检测到环境变量 STATIC_PUBLISH_API_KEY 可用。是否写入项目 .static-publish.json 方便下次直接使用？",
  options: [
    { label: "写入 .static-publish.json", description: "下次无需再配环境变量（推荐）" },
    { label: "保持仅环境变量", description: "不写文件，继续使用环境变量" }
  ]
})
```

选择写入时，用 `verify.js` 校验后写入；**写入文件中不要回显完整 Key**，只在最终回复中显示掩码（如 `spk_...abcd`）。

### 第 3 步：校验（可选但推荐）

配置处于 A 后，如用户此前从未验证过连接，可顺手跑一次 `node scripts/verify.js [--insecure]`，把用户信息（邮箱）反馈给用户；失败则回到第 2 步相应分支。**校验失败时不要继续发布流程。**

### 配置检查产出格式

完成体检后，用一行简短状态告知用户，再进入菜单，例如：

- ✅ `已读取配置：./.static-publish.json（apiUrl: 默认控制台）` → 直接弹主菜单
- ⚠️ `配置不完整：缺少 apiKey，已进入补全流程`
- 🆕 `未找到配置，进入首次配置引导`

## 交互式主菜单（每次 `/static-publish` 必现）

当用户只输入 `/static-publish`（或参数不完整）时，**第一件事就是调用交互工具**（OpenCode / Claude Code 用 `question` 工具；不支持交互工具的环境则在回复末尾输出编号菜单并明确写"请回复编号 1-6"），展示下列菜单。

### 调用方式示例

```
question({
  header: "static-publish",
  question: "静态发布平台 — 请选择要执行的操作：",
  options: [
    { label: "发布静态站点",   description: "检测技术栈 → 构建 → 打包 → 上传新版本" },
    { label: "列出我的应用",   description: "查看当前账号下所有应用及访问地址" },
    { label: "查看应用版本",   description: "选择应用后列出其历史版本" },
    { label: "回滚到指定版本", description: "选择应用和目标版本号后切换 current 指针" },
    { label: "验证 API 连接",  description: "校验 API Key / 控制台地址是否可用" },
    { label: "首次配置 API Key", description: "尚未配置 Key，或 Key 失效时重新配置" }
  ]
})
```

### 菜单选项与后续动作

| # | 选项 | 后续交互 | 执行脚本 |
|---|------|----------|----------|
| 1 | 发布静态站点 | 只问应用 slug（标题默认 = slug；构建目录自动识别） | `scripts/publish.js` |
| 2 | 列出我的应用 | 无需追问 | `scripts/list-apps.js` |
| 3 | 查看应用版本 | 问应用 slug（可先用 `list-apps.js` 帮用户选） | `scripts/list-versions.js --app <slug>` |
| 4 | 回滚到指定版本 | 问应用 slug + 目标版本号 | `scripts/rollback.js --app <slug> --version <n>` |
| 5 | 验证 API 连接 | 无需追问 | `scripts/verify.js` |
| 6 | 首次配置 API Key | 走下面的「交互式首次配置」流程 | `scripts/verify.js --api-key <key>` |

### 二级交互

用户选定主菜单项后，再按需发起第二轮 `question` 或直接追问：

- **发布**：
  - slug 未知？→ 先先跑 `list-apps.js`，用 `question` 让用户从已有应用中选择，或提供"新建应用"输入框。
  - 标题？→ 默认等于 slug，仅在用户主动想改时追问。
  - 目录？→ 默认由 `detectSourceDir()` 自动识别，目录不明确时才问。
  - 构建方式？→ 默认自动构建，用户明确说"已构建好"才用 `--no-build`。
- **查看版本 / 回滚**：先确认 slug，再用 `question` 列出该应用已有版本供用户选择目标版本号。

### 执行后的确认交互

脚本执行完成后，用 `question` 询问下一步：

- 发布成功后：`{ "继续发布下一个应用", "查看该应用版本", "打开访问地址", "结束" }`
- 版本列表 / 回滚完成后：`{ "继续查看其他应用", "回滚到其他版本", "结束" }`
- 任何步骤报错：`{ "按提示修复后重试", "修改参数重试", "查看帮助", "结束" }`

## 触发示例

```text
/static-publish                          → 展示主菜单
/static-publish publish ./dist --app my-site   → 直接发布 dist
/static-publish list                     → 列出应用
/static-publish versions --app my-site   → 列出 my-site 版本
/static-publish rollback --app my-site --version 2 → 直接回滚
/static-publish verify                   → 验证连接
/static-publish setup                    → 首次配置
```

自然语言同样适用：`把当前目录发布到静态平台`、`列出我的应用`、`回滚 my-site 到版本 2`。

## 前置要求

- Node.js >= 20（使用内置 `fetch` / `FormData`）
- 系统已安装 `zip` 命令（Linux/macOS 自带；Windows 请使用 Git Bash / WSL）
- 有效的平台 API Key

## 交互式首次配置

如果缺少 API Key（脚本返回 `MISSING_CONFIG`），或用户选择菜单第 6 项，按「启动前置：配置体检」中 **状态 D** 的交互流程引导。核心步骤不变：

1. 向用户说明：
   > 首次使用 static-publish skill，需要先配置 API Key。请打开 https://console.agentic-ai.ali.bba.cloud.bmw/，登录后在「配额与 API Keys」区域点击「创建 API Key」，然后将完整的 Key 粘贴到对话里。
2. 等待用户粘贴 API Key。
3. 用 `scripts/verify.js --api-key <key> [--insecure]` 验证 Key 是否有效。
4. 验证通过后，**用 `question` 询问**用户是否将配置写入 `.static-publish.json`：
   - 是：用 Write 工具写入 `{ "apiUrl": "https://console.agentic-ai.ali.bba.cloud.bmw", "apiKey": "..." }`，并提醒用户该文件已在 `.gitignore` 中，不要提交。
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

脚本输出 JSON 后，根据 `code` 向用户解释，并用 `question` 给出重试选项：

| 错误码 | 含义 | 处理 |
|--------|------|------|
| `MISSING_CONFIG` | 缺少 API URL/Key | 引导首次配置流程，或让用户选择菜单第 6 项 |
| `INVALID_SLUG` | slug 格式错误 | 提示规则：`^[a-z][a-z0-9-]*$`，请用户重新输入 |
| `SOURCE_NOT_FOUND` / `SOURCE_NOT_DIR` | 目录不存在 | 检查路径，请用户重新选择目录 |
| `ZIP_ERROR` | zip 失败或超限 | 提示文件数/大小限制，建议清理后重试 |
| `APP_ERROR` 409 | slug 被占用 | 提示更换 slug |
| `UPLOAD_ERROR` 401/403 | Key 无效或权限不足 | 提示检查 API Key，引导重新配置 |

## 安全提示

- API Key 拥有对应账号的完整 API 权限，不要提交到仓库。
- 脚本输出中不会暴露完整 API Key。
- `.static-publish.json` 必须加入 `.gitignore`。
