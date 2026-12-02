---
name: deploypage
description: Publish local static websites to a self-hosted Static Publish Platform via REST API. Detects the project tech stack, builds the output, zips it, and uploads a new version. Also supports listing apps/versions, rollback, and verifying API Key connectivity. On every run it FIRST checks the project for .static-publish.json (apiUrl and apiKey), validates that config is complete, interactively guides setup when missing or incomplete, then ALWAYS opens an interactive menu when the user triggers /deploypage without complete parameters. Use when the user asks to deploy, publish, release, upload, list, or rollback a static site, or says things like "把 dist 发布到静态平台" or "回滚 my-site 到版本 2".
---

# DeployPage Skill

把本地前端/静态项目发布到 Static Publish Platform（识别技术栈 → 构建 → 打包 → 上传 zip → 发布）。也支持列出应用、列出历史版本、回滚和验证 API Key。

> 默认控制台地址：`https://deploypage.weigeai.com`。可通过 `.static-publish.json`、环境变量 `STATIC_PUBLISH_API_URL` 或 `--api-url` 参数覆盖。如果平台使用自签名 HTTPS 证书，所有脚本调用可加上 `--insecure` 或设置 `STATIC_PUBLISH_INSECURE=1`。

## 🚨 强制交互规则（每次触发必读）

**只要用户触发 `/deploypage` 而没有任何子命令或参数，绝对不要直接执行任何脚本。必须按以下顺序：先做「配置体检」，再展示菜单，最后等待用户选择。**

### 交互工具降级规则（question 不可用时必读）

优先使用宿主的交互选择工具（如 `question`、`AskUserQuestion`、`ask_question`）。若当前前端不支持弹窗，或调用返回 `aborted` / 报错 / 无响应，**禁止因此中断流程或反复重试弹窗**，按以下规则降级为文字交互：

1. 立即在同一条回复中输出**带编号的文字菜单**，并写明「请回复编号（如 `1`），或直接回复选项名称 / 所需参数」。
2. 文字菜单包含与弹窗版本完全相同的选项与说明；配置引导类提问要同时给出各选项的含义和推荐项。
3. 等待用户下一条消息回复编号或内容后再继续，**仍然遵守所有既有强制规则**：配置不完整时不得执行任何发布/列表/回滚脚本；不得替用户猜测 slug、版本号、目录或控制台地址等参数。
4. 用户直接以自然语言给出答案（如「现在配置」「选 3」「用 my-site」）视为等价于弹窗选择，按对应分支继续。
5. 该降级适用于本 skill 中**所有**交互场景：首次配置、状态 B/C 补全、主菜单、二级选择、执行后下一步、错误重试。

判定规则：

| 用户输入 | 行为 |
|----------|------|
| `/deploypage` | **必须展示菜单**，等待用户选择 |
| `/deploypage` + 空参数 / 只有空白 | **必须展示菜单**，等待用户选择 |
| `/deploypage publish` / `publish ./dist --app x` | 参数完整则直接执行；缺少 slug 时只问 slug |
| 自然语言"发布这个项目"（无 slug） | 展示菜单或只问 slug，不要猜测 |
| 自然语言命令已含完整参数（如"把 my-site 回滚到版本 2"） | 直接执行对应脚本 |

不允许的行为：

- ❌ 不要在没有用户选择的情况下直接跑 `publish.js` / `list-apps.js` 等任何脚本。
- ❌ 不要跳过「配置体检」——即使用户带了完整参数，也先确认 `.static-publish.json` 完整可用。
- ❌ 不要替用户猜 `apiUrl`、slug、标题、目录或版本号。
- ❌ 不要把菜单当成纯文字列表发出去就结束回合——弹窗可用时必须调用交互工具；不可用时输出编号文字菜单并等待用户答复。

## 🚨 启动前置：配置体检（每次执行第一步）

**在任何菜单交互或脚本调用之前，先检查项目配置。** 用户第一次（或每次）执行 `/deploypage`，都按以下顺序体检 `.static-publish.json`。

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
| **A 完整** | 文件存在，且 `apiKey` 合法存在（`apiUrl` 可缺省，缺省时默认使用 `https://deploypage.weigeai.com`） | ✅ 进入主菜单 |
| **B 文件存在但配置不完整** | 文件存在，但缺 `apiKey`（为空或仍是占位符）、或 JSON 解析失败 | ⚠️ 引导交互式补全 |
| **C 文件不存在，但有环境变量** | 无文件，但 `STATIC_PUBLISH_API_KEY` 已设置（`STATIC_PUBLISH_API_URL` 可选） | ✅ 视为可用；询问是否**持久化**到 `.static-publish.json` |
| **D 文件不存在，也无环境变量** | 无文件且无 `STATIC_PUBLISH_API_KEY` | ⚠️ 首次配置引导 |

字段校验规则：

- `apiKey`：必填，非空字符串，不能包含空白；不应是占位符（如 `spk_...`、`YOUR_KEY`、`<api-key>`）。
- `apiUrl`：可选，缺省时默认使用 `https://deploypage.weigeai.com`；若存在则必须是以 `http://` 或 `https://` 开头的合法 URL。
- 文件必须是合法 JSON，且是对象（不能是数组/字符串）。
- 兼容字段：`url` 等同 `apiUrl`，`key` 等同 `apiKey`（只看不改，不主动迁移）。

### 第 2 步：交互式配置引导（B / C / D）

按状态分别处理，**每一轮都必须交互并等待用户答复**。弹窗可用时使用交互工具，否则按「交互工具降级规则」输出编号文字菜单。

#### 状态 D —— 首次配置（无文件、无完整环境变量）

1. 先询问用户：
   - 选项 1：现在配置控制台地址和 API Key（推荐）
   - 选项 2：我有现成的控制台地址和 API Key，直接填写
   - 选项 3：稍后再说（本次跳过配置，仅查看帮助/菜单）
2. 选 1 或 2 → 输出获取 Key 的步骤：
   > 打开 `https://deploypage.weigeai.com/`（若使用自建域名则替换为对应控制台地址）→ 登录 → 进入「配额与 API Keys」→「创建 API Key」→ 复制完整 Key 并粘贴到对话。
3. 用户提供 `apiKey`（以及可选自定义 `apiUrl`）后：
   - 先执行 `node scripts/verify.js --api-key <key> [--api-url <url>] [--insecure]` 校验。
   - **校验失败**：提示具体错误，提供「重新输入 / 检查控制台地址 / 检查自签名证书 (`--insecure`) / 跳过」选项，不要直接写坏配置。
   - **校验成功**：直接落盘到项目根目录 `.static-publish.json`（仅在用户明确表示「不要写入磁盘」时才仅会话使用）。
4. 落盘时写入项目根目录 `.static-publish.json`：

   ```json
   { "apiUrl": "https://deploypage.weigeai.com", "apiKey": "spk_..." }
   ```

   写入后提醒：该文件应在 `.gitignore` 中，切勿提交到仓库；并复查一次确认状态变为 A。

#### 状态 B —— 文件存在但配置不完整

1. 先诊断并**明确告诉用户缺什么**（文件路径 + 具体缺陷），例如：
   > 检测到 `./.static-publish.json`，但缺少 `apiUrl` 或 `apiKey`（或 JSON 格式有误）。
2. 提供修复选项：
   - 补全缺失字段（保留已有有效字段，推荐）
   - 重新完整填写 `apiUrl` 和 `apiKey`
   - 改用环境变量（`STATIC_PUBLISH_API_URL` 与 `STATIC_PUBLISH_API_KEY`）
   - 跳过
3. 补全后使用 `verify.js` 校验成功后覆写，复查状态回到 A。任何写入操作前提醒 `.static-publish.json` 属于密钥文件，不能提交。

#### 状态 C —— 无文件但环境变量完整

询问是否持久化到 `.static-publish.json`：
- 写入 `.static-publish.json`（推荐）
- 保持仅环境变量

选择写入时，用 `verify.js` 校验后写入；回复中仅展示掩码后的 Key（如 `spk_...abcd`）。

### 第 3 步：校验（可选但推荐）

配置处于 A 后，如用户此前从未验证过连接，可顺手跑一次 `node scripts/verify.js [--insecure]`，把用户信息（邮箱）反馈给用户；失败则回到第 2 步相应分支。**校验失败时不要继续发布流程。**

### 配置检查产出格式

完成体检后，用一行简短状态告知用户，再进入菜单，例如：

- ✅ `已读取配置：./.static-publish.json（apiUrl: https://deploypage.weigeai.com）` → 进入主菜单
- ⚠️ `配置不完整：缺少 apiKey，已进入补全流程`
- 🆕 `未找到配置，进入首次配置引导`

## 交互式主菜单（每次 `/deploypage` 必现）

当用户只输入 `/deploypage`（或参数不完整）时，**先展示主菜单并等待用户选择**：

1. **发布静态站点** — 检测技术栈 → 构建 → 打包 → 上传新版本（`scripts/publish.js`）
2. **列出我的应用** — 查看当前账号下所有静态站点及访问地址（`scripts/list-apps.js`）
3. **查看应用版本** — 选择应用后列出其历史版本（`scripts/list-versions.js --app <slug>`）
4. **回滚到指定版本** — 选择应用与目标版本号并回滚（`scripts/rollback.js --app <slug> --version <n>`）
5. **验证 API 连接** — 校验 API Key 与控制台地址是否可用（`scripts/verify.js`）
6. **首次配置 / 重新配置** — 配置或更新 `apiUrl` 与 `apiKey`（`scripts/verify.js --api-url <url> --api-key <key>`）

### 二级交互

用户选定主菜单项后，再按需追问：

- **发布静态站点**：
  - slug 未知？→ 先跑 `list-apps.js`，让用户从已有应用中选择，或提供新的 slug。
  - 标题？→ 默认等于 slug，仅在用户主动想改时追问。
  - 目录？→ 默认由 `detectSourceDir()` 自动识别，目录不明确时才问。
  - 构建方式？→ 默认自动构建，用户明确说"已构建好"才用 `--no-build`。
- **查看版本 / 回滚**：先确认 slug，再列出该应用已有版本供用户选择目标版本号。

### 执行后的确认交互

脚本执行完成后，提供后续选项：

- 发布成功后：继续发布下一个应用 / 查看该应用版本 / 打开访问地址 / 结束
- 版本列表 / 回滚完成后：继续查看其他应用 / 回滚到其他版本 / 结束
- 任何步骤报错：按提示修复后重试 / 修改参数重试 / 查看帮助 / 结束

## 触发示例

```text
/deploypage                                      → 展示主菜单
/deploypage publish ./dist --app my-site         → 直接发布 dist
/deploypage list                                 → 列出应用
/deploypage versions --app my-site               → 列出 my-site 版本
/deploypage rollback --app my-site --version 2   → 回滚到版本 2
/deploypage verify                               → 验证连接
/deploypage setup                                → 首次配置
```

自然语言同样适用：`把当前目录发布到静态平台`、`列出我的应用`、`回滚 my-site 到版本 2`。

## 前置要求

- Node.js >= 20.15（使用内置 `fetch` / `FormData`，以及 `node:zlib` 的 `crc32`）
- **无需**系统 `zip` 命令：打包由 `scripts/lib/zip.js` 用纯 Node 实现，Windows / macOS / Linux 一致
- 有效的平台控制台地址（`apiUrl`）与 API Key（`apiKey`）

## 配置方式（优先级从高到低）

1. 命令行：`--api-url` / `--api-key`
2. 环境变量：`STATIC_PUBLISH_API_URL` / `STATIC_PUBLISH_API_KEY`
3. 项目配置文件：从当前目录向上查找 `.static-publish.json`

   ```json
   {
     "apiUrl": "https://deploypage.weigeai.com",
     "apiKey": "spk_..."
   }
   ```

如未设置 `apiUrl`，skill 会默认使用 `https://deploypage.weigeai.com`。

## 自签名证书

如果控制台使用自签名 HTTPS 证书：

```bash
# macOS / Linux
node scripts/verify.js --insecure
STATIC_PUBLISH_INSECURE=1 node scripts/publish.js --app my-site
```

```powershell
# Windows (PowerShell)
node scripts/verify.js --insecure
$env:STATIC_PUBLISH_INSECURE = "1"; node scripts/publish.js --app my-site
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

# 列出静态站版本
node scripts/list-versions.js --app my-site

# 静态站回滚
node scripts/rollback.js --app my-site --version 1
```

## 错误处理

脚本输出 JSON 后，根据 `code` 向用户解释，并给出重试选项：

| 错误码 | 含义 | 处理 |
|--------|------|------|
| `MISSING_CONFIG` | 缺少 API URL 或 API Key | 引导首次配置流程，或让用户选择菜单第 6 项 |
| `INVALID_SLUG` | slug 格式错误 | 提示规则：`^[a-z][a-z0-9-]*$`，请用户重新输入 |
| `SOURCE_NOT_FOUND` / `SOURCE_NOT_DIR` | 目录不存在 | 检查路径，请用户重新选择目录 |
| `ZIP_ERROR` | zip 失败或超限 | 提示文件数/大小限制，建议清理后重试 |
| `APP_ERROR` 409 | slug 被占用 | 提示更换 slug |
| `UPLOAD_ERROR` 401/403 | Key 无效或权限不足 | 提示检查 API Key，引导重新配置 |

## 安全提示

- API Key 拥有对应账号的完整 API 权限，不要提交到仓库。
- 脚本输出中不会暴露完整 API Key。
- `.static-publish.json` 必须加入 `.gitignore`。
