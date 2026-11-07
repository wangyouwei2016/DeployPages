# DeployPages 动态应用托管设计（Docker 运行时 + 阿里云 RDS PostgreSQL 多租户）

- 状态：已被 2026-11-06 与 2026-11-07 两份方案取代，仅作历史参考
- 日期：2026-11-04
- 相关：`docs/specs/2026-10-28-static-publish-platform-mvp.md`（静态发布 MVP）、`docs/adr/0001-0005`

## Context（为什么做）

当前 DeployPages 只托管静态文件：上传 zip → 解压到 `/var/www/sites/<slug>/versions/<N>` → 翻转 `current` 软链 → nginx `alias` 直接出文件（`nginx/static-publish.conf:79-88`）。平台本身是 Node/Express + SQLite + PM2 + 宿主机 nginx，**没有任何容器能力**，规格里明确"平台不构建"。

用户希望发布"带后端 + 数据库"的项目。已确认方向：
- **运行时**：Docker 容器（每个动态应用一个容器）
- **数据库**：**阿里云 RDS PostgreSQL**（单实例、同 VPC 内网访问），**每应用一个独立 database + 独立账号**
- **本次产出**：完整方案设计（不写代码）

设计原则：
1. **静态路径零回归**：静态应用的 alias + `try_files` 行为必须保持。
2. **平台主进程不碰 Docker socket**：引入独立的特权 agent 进程（最小权限原则）。
3. **状态机持久化在 SQLite**：沿用现有"无迁移框架、`src/migrate.ts` 内联 DDL"约定。
4. **数据库即服务（RDS）**：平台只做"开通/授权/取连接串"，不托管数据库进程；数据库由阿里云负责备份、高可用与升级。

---

## 1. 架构总览

```
┌──────────── deploypages 用户 (PM2) ────────────┐     ┌──────── root (systemd) ────────┐
│ src/index.ts (Express)                         │     │ deploypages-agent              │
│ - console/API/静态文件                           │REST │ - 独占 /var/run/docker.sock    │
│ - 写 jobs / deployments / 期望状态               │────►│ - docker build/run              │
│ - 无 docker socket、无 dockerode                 │127.  │ - 状态对账 reconciler           │
│ - RDS 管理员连接（建库/建账号/配额）              │3100. │ - 不持有 RDS 管理员凭据          │
└────────────────────────────────────────────────┘3100└────────────────────────────────┘
                                                              │
                                                              ▼ dockerd        ┌──── 同 VPC 内网 ────┐
浏览器 ──https──► nginx ──(静态)──► /var/www/sites/<slug>/current/              │ 阿里云 RDS (PG)    │
                    └────(动态)──► proxy_pass 127.0.0.1:<hostPort> ──容器──►   │ pg-xxx.rds…:5432   │
                                                        平台主进程 ──(管理连接)─►└────────────────────┘
```

- **PM2 进程**：现有 `src/index.ts`，只做控制面，绝不引入 Docker 客户端；同时持有 RDS 管理员连接（建库建账号）。
- **Agent**：独立 systemd 服务（`src/agent-main.ts` 编译产物），唯一属于 `docker` 组的进程；通过 HMAC + 仅监听 `127.0.0.1:3100` 与主进程通信。**agent 不持有 RDS 管理员凭据**，只负责把应用自身连接串注入容器。
- **nginx**：静态应用继续 `alias`；动态应用通过生成的 `map $slug → $port` 走 `proxy_pass`。
- **RDS**：单实例、同 VPC 内网域名；白名单放行平台服务器内网地址；应用容器出站至 RDS 5432。

---

## 2. 数据模型（追加到 `src/migrate.ts`）

沿用现有 `CREATE TABLE IF NOT EXISTS` + `try/catch ALTER TABLE` 写法（`src/migrate.ts:15-22`）。

### 2.1 `apps` 扩展

```sql
ALTER TABLE apps ADD COLUMN kind TEXT NOT NULL DEFAULT 'static';       -- 'static' | 'dynamic'
ALTER TABLE apps ADD COLUMN runtime_status TEXT NOT NULL DEFAULT 'none';
   -- none|stopped|queued|building|deploying|running|unhealthy|failed
ALTER TABLE apps ADD COLUMN runtime_config TEXT;                        -- JSON（服务端校验后才落库）
ALTER TABLE apps ADD COLUMN active_deployment_id INTEGER;               -- 仅动态
CREATE INDEX IF NOT EXISTS idx_apps_kind ON apps(kind);
```

`runtime_config` 结构：
```jsonc
{
  "sourceMode": "context",          // "context"(上传含 Dockerfile 的 zip) | "image"(预构建镜像，仅管理员)
  "imageRef": null,
  "internalPort": 3000,             // 1024..65535
  "healthcheck": { "path": "/healthz", "intervalSec": 10, "timeoutSec": 3, "retries": 5, "startPeriodSec": 30 },
  "resources": { "cpus": 0.5, "memoryMb": 512, "pidsLimit": 128 },
  "egress": "internet",             // "none" | "internet" | "allowedHosts"
  "persistentDataDir": true
}
```

### 2.2 部署账本 `app_deployments`

```sql
CREATE TABLE IF NOT EXISTS app_deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  deployment_number INTEGER NOT NULL,        -- 与 versions.version_number 对齐的单调序号
  status TEXT NOT NULL DEFAULT 'queued',     -- queued|building|built|deploying|running|unhealthy|failed|superseded|stopped
  source_mode TEXT NOT NULL, source_ref TEXT,
  image_tag TEXT, image_digest TEXT, image_size_bytes INTEGER,
  build_log_path TEXT,
  env_snapshot TEXT NOT NULL DEFAULT '{}',   -- 非机密环境变量快照
  secret_versions TEXT NOT NULL DEFAULT '[]',
  runtime_config_snapshot TEXT NOT NULL,
  container_id TEXT, host_port INTEGER, temp_host_port INTEGER,
  previous_deployment_id INTEGER, failure_reason TEXT,
  build_started_at TEXT, build_finished_at TEXT, deployed_at TEXT, stopped_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
  UNIQUE(app_id, deployment_number)
);
```

### 2.3 端口分配 `app_ports`

```sql
CREATE TABLE IF NOT EXISTS app_ports (
  host_port INTEGER PRIMARY KEY,             -- 20000..29999
  app_id INTEGER NOT NULL, deployment_id INTEGER,
  allocated_at TEXT NOT NULL DEFAULT (datetime('now')), released_at TEXT,
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);
```
一个应用固定一个端口（换容器不换端口）。分配在 better-sqlite3 单事务内完成，`docker run` 时 `EADDRINUSE` 触发重试。

### 2.4 数据库绑定 `app_databases`（RDS）

```sql
CREATE TABLE IF NOT EXISTS app_databases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL UNIQUE,
  engine TEXT NOT NULL DEFAULT 'postgres',
  instance_id TEXT NOT NULL,                 -- RDS 实例 ID / 内网域名（如 pgm-xxx.pg.rds.aliyuncs.com）
  region TEXT NOT NULL,                      -- 如 'cn-shanghai'
  db_name TEXT NOT NULL UNIQUE,              -- app_000042
  role_name TEXT NOT NULL UNIQUE,            -- app_000042_u
  password_cipher TEXT NOT NULL,             -- AES-256-GCM 密文
  password_key_version INTEGER NOT NULL DEFAULT 1,
  server_host TEXT NOT NULL,                 -- RDS 内网域名
  server_port INTEGER NOT NULL DEFAULT 5432,
  ssl_mode TEXT NOT NULL DEFAULT 'require',  -- 公网/VPC 均建议 require；跨 VPC 时可用 verify-full
  status TEXT NOT NULL DEFAULT 'provisioning', -- provisioning|ready|failed|suspended|deleting
  size_bytes INTEGER, size_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);
```

> 迁移到 RDS 后需增加：`instance_id`（记录所属 RDS 实例，支持未来多实例）、`ssl_mode`（RDS 默认要求 SSL）。`server_host = 'db'` 的旧设计作废，改为 **RDS 内网域名** 直连。

### 2.5 环境变量 / 机密 `app_env_vars`

```sql
CREATE TABLE IF NOT EXISTS app_env_vars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  name TEXT NOT NULL,                        -- ^[A-Z_][A-Z0-9_]{0,63}$
  is_secret INTEGER NOT NULL DEFAULT 1,
  value_cipher TEXT, value_plain TEXT,       -- secret 用 cipher，非 secret 用 plain
  key_version INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
  UNIQUE(app_id, name)
);
```
保留名（禁止用户设置）：`DATABASE_URL, PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD, PORT, NODE_ENV, HOME, PATH, DEPLOYPAGES_*`。

### 2.6 任务队列与事件

```sql
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER, deployment_id INTEGER,
  kind TEXT NOT NULL,        -- build|deploy|stop|restart|destroy|backup|gc  (建库由主进程内联执行，不入队)
  status TEXT NOT NULL DEFAULT 'queued',  -- queued|running|succeeded|failed|canceled
  attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TEXT NOT NULL DEFAULT (datetime('now')),
  lease_owner TEXT, lease_expires_at TEXT, progress TEXT, error TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
);
CREATE TABLE IF NOT EXISTS app_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL,
  actor_user_id INTEGER, deployment_id INTEGER, type TEXT NOT NULL, detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);
```
不新建 `app_builds` 表：一次构建对应一次部署，构建历史放 `jobs`，避免 1:N join。

---

## 3. 上传产物与校验

**主路径**：上传含根级 `Dockerfile` 的构建上下文 zip，由 agent 在宿主机构建。**次路径**：管理员可提交预构建镜像引用（`config.docker.allowImageRefs`）。

`src/zip-validator.ts` **保持冻结**（它是静态路径的安全边界，且有测试断言）。新增 `src/dynamic-validator.ts`：
- 大小：压缩 ≤100MB、解压 ≤500MB、≤10000 条目（可配 `upload.dynamic.*`）
- 路径穿越：绝对路径 / `..` / 反斜杠 / NUL / Windows 设备名，**比静态更严**
- 必须存在根级 `Dockerfile`（大小写敏感）
- 拒绝 setuid/setgid/sticky 位的文件
- Dockerfile 静态 lint：阻断 `ADD http(s)://`、`RUN --mount=...,src=/`（宿主机路径逃逸）；非白名单基础镜像（`config.docker.allowedBaseImages`）第一阶段警告、后期阻断
- 忽略 `EXPOSE`，端口由 `runtime_config.internalPort` 决定，并注入 `PORT` 环境变量；容器必须监听 `0.0.0.0:$PORT`

---

## 4. 构建与部署流水线

- **谁构建**：`deploypages-agent`，**绝不**是 Express。主进程只写 `jobs` + 部署记录。
- **宿主机布局**（与静态树 `/var/www/sites` 隔离，避免被 nginx alias 暴露）：
  ```
  /var/lib/deploypages/
  ├── contexts/<appId>/d<N>/        # 解压后的构建上下文
  ├── data/<slug>/                  # 持久卷 → 容器 /data
  ├── logs/<appId>/d<N>/build.log
  └── backups/<slug>/<ts>.dump
  ```
- **任务队列**：agent 长轮询 `POST /internal/jobs/claim`，`heartbeat` 续租，`complete` 终态。用 SQLite 队列而非消息中间件（符合 ADR-0005「单机可运维」）。
- **状态机**：`queued → building → built → deploying → running`，失败转 `failed`，新部署 supersede 旧部署。
- **重启对账** `src/reconciler.ts`（agent 侧，启动时 + 每 60s）：
  - 按标签 `com.deploypages.app-id` 扫描 `docker ps`
  - 过期租约的 building/deploying → failed，可重试则重新入队
  - 活动容器消失 → `unhealthy`（不自动重建，避免崩溃循环）→ 管理端可手动 restart
  - 无对应部署的孤儿容器 → 5 分钟后回收；孤儿端口 → 释放
  - 容器内 `--restart unless-stopped` 让进程崩溃自愈，不依赖平台存活

---

## 5. 网络与路由

**推荐**：每应用固定回环端口 + nginx `map $slug → $port`。理由：静态与动态共用同一个 wildcard vhost 的 `$slug`（`nginx/static-publish.conf:79-82`），`map` 让同一 `location /` 决定走 alias 还是 proxy_pass；不引入容器 DNS resolver（nginx 是宿主机进程，解析容器名耦合度高）。

生成文件 `/etc/nginx/conf.d/deploypages-routes.conf`（`src/nginx-router.ts` 原子写 + `nginx -t` + `nginx -s reload`，互斥 + 2s 防抖）：

```nginx
map $slug $dp_backend_port { default ""; "acme-api" 20113; }
map $slug $dp_dynamic      { default "0"; "acme-api" "1"; }
```

wildcard server 的 `location /` 改为（静态逻辑原样保留）：

```nginx
location / {
    error_page 418 = @dynamic;
    if ($dp_dynamic = "1") { return 418; }

    # ---- 静态路径（与今天完全一致）----
    alias /var/www/sites/$slug/current/;
    index index.html;
    try_files $uri $uri/ /index.html;
}

location @dynamic {
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;   # map 定义在 nginx.conf
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;          # SSE / 流式
    proxy_read_timeout 3600s;     # SSE / WebSocket
    proxy_connect_timeout 5s;
    client_max_body_size 50m;
    proxy_pass http://127.0.0.1:$dp_backend_port;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
}
```

- nginx 不允许 `if` 内 `proxy_pass`，故用 `error_page 418` 跳转命名 location。
- 静态应用的 SPA fallback 不变；动态应用的路径回退由应用自身处理。
- 停止/删除应用 → 从 map 移除 → 该 slug 回落静态路径（404），与"未发布"行为一致。
- 控制台 vhost 增加 `proxy_buffering off;`（日志 SSE 用）和 `location /internal/ { return 404; }`（禁止外部访问内部 API）。
- 零停机（Phase 3）：蓝绿 —— 用临时端口起新容器 → 健康检查 → 改路由 → 停旧容器并释放旧端口。

---

## 6. 隔离与资源限制

**权限分离是关键**：主进程无 Docker 访问权；agent 唯一持有 socket。不用 docker-socket-proxy——它一旦放行 `POST /containers/create`，调用方可控制完整 `HostConfig`（`--privileged`、`-v /:/host`）。

agent 生成的 `docker run`（`HostConfig` 由封闭结构体构造，无用户可控危险字段）：

```bash
docker run -d \
  --name dp-app-<appId>-d<depId> \
  --label com.deploypages.managed=true --label com.deploypages.app-id=<appId> \
  --label com.deploypages.deployment-id=<depId> --label com.deploypages.slug=<slug> \
  --restart unless-stopped \
  --network dp-net-<appId> --network-alias app \
  -p 127.0.0.1:<hostPort>:<internalPort> \
  --user 10001:10001 --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m \
  -v /var/lib/deploypages/data/<slug>:/data:rw \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt seccomp=/etc/deploypages/seccomp-app.json \
  --pids-limit 128 --memory 512m --memory-swap 512m --cpus 0.5 \
  --ulimit nofile=1024:2048 --ulimit nproc=128:128 --stop-timeout 20 \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  -e PORT=<internalPort> -e HOME=/home/app \
  --env-file /run/deploypages/env-<appId>.env \   # 0640，run 后立即删除
  --health-cmd='wget -qO- http://127.0.0.1:<port><healthPath> || exit 1' \
  deploypages/app-<appId>:d<depId>
```

- **绝不允许**：`--privileged`、`--cap-add`、`--device`、挂载 docker.sock、`--network host`、`--pid host`（单元测试断言 `HostConfig` 无这些字段）。
- **磁盘配额**：每应用 `/data` 用 ext4 loopback 镜像（agent root 挂载）或 xfs project quota。
- **构建期隔离**：`DOCKER_BUILDKIT=1 docker build --network=<buildproxy|none>`。Phase 1 先用 `--network=none`（需 vendor 依赖），Phase 2 上白名单代理（npm/pypi/github），阻断构建期 SSRF 到 `169.254.169.254` / 平台 `127.0.0.1:3000`。构建**不注入任何机密**，禁止用户 `--build-arg`。
- **出站策略**：每应用独立 bridge；`DOCKER-USER` iptables 丢弃 RFC1918 + metadata 段。

---

## 7. 数据库供给（阿里云 RDS PostgreSQL）

**单 RDS 实例 + 每应用一个 database + 专属账号**（不选"一库多 schema"，因为 `search_path` 逃逸、`public` schema 权限、跨 schema FK 太易出错）。

### 7.1 实例与网络

- RDS PostgreSQL 实例（建议 `pgm-*` 高可用版），**同 VPC 内网访问**，通过内网域名 `pgm-xxx.pg.rds.aliyuncs.com:5432` 直连。
- RDS 白名单（IP 白名单）加入：平台服务器内网 IP（主进程管理员连接）+ 平台服务器内网 IP（应用容器出站 SNAT 后源地址，通常是同一台机器）。
- **SSL**：RDS 默认开启 SSL，连接串带 `sslmode=require`（基础校验）；如需 `verify-full` 需分发 RDS CA 到容器（Phase 3 可选）。
- **管理员账号** `dp_admin`（RDS 高权限账号：`CREATEDB` + `CREATEROLE`，非 superuser），凭据放平台主进程 `/etc/deploypages/rds.env`（0400），仅主进程可读；agent 不持有。

### 7.2 供给 SQL（主进程用 `pg` 客户端以 `dp_admin` 连接执行）

```sql
CREATE ROLE app_000042_u LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 20;
CREATE DATABASE app_000042 OWNER app_000042_u TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';
REVOKE ALL ON DATABASE app_000042 FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE app_000042 TO app_000042_u;
-- 连入新库后：
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO app_000042_u;
ALTER ROLE app_000042_u SET statement_timeout='30s', idle_in_transaction_session_timeout='60s', lock_timeout='10s', temp_file_limit='256MB';
```

> RDS 限制注意：`CREATE DATABASE` 需要模板库；`app_000042_u` 不能使用 RDS 保留账号名（如 `root`、`aliyun*`、`admin`）——命名统一 `app_<id>_u` 规避；每个实例最大连接数与库数量受规格限制，需在 quota 里按实例容量上限规划。

### 7.3 应用拿到什么（核心：用户如何获知连接信息）

**设计原则：用户根本不需要手工拼连接串——平台把标准环境变量自动注入容器。**

发布时，平台将以下环境变量写入容器的 `--env-file`（与用户在 "环境变量" 页面添加的其他变量合并），容器进程启动即可通过 `process.env.DATABASE_URL` 直接使用：

```
DATABASE_URL=postgres://app_000042_u:<pw>@pgm-xxx.pg.rds.aliyuncs.com:5432/app_000042?sslmode=require&application_name=app_000042
PGHOST=pgm-xxx.pg.rds.aliyuncs.com
PGPORT=5432
PGDATABASE=app_000042
PGUSER=app_000042_u
PGPASSWORD=<pw>
PGSSLMODE=require
```

UI 侧（"数据库"面板）对用户展示以下**只读**信息（口令默认隐藏，点“显示”走二次确认 + 审计）：
| 字段 | 示例 |
|---|---|
| 主机 | `pgm-xxx.pg.rds.aliyuncs.com` |
| 端口 | `5432` |
| 数据库名 | `app_000042` |
| 用户名 | `app_000042_u` |
| 密码 | `********`（可显示 / 可重置） |
| 连接串 | `postgres://…`（一键复制，含密码仅在“显示”后） |
| SSL | `require` |

同时提供 "复制 psql 命令" 与 "复制环境变量"（`.env` 片段）按钮，方便用户在自己的应用代码 / 本地调试中引用。

> 安全感来源：非机密字段随时可看；机密字段掩码，显示/重置都需要用户二次确认并写入 `app_events`（审计）。

### 7.4 用户在自己应用里如何“认识”这些变量

平台**自动完成**，用户无需配置。只需在自己的 Dockerfile / 代码里按约定读取：

- Node/Express：`process.env.DATABASE_URL` 或 `pg.Pool({ connectionString: process.env.DATABASE_URL })`
- Python/Flask：`os.environ["DATABASE_URL"]`
- Java：`System.getenv("DATABASE_URL")`

Dockerfile 不需要 `ENV`，**不要**把连接串写死到 `.env` 或 `COPY .env` 进镜像（会被 validator 警告，且不可维护）。如确有需要自定义变量名，可在“环境变量”面板用 `${DATABASE_URL}` 引用平台注入的值？——**不提供引用语法**（简化实现），只支持直接读 `DATABASE_URL` / `PG*`。若用户代码必须用别的变量名，建议代码自身做 `const url = process.env.CUSTOM_URL || process.env.DATABASE_URL`。

### 7.5 数据库的声明与开通时机

- 创建动态应用时可选 `withDatabase: true`（默认开），创建后立即异步开通：`INSERT app_databases(status='provisioning') → jobs(kind='provision_db')`；成功后 `status='ready'`，失败 `failed`。
- 若应用已部署后才开启数据库（或重置库），后续部署前置条件要求 `app_databases.status='ready'`，否则用上次成功部署的空连接串会报错 → 部署明确失败并在时间线提示 "数据库未就绪"。
- 关闭数据库：从 UI 选择“销毁数据库” → 生产前自动备份 → `pg_terminate_backend` → `DROP DATABASE … WITH (FORCE)` → `DROP ROLE`。

### 7.6 每应用配额与容量规划

- 默认 256MB/应用，`pg_database_size` 每 15 分钟采样；85% 警告、100% `CONNECTION LIMIT 0` 节流、150% 停容器。
- **RDS 实例容量**：平台需维护 `config.rds.maxTotalDatabases` 上限（阿里云实例有最大库数 / 连接数限制）；新应用开通前检查，超出 → 拒绝 + 管理端提示扩容。

### 7.7 备份 / 恢复

- **RDS 自动备份**（阿里云内置）是主备份策略：保留 ≥ 7 天，可按时间点恢复为**新库**。
- 平台侧额外提供**单应用逻辑备份**：`pg_dump -Fc -d app_000042` → 加密写入平台本地 `/var/lib/deploypages/backups/<slug>/<ts>.dump`，保留 7 天。
- 破坏性操作（reset/delete/restore）前自动备份。
- 恢复：`pg_restore --clean --if-exists --no-owner -d app_000042 <file>`，仅能恢复到本应用自己的库（路径从 `app_id` 推导，绝不接受 user 输入）。

### 7.8 Agent ↔ RDS 的边界

- agent **不执行 psql、不持有 RDS 管理员凭据**；它只在部署时把应用自身连接串注入容器。
- 生命周期数据库任务的执行分两类：
  - **管理类**（建库、建账号、drop、size 查询）：**主进程**直接连 RDS 执行。
  - **备份/恢复**（`pg_dump`/`pg_restore`）：主进程通过临时连接执行或交给 agent 用**应用账号**执行（不涉及管理员密码）。
- 这样即使 agent 被攻破，也拿不到 `dp_admin`，RDS 全实例隔离。

---

## 7A. 完整发布流程（用户视角端到端）

这是回答"整个发布流程是怎样的"的权威描述。以发布一个带数据库的 Node 后端为例。

### 阶段 0：前置（用户已就位）
1. 用户在 `console.html` 登录，已有应用配额。
2. 用户本地已有一个项目目录，**根目录包含 `Dockerfile`**，例如：
   ```dockerfile
   FROM node:22-alpine
   WORKDIR /app
   COPY package*.json ./
   RUN npm ci --omit=dev
   COPY . .
   ENV PORT=3000
   EXPOSE 3000
   CMD ["node", "server.js"]
   ```
   `server.js` 里监听：`app.listen(process.env.PORT || 3000, '0.0.0.0')`，数据库用 `process.env.DATABASE_URL`。

### 阶段 1：创建动态应用
1. 控制台点"新建应用" → 选择 **Dynamic app（后端 + 数据库）**。
2. 表单填写：应用名（slug，如 `acme-api`）、显示名称、内部端口（默认 3000）、健康检查路径（默认 `/healthz`）、资源规格（Small/Medium/Large）、是否开通数据库（默认开）。
3. 平台校验 slug（`^[a-z][a-z0-9-]*$`，唯一，`reserved_slugs` 防回收）→ `INSERT apps(kind='dynamic', runtime_status='none', runtime_config=…)`。
4. 若勾选数据库 → `INSERT app_databases(status='provisioning')` → 主进程内联（重试 3 次）以 `dp_admin` 连 RDS 执行 §7.2 SQL → `status='ready'`，生成密码并加密存储（不经 agent）。**此阶段用户看不到任何连接密码**，页面只显示"数据库开通中 / 已就绪"。

### 阶段 2：上传与构建
1. 用户在应用卡片点 **Deploy** → 拖入项目**文件夹**（复用现有 File System Access API 打包，动态模式允许任意文件、保留 dotfiles）。
2. 前端打包为 zip → `POST /api/apps/acme-api/deployments`（multipart）。
3. 平台 `validateDynamicZip`：大小/路径穿越/Dockerfile 存在/危险指令 → 通过则 `202 {deployment: {number: 1, status: 'queued'}}`。
4. 前端每 2 秒轮询 `GET /api/apps/acme-api/status`，并打开 `GET /deployments/1/logs?stream=1` 的 SSE 日志。
5. Agent 领取 `build` 任务 → `docker build --network=none|buildproxy` → 产出镜像 `deploypages/app-<id>:d1`，写日志文件，回报 `complete`。

### 阶段 3：容器启动与数据库注入（关键）
1. Agent 领取 `deploy` 任务 → 向主进程请求 `GET /internal/runtime/<appId>`。
2. **主进程组装运行环境**：
   - 平台固定变量：`PORT`、`HOME`、`DEPLOYPAGES_APP_ID`、`DEPLOYPAGES_SLUG`
   - **数据库变量**（若 `app_databases.status='ready'`）：用 `password_cipher` 解密 → 拼 `DATABASE_URL` 与 `PG*`（见 §7.3）
   - 用户自定义环境变量（解密机密项）
   - 若数据库未就绪且应用声明依赖数据库 → 返回错误，部署失败，时间线提示"数据库未就绪"
3. Agent 把这些变量写入 `/run/deploypages/env-<appId>.env`（0640）→ `docker run … --env-file …` → 启动后立即删除该文件。
4. 容器内进程启动，代码读 `process.env.DATABASE_URL` 连上 RDS，执行自己的建表/迁移（**应用自负 schema 生命周期**；平台只提供空库）。
5. Agent 循环健康检查 `http://127.0.0.1:<hostPort><healthPath>`，60 秒内通过 → `deploying → running`。

### 阶段 4：路由切换与访问
1. 首次部署时端口已分配（`app_ports` 20000–29999），容器以 `-p 127.0.0.1:<hostPort>:3000` 启动。
2. `src/nginx-router.ts` 在 map 中写入 `"acme-api" <hostPort>` → `nginx -t` → `nginx -s reload`（约 100–200ms）。
3. 用户浏览器访问 `https://acme-api.<siteDomain>/` → nginx 命中 `@dynamic` → `proxy_pass 127.0.0.1:<hostPort>` → 容器。
4. 控制台应用卡片变绿，显示站点链接；"数据库"面板显示连接信息。

### 阶段 5：配置/迭代/回滚/删除
- **改环境变量**：环境变量面板加 `JWT_SECRET` → 保存 → 卡片提示"需重启生效" → 点 Restart → 重新走阶段 3（复用镜像，不重建）。
- **改代码**：再次 Deploy → `d2` 构建 → 蓝绿切换（Phase 3）→ 旧 `d1` 保留用于回滚。
- **查看数据库连接**：数据库面板可"显示密码 / 复制连接串 / 复制 .env / 复制 psql 命令"，均二次确认 + 审计。
- **重置库**：输入 slug 确认 → 自动备份 → drop & recreate → 空库 → 重启应用。
- **回滚**：选择历史部署 `d1` → 用其镜像 + 配置快照、**当前**环境变量与数据库口令重新部署（不回滚 schema 迁移，UI 明确提示）。
- **删除应用**：`DELETE /api/apps/acme-api` → 202 → 依次销毁容器 → 释放端口 → 移除路由 → 删除 `/data/<slug>` → 备份后 drop 库与账号 → slug 进入 `reserved_slugs`。

### 时序图（首发）

```
用户        console        主进程(Express)        SQLite         RDS              agent            dockerd        nginx
 │  新建动态应用 │                │                  │              │                │                │             │
 ├────────────►│ POST /api/apps │                  │              │                │                │             │
 │             ├───────────────►│ INSERT apps      │              │                │                │             │
 │             │                ├─────────────────►│              │                │                │             │
 │             │                ├─ provision_db (dp_admin) ──────►│                │                │             │
 │             │◄─ DB ready ────┤                  │              │                │                │             │
 │  Deploy     │                │                  │              │                │                │             │
 ├────────────►│ POST …/deployments (zip)         │              │                │                │             │
 │             ├───────────────►│ validate → INSERT deployment+job               │                │             │
 │             │◄─ 202 queued ──┤                  │              │                │                │             │
 │             │◄────── claim build ───────────────┤              │                │                │             │
 │             │                │                  │              │◄───────────────┤ docker build   │             │
 │             │                │                  │              │                ├───────────────►│             │
 │             │ SSE logs ◄─────┤◄── log chunks ───┤              │                │                │             │
 │             │                │                  │              │◄─ complete ────┤                │             │
 │             │                │                  │              │                │ (claim deploy) │             │
 │             │                │◄─ GET /internal/runtime/<id> ───┤                │                │             │
 │             │                ├─ 解密 DATABASE_URL → env ───────┤                │                │             │
 │             │                │                  │              │◄─── env ───────┤                │             │
 │             │                │                  │              │                ├─ docker run ──►│             │
 │             │                │                  │              │◄── SELECT 1 ────┤ (app in container)           │
 │             │                │                  │              │                ├─ health ok ────│             │
 │             │                │◄─ complete(running, containerId)┤                │                │             │
 │             │                ├─ nginx-router: map slug→port ───────────────────────────────────────────────────►│ reload
 │             │◄─ running ─────┤                  │              │                │                │             │
 │  curl https://acme-api.<domain>/ ───────────────── nginx ─ proxy_pass 127.0.0.1:<port> ─ container ───────────►│
```

### 用户需要理解的三件事
1. **连接信息自动注入**：不用手写 `DATABASE_URL`，代码里直接读即可；需手填的场景（本地调试、外部 BI 工具）去"数据库"面板复制。
2. **库是空的，schema 由应用自己管**：首次启动执行迁移；平台不管表结构。
3. **构建期默认无外网**（Phase 1）：依赖必须 vendor 或经白名单代理（Phase 2）；运行期可访问 RDS 与业务外网。

---

- **静态加密**：Node 原生 `crypto` AES-256-GCM（不引原生依赖）。主密钥 `/etc/deploypages/master.key`（0400，`DEPLOYPAGES_MASTER_KEY_FILE`），生产环境缺失则**拒绝启动**。
- 密文格式：`v1:<tag-b64>:<iv-b64>:<ct-b64>`，`AAD = "<table>:<app_id>:<name>:<version>"` —— 密文被拷贝到别的行会解密失败。
- **仅运行时注入**：主进程解密后经 loopback 交给 agent；agent 写 `--env-file`（0640）并在 `docker run` 返回后**立即删除**。绝不写入 `$SITES_ROOT`、构建上下文、`app_deployments` 明文字段。
- 已知限制并写入文档：`docker inspect` 对 docker 组可见明文（env 注入固有），威胁模型假设宿主机管理员可信。
- UI/API：GET 只返回 name + 是否 secret + `pendingRestart`；批量导入 `.env`（按 `KEY|SECRET|TOKEN|PASSWORD|...` 启发式标记机密）。运行中修改 → `pendingRestart`，不自动重启。

---

## 8. API 变更

在 `/api/apps/:slug/...` 下新增（复用 `requireAuth` + `assertOwnerOrAdmin`，参照 `src/versions-routes.ts:60-64`；管理员可 stop/kill/delete，但**不可读 env**）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/apps` | **扩展** `kind`、`runtimeConfig`（校验），创建后不可改 kind |
| GET | `/api/apps` | **扩展** `kind, runtimeStatus, siteUrl, dbReady` |
| GET | `/api/apps/config` | **扩展**（保留 `siteDomain`，`public/admin.html:561` 依赖）：`dynamicEnabled, defaultResources, dynamicMaxUploadBytes, dbProvider` |
| POST | `/api/apps/:slug/deployments` | multipart，校验后 202 `{deployment}`；限速 3/min/user，单应用 1 并发构建 |
| GET | `/api/apps/:slug/deployments[/:n]` | 列表/详情；`/:n/logs?stream=1` 为 SSE（构建日志或运行时日志），`?tail=N` 非流式 |
| POST | `/api/apps/:slug/rollback` | **扩展现有**（`src/versions-routes.ts:171`）：动态走 `{deploymentNumber}`，复用镜像标签 + 配置快照，**当前**环境变量与数据库口令 |
| POST | `/api/apps/:slug/{stop\|start\|restart}` | 202，幂等 |
| GET | `/api/apps/:slug/status` | 前端 2s 轮询用轻量状态 |
| GET/PUT/DELETE | `/api/apps/:slug/env[/:name]` | 不返回值；`pendingRestart` 语义 |
| GET | `/api/apps/:slug/database` | 状态/大小/配额/备份 + 连接信息（`host,port,dbName,user,sslMode`），**默认不含口令** |
| POST | `/api/apps/:slug/database/reveal` | 返回一次完整连接串（二次确认 + 审计） |
| POST | `/api/apps/:slug/database/{reset\|rotate-password\|backups}` | reset 需输入 slug 确认，先备份 |
| GET/POST | `/api/admin/dynamic`、`/api/admin/apps/:slug/force-stop`、`/api/admin/containers/:id/logs` | 管理面 |
| GET | `/api/admin/rds/status` | RDS 实例连接数/库总数/容量上限、`maxTotalDatabases` 余量 |
| — | `/internal/*` | 仅 agent：`jobs/claim|heartbeat|complete`、`runtime/:appId`、`events`、`health`；仅 127.0.0.1 + HMAC |

---

## 9. 前端改动（概要）

- `public/console.html`：创建弹窗加「静态 / 动态」单选 + 资源预设；应用卡片按 `runtimeStatus` 显示状态胶囊与差异化操作（Deploy/Logs/Env/Database/Restart/Stop/Rollback）；部署弹窗复用现有目录打包（`packFolder`，动态模式**允许任意文件、保留 dotfiles**）；构建时间线 + SSE 日志查看器（`escapeHtml` 防注入）；Env 编辑器；数据库面板（连接信息只读展示 + `显示密码 / 复制连接串 / 复制 .env / 复制 psql` 按钮、大小条、备份、重置）；rollback 按 kind 分支。
- `public/admin.html`：应用行加 Type/Runtime 列；站点链接条件从 `active_version_id` 改为 `kind==='dynamic' ? runtime_status==='running' : active_version_id`（当前逻辑在 `public/admin.html:658`）；新增 Containers 页签；统计卡加动态应用/容器/DB 总量。
- `public/i18n.js`：`zh`/`en` 同步补齐；加 key-parity 单测。

---

## 10. 安全要点（多租户）

| 威胁 | 控制 |
|---|---|
| 容器逃逸 | non-root、cap-drop ALL、no-new-privileges、seccomp、只读根、无设备；Phase 5 可切 gVisor |
| 应用访问平台 API | 每应用独立 bridge；平台仅监听 127.0.0.1；`-p 127.0.0.1` 不暴露给容器 |
| 跨应用访问 DB | RDS 每应用独立 database + 账号；`REVOKE ALL … FROM PUBLIC`；RDS 白名单仅放行平台服务器；`dp_admin` 仅主进程持有 |
| 云元数据 / 内网 SSRF | egress 策略 + iptables 丢弃私网段；构建期 `--network=none`/白名单代理 |
| 恶意 Dockerfile（构建期 RCE） | BuildKit 隔离网络、无 `--privileged` builder、原生不支持用户 build-arg；Phase 5 rootless dockerd |
| 非白名单基础镜像/供应链 | 基础镜像白名单；Phase 5 Trivy 扫描阻断 |
| 日志泄漏机密 | `src/log-redactor.ts` 精确匹配机密值、`postgres://`、`spk_`、PEM |
| 路径逃逸 | `slug` 严格正则；所有宿主路径由 `app.id` 推导 + 前缀断言；`HostConfig` 无用户可控 bind |
| 资源耗尽 | pids/memory/cpus/ulimit、tmpfs 限额、loopback 磁盘配额、日志轮转；RDS `CONNECTION LIMIT` + `statement_timeout` + `maxTotalDatabases` |
| CSRF / 限速 | SameSite=Lax + mutating 请求校验 Origin；本地 token bucket 限速 |

---

## 11. 运维要点

- **宿主机要求**：Docker ≥24、cgroup v2、seccomp、overlay2；建议 ≥4 vCPU / 8GB / 100GB（现 `DEPLOYMENT.md:22-26` 的 1vCPU/1GB 需更新）。`daemon.json`：`live-restore: true`、`userland-proxy: false`、`default-address-pools` 避开公司 172.x。
- 防火墙仅开放 80/443；3000/3100/20000-29999 不外露。RDS 不暴露公网，仅 VPC 内网 + IP 白名单；RDS 凭据 `/etc/deploypages/rds.env`（0400）。
- **进程管理**：PM2 继续跑 `src/index.ts`；agent 用 systemd（`Restart=always`、`EnvironmentFile=/etc/deploypages/agent.env`），不适用 PM2（需 docker 组权限，用户级 PM2 不满足）。
- **监控**：agent 每 30s 采样 `docker stats`/`docker ps` → `/internal/events`；主进程每 15 分钟查 RDS `pg_database_size` 与连接数 → 管理端展示；重启循环 >3 次/小时 → `unhealthy` 告警。日志 json-file 30MB/应用、构建日志 20MB 截断。
- **RDS 运维**：阿里云负责备份/高可用/小版本升级；平台需关注连接数上限（`max_connections` 与应用 `CONNECTION LIMIT 20` 的乘积）、库数量上限、存储水位告警。
- **回滚**：保留当前 + 上一版镜像；回滚不恢复 DB 口令、不回滚 schema 迁移（UI 明确提示）。镜像被 GC 则快速失败并提供"从保留的上下文重建"。
- **停机**：Phase 1 stop-then-start（数秒 502，文档说明）；Phase 3 蓝绿（≤~200ms）。

---

## 12. 分阶段路线图

| 阶段 | 内容 | 关键文件 | 验收 |
|---|---|---|---|
| **P0 前置** | 安装 Docker、daemon/seccomp/iptables 资产、config 扩展、`.env.example` | `deploy/docker/*`, `deploy/seccomp-app.json`, `src/config.ts` | `docker run hello-world` 成功；静态功能不受影响；无 agent 配置时动态功能禁用 |
| **P1 数据模型 + agent + 单容器部署** | DDL、agent 客户端/内部路由、动态校验、`HostConfig` 构造、端口分配、nginx 路由、对账、GC | `src/migrate.ts`, `src/agent-client.ts`, `src/jobs.ts`, `src/internal-routes.ts`, `src/dynamic-validator.ts`, `src/container-manager.ts`, `src/port-allocator.ts`, `src/nginx-router.ts`, `src/reconciler.ts`, `src/agent-main.ts`, `src/dynamic-routes.ts`, `src/gc.ts`, `nginx/*` | 创建→上传→构建→部署→running；`curl https://slug.domain/` 返回应用响应；静态应用测试全绿；kill agent 中途失败可恢复 |
| **P2 RDS + 机密** | `rds-provisioner`（`pg` 客户端连 RDS 建库建账号）、`secrets`（AES-GCM）、`env-vars`、`/env`、`/database`（连接信息展示/显示/复制） | `src/rds-provisioner.ts`, `src/secrets.ts`, `src/env-vars.ts`, `src/dynamic-routes.ts`, `src/config.ts` | 新应用在 RDS 建库成功、`DATABASE_URL` 注入、应用 `SELECT 1` 通过；连接信息面板可展示/复制；reset/delete 清理库与账号 |
| **P3 日志/指标/回滚/蓝绿** | SSE 日志 + 脱敏、指标采集、stop/start/restart、回滚、蓝绿、备份 | `src/deployment-logs.ts`, `src/log-redactor.ts`, `src/metrics-collector.ts`, `src/backup-manager.ts`, `src/dynamic-routes.ts`, `src/versions-routes.ts`, `nginx/*` | 日志流式且断开释放；回滚 <30s；备份往返；OOM 转 unhealthy |
| **P4 UI** | console/admin/i18n | `public/console.html`, `public/admin.html`, `public/i18n.js`, `src/apps-routes.ts`, `src/i18n.test.ts` | 全流程浏览器可完成；zh/en 完备 |
| **P5 加固** | seccomp 收紧、Trivy、rootless、ADR、文档 | `deploy/*`, `src/image-scanner.ts`, `src/rate-limit.ts`, `docs/adr/0006-0008`, `DEPLOYMENT.md` | 应用无法访问 metadata/内网/平台；恶意上下文被拒；漏洞镜像被阻断 |

---

## 13. 关键文件清单

**修改**：`src/migrate.ts`、`src/config.ts`、`src/index.ts`、`src/apps-routes.ts`、`src/versions-routes.ts`、`src/admin-routes.ts`、`src/quota-routes.ts`、`nginx/static-publish.conf`、`nginx/nginx.conf`、`public/console.html`、`public/admin.html`、`public/i18n.js`、`DEPLOYMENT.md`、`CONTEXT.md`、`.env.example`、`src/domain-isolation.test.ts`、`docs/adr/0002-*.md`（修订）

**新建**：`src/dynamic-routes.ts`、`src/dynamic-validator.ts`、`src/container-manager.ts`、`src/port-allocator.ts`、`src/nginx-router.ts`、`src/secrets.ts`、`src/env-vars.ts`、`src/rds-provisioner.ts`、`src/backup-manager.ts`、`src/agent-client.ts`、`src/internal-routes.ts`、`src/jobs.ts`、`src/deployment-logs.ts`、`src/log-redactor.ts`、`src/rate-limit.ts`、`src/reconciler.ts`、`src/agent-main.ts`、`src/app-paths.ts`；`deploy/systemd/deploypages-agent.service`、`deploy/docker/daemon.json`、`deploy/seccomp-app.json`、`deploy/iptables-egress.sh`、`nginx/conf.d/deploypages-routes.conf.example`；`docs/adr/0006-dynamic-apps-docker-runtime.md`、`0007-aliyun-rds-one-db-per-app.md`、`0008-privileged-agent-separation.md`；测试：`src/dynamic-validator.test.ts`、`src/container-manager.test.ts`、`src/port-allocator.test.ts`、`src/secrets.test.ts`、`src/dynamic-routes.test.ts`、`src/i18n.test.ts`

---

## 14. 验证方案

**自动化**（沿用 supertest + `data/test.db`，`AGENT_MODE=fake` 用内存假 agent）：
1. `POST /api/apps {kind:'dynamic'}` → 201；`kind:'weird'` → 400
2. 无 Dockerfile / 含 `../` / 含 `ADD http://` → 400；合法 → 202 `queued`
3. 动态磁盘/应用数配额超限 → 403
4. 越权：用户 B 操作 A 的应用 → 403；admin 访问 `/api/admin/dynamic` → 200
5. `container-manager.buildHostConfig` 逐字段断言：`Privileged=false`、`ReadonlyRootfs=true`、`CapDrop=['ALL']`、Binds 仅 data 目录、无 docker.sock、`NetworkMode=dp-net-<id>`、资源限额正确
6. `port-allocator` 并发 50 次分配互不冲突；释放后复用最小号
7. `nginx-router` 生成确定性 map；并发更新只 reload 一次
8. `secrets` 往返；密文挪到别行（AAD 不匹配）抛错；部署表/事件无明文
9. 保留名拒绝；GET 脱敏；运行中 `pendingRestart`
10. 回滚下发正确镜像标签 + 当前 env
11. `domain-isolation.test.ts` 更新为更窄不变量：静态 `try_files` 保留，`proxy_pass` 仅在 `@dynamic`
12. i18n zh/en key 对齐

- `rds-provisioner`：用 `dp_admin` 建库建账号幂等；账号不能连接其他库（`psql` 到别的 db → 拒绝）；drop 清理彻底。

**staging 手动（真实 Docker + 真实 RDS，发布门禁）**：创建动态应用（勾选数据库）→ RDS 控制台/`psql` 出现 `app_0000NN` 库与账号 → 上传 → 构建 → 容器内 `SELECT 1` 成功 → 控制台“数据库”面板显示主机/库名/用户名，点“显示”得到完整连接串，复制 `.env` 可用 → `curl https://<slug>.<domain>/healthz` 200 → `/` 经 nginx 200 → SSE 日志可见且刷新后仍可见 → 修改环境变量 + 重启生效 → 回滚到 d-1 返回旧版且 DB 数据不变 → 删除后 `docker ps -a`/map 行/`app_ports`/data 目录/`app_0000NN` 库与账号全部清理 → 同机静态站 SPA fallback 仍正常 → `pm2 restart` + agent 重启能从构建中途恢复终态。

---

## 15. 风险与待确认

1. **不可信 Dockerfile 是最大风险**；Phase 1 接受残余风险，Phase 5 用 rootless 降低。**待确认**：用户是内部可信团队还是匿名？（匿名则默认只允许镜像引用模式）
2. **Phase 1 构建断网导致 `npm install` 不可用**。**待确认**：能否第一天就接入公司制品库（Harbor/Nexus）？能则 Phase 1 直接上白名单代理。
3. **`--user 10001` 会让假定 root 的镜像失败**（很多 `node:22` 示例）。建议 Phase 2 开放 `runtimeConfig.runAs`（≥10000）+ UI 警告。
4. **同宿主机共享内核**，无真正租户隔离；单机自托管成本模型的取舍，写入 ADR。
5. **RDS 依赖阿里云**：需关注实例最大库数/连接数配额（`maxTotalDatabases`），以及 RDS 内网域名/SSL CA 变更；跨 VPC 时需调整白名单。**待确认**：RDS 规格与初始 `maxTotalDatabases`、是否允许应用直连 RDS（还是必须经代理）。
6. **`domain-isolation.test.ts` 断言站点 vhost 无 `proxy_pass`**（编码 ADR-0002）——需同时修订 ADR 与测试。
7. **现有删除未清文件**（`src/apps-routes.ts:122-127`）：动态删除需异步 202，静态应顺带补上 fs 清理（现存在数据残留）。
8. **`api_keys.key_value` 明文存储**（`src/migrate.ts:81`）：动态能力下风险放大，建议 Phase 2 改为 show-once。
9. **RDS 管理员凭据** `dp_admin` 拥有建库建账号权限，一旦主进程被入侵可影响全实例；缓解：凭据文件 0400、不落日志、Phase 5 可改为调用阿里云 OpenAPI + RAM 临时凭据（STS）。
