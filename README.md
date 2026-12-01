# DeployPages

自托管多用户应用发布平台，支持静态站点与后端（容器）应用、版本管理、一键回滚，并提供 REST API 供 Agent 程序化调用。

- **静态应用**：上传 ZIP 压缩包，或通过 AI Agent Skill 发布静态页面，自动分配可访问的 HTTPS 链接。
- **后端应用**：配置 Git 仓库后，平台自动构建 Docker 镜像并部署到 Kubernetes，支持部署历史、实时日志、启停/重启与 NAS 持久存储。

## 目录

- [功能概览](#功能概览)
- [系统架构](#系统架构)
- [快速开始](#快速开始)
- [使用指南](#使用指南)
  - [Web 控制台](#web-控制台)
  - [API 接口](#api-接口)
  - [API Key 管理](#api-key-管理)
  - [Qoder CLI Skill](#qoder-cli-skill)
  - [管理员面板](#管理员面板)
- [配置参考](#配置参考)
- [开发指南](#开发指南)
- [部署指南](#部署指南)
- [数据库设计](#数据库设计)

---

## 功能概览

| 功能 | 说明 |
|------|------|
| 多用户系统 | 邮箱 + 密码注册登录，支持企业 SSO（OIDC），Cookie Session 认证 |
| 静态托管 | 上传 Zip 包发布 HTML/CSS/JS 静态站点 |
| 后端应用托管 | Git 仓库自动构建镜像并部署到 Kubernetes，按档位分配 CPU/内存 |
| 版本/部署管理 | 静态应用每次发布创建不可变版本；后端应用每次发布创建不可变部署，均支持回滚 |
| 持久存储 | 后端应用可启用 NAS 持久卷（ReadWriteMany），重启/重新部署后数据保留 |
| 域名隔离 | 管理域与站点域分离，Cookie 互不干扰 |
| 配额保护 | 每用户应用数上限 + 磁盘配额 + 后端计算资源配额（应用数/CPU/内存/存储） |
| API Key | 创建 Bearer Token，供程序化访问所有 API |
| 管理面板 | 管理员查看所有用户和应用，系统统计 |

---

## 系统架构

```
┌─────────────────────────────────────────────────────────┐
│                      用户 / Agent                        │
│                                                         │
│   浏览器 ──→ Web 控制台 (cookie / SSO 认证)                │
│   curl  ──→ REST API  (Bearer token 认证)                │
└──────────────────────┬──────────────────────────────────┘
                       │
                       ▼
┌─────────────────────────────────────────────────────────┐
│              Nginx (反向代理 + 静态文件 + 动态路由)          │
│                                                         │
│  console.example.com ──proxy_pass──→ localhost:3000      │
│  *.apps.example.net  ──alias──────→ /var/www/sites/     │
│                       {slug}/current/   (静态应用)        │
│  *.apps.example.net  ──nginx-router──→ NodePort (后端应用) │
└──────────────────────┬──────────────────────────────────┘
                       │
          ┌────────────┼─────────────┐
          ▼            ▼             ▼
┌──────────────┐ ┌──────────┐ ┌──────────────────────┐
│  Node.js API │ │  SQLite  │ │ Kubernetes (后端应用) │
│  (Express)   │ │  (DB)    │ │  namespace:          │
│              │ │          │ │  deploypages         │
│  认证/配额    │ │  users   │ │  Deployment/Service  │
│  应用/版本    │ │  apps    │ │  (NodePort)          │
│  API Keys    │ │  versions│ │  Secret (环境变量)    │
│  管理接口     │ │  sessions│ │  PVC (NAS 数据卷)     │
│  Git 构建    │ │deployments│ │  不可变部署快照       │
└──────────────┘ └──────────┘ └──────────────────────┘
```

### 技术栈

| 组件 | 技术 |
|------|------|
| 后端 | Node.js + Express 4 + TypeScript (ESM) |
| 数据库 | SQLite (better-sqlite3)，WAL 模式 |
| 文件存储 | 本地文件系统 + 符号链接（静态应用）；NAS PVC（后端应用数据卷） |
| 反向代理 | Nginx（管理域代理 + 静态应用直接服务 + nginx-router 动态路由） |
| 容器运行时 | Kubernetes（Deployment/Service/Secret/PVC）+ 本机 Docker 构建 |
| 前端 | 原生 HTML/CSS/JS，ElevenLabs 风格设计，中英双语 |
| 测试 | Vitest + supertest |

### 文件存储结构

```
/var/www/sites/
  {slug}/
    versions/
      1/                    # 版本 1 的文件
        index.html
        style.css
        ...
      2/                    # 版本 2 的文件
        index.html
        ...
    current -> versions/2/  # 符号链接，指向当前活跃版本
```

### 文件存储结构

```
/var/www/sites/
  {slug}/
    versions/
      1/                    # 版本 1 的文件
        index.html
        style.css
        ...
      2/                    # 版本 2 的文件
        index.html
        ...
    current -> versions/2/  # 符号链接，指向当前活跃版本
```

回滚只需重新指向 `current` 符号链接，无需 Nginx 重载。

### 后端应用运行时

后端应用（`kind = backend`）以不可变部署（Deployment）方式运行在 Kubernetes `deploypages` 命名空间：

- **构建**：平台在本机执行 `git clone → docker build → push`，镜像以 `repo@sha256:<digest>` 形式记录到部署快照。
- **运行**：每个应用一个 Deployment + NodePort Service，通过 nginx-router 映射到 `https://{slug}.{站点域}`；环境变量存放在应用专属的 Kubernetes Secret 中。
- **持久存储**：可选启用 NAS 持久卷（ReadWriteMany StorageClass，按应用分配 PVC 子目录），挂载到容器内指定路径，重启/重新部署后数据保留。
- **不可变部署**：每次发布生成一条带序号的部署记录（含镜像 digest 与配置快照），回滚即以历史镜像追加一条新部署。

---

## 快速开始

### 前置要求

- Node.js >= 20.0.0
- npm
- Nginx（生产环境）
- 两个域名（管理域 + 站点域）
- 启用后端应用时：Kubernetes 集群（kubeconfig）、Docker、镜像仓库凭据、NAS StorageClass

### 安装

```bash
# 克隆代码
git clone <repo-url> static-publish-platform
cd static-publish-platform

# 安装依赖
npm install

# 配置环境变量
cp .env.example .env
# 编辑 .env，填入实际域名和密钥

# 启动开发服务器
npm run dev
```

访问 `http://localhost:3000` 即可使用。

### 生产部署

```bash
# 构建
npm run build

# 使用 PM2 启动
NODE_ENV=production pm2 start dist/index.js --name static-publish
pm2 save && pm2 startup
```

详细部署步骤参见 [DEPLOYMENT.md](DEPLOYMENT.md)。

---

## 使用指南

### Web 控制台

访问管理域（如 `https://console.example.com`），登录后可进行以下操作：

**注册/登录**
- 首次访问点击「注册」创建账号；启用 SSO 后也可通过企业 SSO 一键登录
- 系统自动创建默认管理员：`admin@example.com` / `admin123`

**创建应用**
- 点击「创建应用」，选择应用类型并填写 Slug 和标题
  - **静态站点**：上传 ZIP 发布静态页面
  - **后端应用（容器）**：Git 仓库构建镜像，部署到 Kubernetes，创建时选择资源档位（小 0.25C/256Mi、中 0.5C/512Mi、大 1C/1Gi）
- Slug 规则：小写字母开头，只含小写字母、数字、连字符
- Slug 全局唯一；静态应用支持在应用卡片重命名（访问地址同步变更）；后端应用 Slug 创建后不可修改，需更换地址时删除重建。删除应用后 Slug 可被重新使用

**发布静态应用**
- 在应用卡片点击「发布」，上传 Zip 文件（也支持直接上传 dist 构建产物文件夹）
- 限制：Zip 最大 50MB，解压后最大 200MB，最多 2000 个文件
- 允许的文件类型：`.html` `.css` `.js` `.json` `.svg` `.png` `.jpg` `.jpeg` `.gif` `.webp` `.avif` `.ico` `.woff` `.woff2` `.ttf` `.map` `.mp3` `.ogg` `.wav` `.aac` `.m4a`

**发布后端应用**
1. 在应用卡片打开「项目配置」，填写 Git 仓库地址与凭据（http(s) 仓库）、分支、Dockerfile 路径、程序监听端口
2. 按需配置环境变量（每行 `KEY=VALUE`，存储于应用专属 Secret，仅回显变量名）和持久化存储（NAS，容量 1–10Gi、容器内挂载路径，如 `/data`）
3. 点击「发布」，平台弹出发布预览（源码信息、资源档位、环境变量名、目标资源），确认后自动执行 `git clone → docker build → push → 部署`
4. 发布进度实时展示；失败时查看构建日志排查，不会自动回滚
5. 也可以手动部署：在发布确认中直接填写批准仓库内的镜像地址（`repo@sha256:...`）

**管理后端应用**
- **部署历史**：查看每次部署的镜像、Git 提交、构建链接与状态
- **日志**：实时查看容器日志（支持跟随模式）
- **启停/重启**：停止、启动、重启应用
- **回滚**：用历史部署的镜像与当前配置追加一条新部署
- **删除**：立即停止并清理全部 Kubernetes 资源（含 PVC 数据，不可恢复）

**版本回滚（静态应用）**
- 点击「版本」查看历史版本列表
- 选择目标版本点击「回滚」
- 回滚即时生效，无需重新上传

**API Key 管理**
- 在「配额与 API Keys」区域创建、复制、撤销 API Key

### API 接口

所有 API 需认证（Cookie 或 Bearer Token）。

#### 认证

| 方法 | 路径 | 说明 | 需认证 |
|------|------|------|--------|
| POST | `/api/auth/register` | 注册 | 否 |
| POST | `/api/auth/login` | 登录 | 否 |
| POST | `/api/auth/logout` | 退出 | 否 |
| GET | `/api/auth/me` | 当前用户信息 | 是 |

#### 应用管理

| 方法 | 路径 | 说明 | 需认证 |
|------|------|------|--------|
| GET | `/api/apps/config` | 获取站点域名与后端能力配置 | 否 |
| POST | `/api/apps` | 创建应用（`kind`: `static` 或 `backend`） | 是 |
| GET | `/api/apps` | 列出我的应用 | 是 |
| PATCH | `/api/apps/:slug` | 重命名（标题/Slug，仅静态应用可改 Slug） | 是 |
| DELETE | `/api/apps/:slug` | 删除应用（后端应用异步清理 K8s 资源） | 是 |

#### 版本管理（静态应用）

| 方法 | 路径 | 说明 | 需认证 |
|------|------|------|--------|
| POST | `/api/apps/:slug/versions` | 上传新版本（multipart，字段名 `bundle`） | 是 |
| GET | `/api/apps/:slug/versions` | 列出版本 | 是 |
| POST | `/api/apps/:slug/rollback` | 回滚到指定版本 | 是 |

#### 后端应用

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/apps/:slug/status` | 轻量状态轮询（状态、CI、部署） |
| GET | `/api/apps/:slug/project-config` | 读取项目配置（Git/端口/环境变量/存储） |
| PATCH | `/api/apps/:slug/project-config` | 保存项目配置（Git 密码 AES-GCM 加密存储） |
| POST | `/api/apps/:slug/git/validate` | 验证 Git 仓库连接，返回分支列表 |
| GET | `/api/apps/:slug/build` | 查询构建配置与镜像仓库 |
| POST | `/api/apps/:slug/builds` | 触发构建并部署（`git clone → docker build → 部署`） |
| GET | `/api/apps/:slug/publish-preview` | 发布前预览（阻塞项检查） |
| GET | `/api/apps/:slug/deployments` | 部署历史 |
| POST | `/api/apps/:slug/deployments` | 手动部署镜像（`repo@sha256:...`） |
| GET | `/api/apps/:slug/deployments/:number/logs` | 容器日志（`?tail=500&follow=1`，follow 为 SSE） |
| POST | `/api/apps/:slug/rollback` | 回滚到指定部署 |
| POST | `/api/apps/:slug/stop` / `start` / `restart` | 停止 / 启动 / 重启 |

#### 配额

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/quota` | 查询配额使用情况（应用数、磁盘、后端资源） |

#### 管理员

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/admin/users` | 所有用户列表 |
| GET | `/api/admin/apps` | 所有应用列表 |
| GET | `/api/admin/stats` | 系统统计 |

#### 使用示例

```bash
# 登录获取 Cookie
curl -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"mypassword"}'

# 创建应用
curl -b cookies.txt -X POST http://localhost:3000/api/apps \
  -H 'Content-Type: application/json' \
  -d '{"slug":"my-demo","title":"我的演示"}'

# 上传版本
curl -b cookies.txt -X POST http://localhost:3000/api/apps/my-demo/versions \
  -F 'bundle=@site.zip'

# 使用 Bearer Token 认证
curl -H 'Authorization: Bearer spk_xxxx...' http://localhost:3000/api/apps
```

### API Key 管理

API Key 用于程序化访问平台 API，格式为 `spk_` + 64 位十六进制字符。

**创建 Key**

通过控制台或 API 创建：

```bash
curl -b cookies.txt -X POST http://localhost:3000/api/api-keys \
  -H 'Content-Type: application/json' \
  -d '{"name":"My Agent Key"}'
```

响应：
```json
{
  "key": "spk_ac1d186247d67b4a...",
  "name": "My Agent Key",
  "prefix": "spk_ac1d18..."
}
```

> 明文 Key 仅在创建时返回一次（API 响应中），控制台中可随时查看和复制。

**使用 Key**

在所有 API 请求中添加 `Authorization` 头：

```
Authorization: Bearer spk_ac1d186247d67b4a...
```

**查看/撤销 Key**

```bash
# 列出所有 Key
curl -b cookies.txt http://localhost:3000/api/api-keys

# 撤销 Key
curl -b cookies.txt -X DELETE http://localhost:3000/api/api-keys/1
```

**安全说明**
- API Key 拥有对应账号的完整 API 访问权限
- 请妥善保管，不要提交到代码仓库或分享给他人
- 怀疑泄露时立即在控制台中撤销

### Qoder CLI Skill

项目内置了 `static-publish` skill，可通过 Qoder CLI 用自然语言把本地静态站点发布到平台。首次使用会交互式引导配置，日常发布只需提供应用 slug 即可。

#### 1. 安装 skill

```bash
ln -s ../../skills/static-publish .qoder/skills/static-publish
```

然后重启 Qoder CLI 会话，或运行 `/skills reload` 使 skill 生效。

#### 2. 首次配置 API Key

触发 skill：

```text
/static-publish
```

首次使用时会提示：

1. 打开控制台 `https://deploypages.agentic-ai.ali.bba.cloud.bmw/`；
2. 登录后进入「配额与 API Keys」，点击「创建 API Key」；
3. 将 Key 粘贴到对话中。

验证通过后，skill 会询问是否把配置写入 `.static-publish.json`。选择「是」则自动生成如下文件：

```json
{
  "apiUrl": "https://deploypages.agentic-ai.ali.bba.cloud.bmw",
  "apiKey": "spk_..."
}
```

`.static-publish.json` 已加入 `.gitignore`，不会提交到仓库。

> 如果控制台使用自签名 HTTPS 证书，可在命令或环境变量中加上 `--insecure`：
> ```bash
> export STATIC_PUBLISH_INSECURE=1
> /static-publish
> ```

#### 3. 发布应用

配置完成后，在要发布的项目目录内触发 skill。skill 会自动识别技术栈、执行构建、打包并上传，**最少只需要填 slug**。

```text
把当前项目发布到静态平台
```

交互过程：

1. 选择「发布静态站点」；
2. 输入应用 slug（如 `my-site`）；
3. 标题可选，默认与 slug 相同；
4. skill 自动检测构建输出目录（`dist`/`build`/`out` 或框架默认值），生成 zip 并上传；
5. 返回版本号和访问地址，例如 `https://my-site.agentic-ai.ali.bba.cloud.bmw`。

#### 4. 常用示例

**Vite / Vue / React 项目**

```text
/static-publish --app my-site
```

skill 会自动运行 `npm run build` 并发布 `dist/`。

**已有构建产物目录**

```text
/static-publish ./dist --app my-site
```

**纯静态目录（无构建脚本）**

```text
/static-publish --app my-site
```

skill 会直接打包当前目录。

**回滚到指定版本**

```text
回滚 my-site 到版本 1
```

#### 5. 支持的交互命令

| 自然语言 | 说明 |
|----------|------|
| `把当前目录发布到静态平台` | 自动构建、打包、发布 |
| `列出我的应用` | 查看所有应用 |
| `查看 my-site 的版本` | 列出应用版本 |
| `回滚 my-site 到版本 2` | 回滚到指定版本 |
| `验证 API 连接` | 检查 Key 是否有效 |

#### 6. 手动配置（可选）

如果不使用交互式配置，也可以直接设置环境变量：

```bash
export STATIC_PUBLISH_API_URL=https://deploypages.agentic-ai.ali.bba.cloud.bmw
export STATIC_PUBLISH_API_KEY=spk_...
/static-publish --app my-site
```

或创建 `.static-publish.json`：

```json
{
  "apiUrl": "https://deploypages.agentic-ai.ali.bba.cloud.bmw",
  "apiKey": "spk_..."
}
```

### 管理员面板

默认管理员账号：`admin@example.com` / `admin123`

管理员登录后可在控制台看到「管理后台」入口，面板包含：

- **系统统计**：用户总数、应用总数、版本总数、磁盘总占用
- **用户列表**：所有用户的邮箱、角色、应用数、注册时间
- **应用列表**：所有应用的 slug、标题、归属者、版本数、大小、状态

管理员 API 需 `requireAdmin` 中间件，非管理员返回 403。

---

## 配置参考

### 环境变量 (.env)

#### 基础配置

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `NODE_ENV` | `development` | 运行环境 |
| `PORT` | `3000` | HTTP 监听端口 |
| `DATABASE_PATH` | `./data/platform.db` | SQLite 数据库路径 |
| `SITES_ROOT` | `/var/www/sites` | 站点文件存储根目录 |
| `CONSOLE_DOMAIN` | `console.example.com` | 管理域域名 |
| `SITE_DOMAIN` | `apps.example.net` | 站点域域名（泛解析） |
| `SESSION_SECRET` | `change-this-in-production` | Session Cookie 签名密钥 |
| `MAX_APPS_PER_USER` | `10` | 每用户最大应用数 |
| `MAX_DISK_BYTES_PER_USER` | `2147483648` (2GB) | 每用户最大磁盘占用（字节） |
| `MAX_DISK_BYTES_TOTAL` | `32212254720` (30GB) | 系统总磁盘占用上限（字节） |

#### 后端应用（`BACKEND_ENABLED=true` 时启用）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `BACKEND_ENABLED` | `false` | 是否启用后端应用 |
| `K8S_KUBECONFIG` / `K8S_API_URL` / `K8S_TOKEN` / `K8S_CA_CERT_PATH` / `K8S_CONTEXT` | - | Kubernetes 连接配置（kubeconfig 或直连） |
| `K8S_NODE_IPS` | - | 集群节点 IP 列表（逗号分隔，用于 NodePort 路由） |
| `K8S_NODEPORT_MIN` / `K8S_NODEPORT_MAX` | `30000` / `30999` | NodePort 分配范围 |
| `BACKEND_REGISTRY_PREFIXES` | - | 批准的镜像仓库前缀（逗号分隔） |
| `BACKEND_MAX_APPS_PER_USER` | `5` | 每用户最大后端应用数 |
| `BACKEND_MAX_CPU_MILLICORES` | `2000` | 每用户 CPU 总配额（毫核） |
| `BACKEND_MAX_MEMORY_BYTES` | `4294967296` (4GB) | 每用户内存总配额（字节） |
| `BACKEND_MAX_STORAGE_GI_PER_USER` | `50` | 每用户持久存储总配额（Gi） |
| `BACKEND_STORAGE_ENABLED` | `false` | 是否启用 NAS 持久存储 |
| `BACKEND_STORAGE_CLASS` | `deploypages` | PVC 使用的 StorageClass（NAS CSI） |
| `BACKEND_STORAGE_SIZE_GI` / `BACKEND_STORAGE_MAX_GI` | `5` / `50` | 默认/最大单应用卷容量 |
| `BACKEND_STORAGE_MOUNT_PATH` | `/data` | 默认容器内挂载路径 |
| `BACKEND_BUILD_ROOT` | `/var/lib/deploypages/builds` | 构建工作目录 |
| `BACKEND_REGISTRY_USERNAME` / `BACKEND_REGISTRY_PASSWORD` | - | 镜像仓库凭据（用于构建推送与 imagePullSecret） |
| `BACKEND_CREDENTIAL_KEY` | - | Git 密码加密密钥（AES-GCM） |
| `BACKEND_BUILD_TIMEOUT_MS` | `900000` | 构建超时（毫秒） |
| `NGINX_ROUTER_SOCKET` | `/run/deploypages/nginx-router.sock` | nginx-router Unix socket 路径 |

#### SSO 登录（`SSO_ENABLED=true` 时启用）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `SSO_ENABLED` | `false` | 是否启用企业 SSO 登录 |
| `SSO_CLIENT_ID` / `SSO_CLIENT_SECRET` | - | OIDC 客户端凭据 |
| `SSO_AUTHORIZE_URL` / `SSO_TOKEN_URL` / `SSO_USERINFO_URL` | BMW DID SSO | OIDC 端点 |
| `SSO_REDIRECT_URI` | `https://<管理域>/auth/callback` | 回调地址 |
| `SSO_SCOPE` | `openid email profile phone` | 授权范围 |
| `SSO_USER_ID_FIELD` | `uid` | 用户标识字段 |
| `SSO_PROVIDER_LABEL` | `SSO` | 登录按钮显示名称 |

### 硬编码限制

| 限制 | 值 |
|------|-----|
| Zip 上传大小 | 50MB |
| 解压后大小 | 200MB |
| 最大文件数 | 2000 |
| Session 有效期 | 24 小时 |
| 允许的文件扩展名 | html, css, js, json, svg, png, jpg, jpeg, gif, webp, avif, ico, woff, woff2, ttf, map, mp3, ogg, wav, aac, m4a |

### 配额说明

| 配额 | 范围 | 说明 |
|------|------|------|
| 应用数 | 每用户 | 创建应用时检查（静态 + 后端合计） |
| 磁盘空间 | 每用户 2GB | 上传静态版本时检查（只计各应用当前版本） |
| 磁盘空间 | 系统总计 30GB | 上传静态版本时检查；管理员在管理后台查看 |
| 后端应用数 | 每用户 5 个 | 创建后端应用时检查 |
| 后端 CPU/内存 | 每用户 2 核 / 4GB | 按所选档位累加，创建应用时检查 |
| 后端持久存储 | 每用户 5Gi | 启用 NAS 存储时检查 |

---

## 开发指南

### 项目结构

```
static-publish-platform/
├── src/
│   ├── index.ts              # Express 应用入口
│   ├── config.ts             # 配置加载
│   ├── db.ts                 # SQLite 连接
│   ├── migrate.ts            # 数据库迁移
│   ├── auth.ts               # 认证逻辑 + 中间件
│   ├── auth-routes.ts        # 认证 API
│   ├── sso-routes.ts         # 企业 SSO 登录回调
│   ├── apps-routes.ts        # 应用 API（创建/重命名/删除）
│   ├── versions-routes.ts    # 静态应用版本 API
│   ├── backend-routes.ts     # 后端应用 API（配置/构建/部署/日志）
│   ├── backend-service.ts    # 后端应用状态机与 K8s 编排
│   ├── backend-reconciler.ts # 期望状态与集群实际状态对账
│   ├── ci-service.ts         # Git 构建（clone → docker build → push）
│   ├── project-config.ts     # 后端项目配置（Git 凭据加密存储）
│   ├── publish-progress.ts   # 发布进度与步骤日志
│   ├── k8s-client.ts         # Kubernetes API 客户端
│   ├── k8s-templates.ts      # Deployment/Service/Secret/PVC 清单模板
│   ├── kubeconfig.ts         # kubeconfig 解析
│   ├── nginx-router-client.ts# nginx-router 动态路由同步
│   ├── api-key-routes.ts     # API Key API
│   ├── admin-routes.ts       # 管理员 API
│   ├── quota-routes.ts       # 配额 API
│   ├── zip-validator.ts      # Zip 校验与解压
│   └── test-setup.ts         # 测试环境配置
├── public/
│   ├── login.html            # 登录页（含 SSO 入口）
│   ├── register.html         # 注册页
│   ├── console.html          # 控制台
│   ├── admin.html            # 管理员面板
│   ├── docs/index.html       # 使用文档页
│   └── i18n.js               # 中英双语翻译
├── deploy/
│   └── nginx-router/         # nginx-router 部署配置
├── nginx/
│   └── nginx.conf            # Nginx 配置模板
├── docs/                     # 架构决策记录（ADR）与设计文档
├── skills/static-publish/    # AI Agent 发布 skill
├── data/                     # SQLite 数据库目录
├── .env                      # 环境变量
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### 常用命令

```bash
# 开发模式（热重载）
npm run dev

# 类型检查
npm run typecheck

# 构建
npm run build

# 生产启动
npm start

# 运行测试
npm run test:run
```

### 认证流程

```
请求进入
  │
  ▼
sessionMiddleware
  │
  ├─ 有 Authorization: Bearer <token> ?
  │   ├─ 是 → SHA-256(token) → 查 api_keys 表
  │   │       ├─ 命中 → 设 req.user, 更新 last_used_at ✓
  │   │       └─ 未命中 → fall through
  │   └─ 否 → fall through
  │
  ├─ 有 session Cookie ?
  │   ├─ 是 → 查 sessions 表 → 检查过期
  │   │       ├─ 有效 → 设 req.user ✓
  │   │       └─ 过期/无效 → 删除 session
  │   └─ 否 → 继续
  │
  ▼
req.user 未设置 → 匿名请求
  │
  ├─ requireAuth → 401
  ├─ requireAdmin → 403
  └─ 公开接口 → 正常处理
```

---

## 部署指南

### DNS 配置

1. **管理域**：`console.example.com` → A 记录 → 服务器 IP
2. **站点域**：`*.apps.example.net` → 泛域名 A 记录 → 服务器 IP

### Nginx 配置

```bash
# 复制配置模板
sudo cp nginx/nginx.conf /etc/nginx/sites-available/static-publish

# 编辑，替换为实际域名
sudo nano /etc/nginx/sites-available/static-publish

# 启用
sudo ln -s /etc/nginx/sites-available/static-publish /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Nginx 负责：
- 管理域：反向代理到 Node.js (port 3000)
- 站点域：直接从磁盘服务静态文件（不经过 Node.js）

### SSL 证书

```bash
# 安装 Certbot
sudo apt install -y certbot python3-certbot-nginx

# 管理域证书
sudo certbot --nginx -d console.example.com

# 站点域泛域名证书（需 DNS 验证）
sudo certbot certonly --manual --preferred-challenges dns \
  -d "*.apps.example.net"
```

详细部署步骤参见 [DEPLOYMENT.md](DEPLOYMENT.md)。

---

## 数据库设计

### users — 用户表

| 字段 | 类型 | 说明 |
|------|------|------|
| id | INTEGER PK | 自增主键 |
| email | TEXT UNIQUE | 邮箱 |
| password_hash | TEXT | bcrypt 哈希 |
| is_admin | INTEGER | 管理员标志 (0/1) |
| created_at | TEXT | 注册时间 |

### apps — 应用表

| 字段 | 类型 | 说明 |
|------|------|------|
| id | INTEGER PK | 自增主键 |
| user_id | INTEGER FK | 所属用户 |
| slug | TEXT UNIQUE | URL 标识；静态应用可修改，后端应用不可修改 |
| title | TEXT | 显示名称 |
| kind | TEXT | 应用类型：`static` / `backend` |
| active_version_id | INTEGER | 当前活跃版本 ID（静态应用） |
| active_deployment_id | INTEGER | 当前活跃部署 ID（后端应用） |
| desired_state | TEXT | 期望状态：none / running / stopped / deleted |
| backend_status | TEXT | 实际状态：none / deploying / running / stopped / failed / deleting |
| runtime_config | TEXT | 后端运行配置 JSON（端口、健康检查路径、资源档位） |
| git_url / git_branch / dockerfile_path | TEXT | 后端构建源配置 |
| git_username / git_secret | TEXT | Git 凭据（密码 AES-GCM 加密） |
| app_identity | TEXT UNIQUE | 应用不可变身份 UUID，命名 K8s Secret/PVC |
| volume_config | TEXT | 持久存储配置 JSON（enabled、sizeGi、mountPath） |
| publish_progress | TEXT | 最近一次发布进度 |
| project_config_revision | INTEGER | 项目配置版本号（发布确认校验） |
| created_at | TEXT | 创建时间 |

### deployments — 部署表（后端应用）

| 字段 | 类型 | 说明 |
|------|------|------|
| id | INTEGER PK | 自增主键 |
| app_id | INTEGER FK | 所属应用 |
| deployment_number | INTEGER | 部署序号（递增），UNIQUE(app_id, deployment_number) |
| image_ref / image_digest | TEXT | 镜像引用与 digest（不可变） |
| config_snapshot | TEXT | 部署时的配置快照 |
| status | TEXT | queued / deploying / running / failed |
| node_port | INTEGER | 分配的 NodePort |
| failure_reason | TEXT | 失败原因 |
| git_commit / build_url | TEXT | 关联的 Git 提交与构建日志地址 |
| created_by | INTEGER | 触发用户 |
| created_at / started_at / finished_at | TEXT | 时间戳 |

### versions — 版本表

| 字段 | 类型 | 说明 |
|------|------|------|
| id | INTEGER PK | 自增主键 |
| app_id | INTEGER FK | 所属应用 |
| version_number | INTEGER | 版本号（递增） |
| bundle_size | INTEGER | 包大小（字节） |
| created_at | TEXT | 发布时间 |

### api_keys — API Key 表

| 字段 | 类型 | 说明 |
|------|------|------|
| id | INTEGER PK | 自增主键 |
| user_id | INTEGER FK | 所属用户 |
| key_hash | TEXT UNIQUE | SHA-256 哈希（认证查询用） |
| key_prefix | TEXT | 前缀（显示用） |
| key_encrypted | TEXT | 完整 Key 的 AES-256-GCM 密文（可解密回显） |
| name | TEXT | 用户命名 |
| created_at | TEXT | 创建时间 |
| last_used_at | TEXT | 最后使用时间 |

### sessions — 会话表

| 字段 | 类型 | 说明 |
|------|------|------|
| token | TEXT PK | Session Token |
| user_id | INTEGER FK | 所属用户 |
| email | TEXT | 用户邮箱 |
| expires_at | INTEGER | 过期时间（Unix ms） |

---

## License

MIT
