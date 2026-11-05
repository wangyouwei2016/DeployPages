# DeployPages

自托管多用户静态网站发布平台，支持版本管理、一键回滚，并提供 REST API 供 Agent 程序化调用。

支持上传 ZIP 压缩包，或通过 AI Agent Skill 发布静态页面，DeployPages 会自动分配可访问的 HTTPS 链接。

## 目录

- [功能概览](#功能概览)
- [系统架构](#系统架构)
- [快速开始](#快速开始)
- [使用指南](#使用指南)
  - [Web 控制台](#web-控制台)
  - [API 接口](#api-接口)
  - [API Key 管理](#api-key-管理)
  - [管理员面板](#管理员面板)
- [配置参考](#配置参考)
- [开发指南](#开发指南)
- [部署指南](#部署指南)
- [数据库设计](#数据库设计)

---

## 功能概览

| 功能 | 说明 |
|------|------|
| 多用户系统 | 邮箱 + 密码注册登录，Cookie Session 认证 |
| 静态托管 | 上传 Zip 包发布 HTML/CSS/JS 静态站点 |
| 版本管理 | 每次发布创建不可变版本，支持任意版本回滚 |
| 域名隔离 | 管理域与站点域分离，Cookie 互不干扰 |
| 配额保护 | 每用户应用数上限 + 每用户磁盘配额 + 系统总磁盘配额 |
| API Key | 创建 Bearer Token，供程序化访问所有 API |
| 管理面板 | 管理员查看所有用户和应用，系统统计 |

---

## 系统架构

```
┌─────────────────────────────────────────────────────────┐
│                      用户 / Agent                        │
│                                                         │
│   浏览器 ──→ Web 控制台 (cookie 认证)                     │
│   curl  ──→ REST API  (Bearer token 认证)                │
└──────────────────────┬──────────────────────────────────┘
                       │
                       ▼
┌─────────────────────────────────────────────────────────┐
│                  Nginx (反向代理 + 静态文件)               │
│                                                         │
│  console.example.com ──proxy_pass──→ localhost:3000      │
│  *.apps.example.net  ──alias──────→ /var/www/sites/     │
│                       {slug}/current/                    │
└──────────────────────┬──────────────────────────────────┘
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
┌──────────────┐ ┌──────────┐ ┌──────────────────┐
│  Node.js API │ │  SQLite  │ │  文件系统         │
│  (Express)   │ │  (DB)    │ │  /var/www/sites/ │
│              │ │          │ │  {slug}/versions/ │
│  认证/配额    │ │  users   │ │  {slug}/current→ │
│  应用/版本    │ │  apps    │ │                  │
│  API Keys    │ │  versions│ │                  │
│  管理接口     │ │  sessions│ │                  │
│              │ │  api_keys│ │                  │
└──────────────┘ └──────────┘ └──────────────────┘
```

### 技术栈

| 组件 | 技术 |
|------|------|
| 后端 | Node.js + Express 4 + TypeScript (ESM) |
| 数据库 | SQLite (better-sqlite3)，WAL 模式 |
| 文件存储 | 本地文件系统 + 符号链接 |
| 反向代理 | Nginx（管理域代理 + 站点域直接服务静态文件） |
| 前端 | 原生 HTML/CSS/JS，ElevenLabs 风格设计 |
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

回滚只需重新指向 `current` 符号链接，无需 Nginx 重载。

---

## 快速开始

### 前置要求

- Node.js >= 20.0.0
- npm
- Nginx（生产环境）
- 两个域名（管理域 + 站点域）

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
- 首次访问点击「注册」创建账号
- 系统自动创建默认管理员：`admin@example.com` / `admin123`

**创建应用**
- 点击「创建应用」，填写 Slug 和标题
- Slug 规则：小写字母开头，只含小写字母、数字、连字符
- Slug 全局唯一，删除后永久保留不可重用

**发布版本**
- 在应用卡片点击「发布」，上传 Zip 文件
- 限制：Zip 最大 50MB，解压后最大 200MB，最多 2000 个文件
- 允许的文件类型：`.html` `.css` `.js` `.json` `.svg` `.png` `.jpg` `.jpeg` `.gif` `.webp` `.avif` `.ico` `.woff` `.woff2` `.ttf` `.map` `.mp3` `.ogg` `.wav` `.aac` `.m4a`

**版本回滚**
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
| GET | `/api/apps/config` | 获取站点域名配置 | 否 |
| POST | `/api/apps` | 创建应用 | 是 |
| GET | `/api/apps` | 列出我的应用 | 是 |
| DELETE | `/api/apps/:slug` | 删除应用 | 是 |

#### 版本管理

| 方法 | 路径 | 说明 | 需认证 |
|------|------|------|--------|
| POST | `/api/apps/:slug/versions` | 上传新版本（multipart，字段名 `bundle`） | 是 |
| GET | `/api/apps/:slug/versions` | 列出版本 | 是 |
| POST | `/api/apps/:slug/rollback` | 回滚到指定版本 | 是 |

#### 配额

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/quota` | 查询配额使用情况 |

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
| 应用数 | 每用户 | 创建应用时检查 |
| 磁盘空间 | 每用户 2GB | 上传版本时检查（只计各应用当前版本） |
| 磁盘空间 | 系统总计 30GB | 上传版本时检查；管理员在管理后台查看 |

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
│   ├── apps-routes.ts        # 应用 API
│   ├── versions-routes.ts    # 版本 API
│   ├── api-key-routes.ts     # API Key API
│   ├── admin-routes.ts       # 管理员 API
│   ├── quota-routes.ts       # 配额 API
│   ├── zip-validator.ts      # Zip 校验与解压
│   └── test-setup.ts         # 测试环境配置
├── public/
│   ├── login.html            # 登录页
│   ├── register.html         # 注册页
│   ├── console.html          # 控制台
│   └── admin.html            # 管理员面板
├── nginx/
│   └── nginx.conf            # Nginx 配置模板
├── data/                     # SQLite 数据库目录
├── .qoder/
│   └── settings.local.json   # Qoder CLI 本地配置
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
| slug | TEXT UNIQUE | URL 标识（不可修改） |
| title | TEXT | 显示名称 |
| active_version_id | INTEGER | 当前活跃版本 ID |
| created_at | TEXT | 创建时间 |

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
| key_hash | TEXT UNIQUE | SHA-256 哈希 |
| key_prefix | TEXT | 前缀（显示用） |
| key_value | TEXT | 完整 Key 值 |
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

### reserved_slugs — 保留 Slug 表

| 字段 | 类型 | 说明 |
|------|------|------|
| slug | TEXT PK | 被保留的 slug |
| reserved_at | TEXT | 保留时间 |

删除应用后 slug 永久保留，防止域名冲突。

---

## License

MIT
