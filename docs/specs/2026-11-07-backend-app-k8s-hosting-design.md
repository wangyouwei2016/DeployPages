# DeployPages 后端应用托管：独立 Kubernetes 集群 + NodePort + nginx 域名路由

- 日期：2026-11-07（简化版）；2026-11-08 增补代码构建（平台 VM 本机构建 + ACR）
- 状态：设计已确认；集群与域名等前置由运维手工完成；已实施
- 范围：为平台增加「后端应用」类型；静态应用路径保持零回归。本文只做设计与实施计划，不修改代码、不创建云资源。
- 取代：`2026-11-06-dynamic-app-hosting-appvm-design.md`（App VM + Docker agent）、`2026-11-04-dynamic-app-hosting-design.md`（单机 Docker + RDS）。旧稿保留为历史参考，不能与本方案叠加实施。
- 关联 ADR：`0006-kubernetes-runtime-for-backend-apps.md`、`0007-app-id-is-identity-slug-is-mutable.md`、`0009-backend-apps-share-site-domain.md`（`0008` 已被取代）

## 1. 背景与结论

平台当前只托管静态文件：用户上传 zip，解压到 `/var/www/sites/<slug>/versions/<N>`，`current` 软链指向活跃版本，nginx 泛域名直接读盘。

新增需求：用户可以创建「后端应用」，把已构建的容器镜像部署到**另一套独立 k8s 集群**，通过 NodePort 暴露，由平台 nginx 自动配置域名路由。镜像既可以由用户手工提供 digest，也可以由平台**在自身所在的 VM 上构建**：项目配置提供 Git 与端口等信息，发布时平台 clone 仓库、`docker build`、推送 ACR，再用推送得到的 digest 直接部署到 k8s。

本版方案的边界：

- 后端应用**无状态**：不挂 PVC，不保存跨部署数据，不做备份与恢复。Pod 重建即丢失容器内全部写入，这是明确接受的产品约束。
- 集群、namespace、RBAC、镜像拉取凭据、域名/证书、VPC 和网络策略等基础设施与运维安全由运维手工提供；平台只消费一份 namespace 级 kubeconfig 和配置项。
- 域名沿用现有站点域，不新增注册域。

本文的结论：

- 用 k8s 取代旧稿的「单台 App VM + Docker + 特权 agent」。不引入 agent，平台进程通过受限 ServiceAccount 直接调用 k8s API。
- 后端应用只接受**批准仓库中的不可变镜像 digest**；平台在自身 VM 上执行 `git clone` + `docker build`，推送 ACR 后以 digest 部署。
- 构建通道是**平台进程本机执行的构建任务**：用户在“项目配置”里维护 Git 地址、凭据、分支、Dockerfile 路径、程序端口和环境变量；Git 密码加密保存，发布时在临时目录 clone、构建、推送，结束后清理工作区和本地镜像。ACR 推送账号在平台 `.env` 中配置。
- 每个后端应用一组 k8s 资源：1 个 Deployment（副本固定 1，`Recreate`）、1 个 NodePort Service、1 个 Secret，统一放在运维预置的 `deploypages` namespace，资源名用 `app-<App ID>`。
- 入口仍由平台 VM 上的 nginx 承担：为每个后端应用生成精确 server 块 + upstream（列全部 k8s 节点 IP），由 root 窄权限助手原子写配置、`nginx -t`、reload，失败回滚。
- 后端应用与静态应用共用现有站点域 `*.agentic-ai.ali.bba.cloud.bmw` 和同一 slug 命名空间；后端 slug 用精确 server 块压过静态泛域名块。
- 部署是「镜像 digest + 配置快照」的不可变记录；`Recreate` 停旧启新；失败不自动回滚，人工回滚追加新记录；任意时刻只有一个写者。
- 删除应用立即移除全部 k8s 资源、nginx 路由和数据库行；slug 立刻可被复用。

本方案明确**不承诺高可用、持久化或数据恢复**：集群多节点、nginx upstream 做故障转移，但单副本意味着节点故障需要人工恢复；平台 VM 与 nginx 仍是单点。

## 2. 决策摘要

| # | 决策 | 结论 |
|---|---|---|
| 1 | 运行时 | 独立 k8s 集群；旧 App VM / Docker agent 方案作废 |
| 2 | 交付物 | 批准仓库的 `repo@sha256:...`；平台可在自身 VM 上从 Git 构建、推送 ACR 并直接部署 digest |
| 3 | 状态 | 后端应用无状态，不挂 PVC、不做备份与恢复 |
| 4 | 使用者 | 管理员授予试点资格的用户，服务端强制校验 |
| 5 | 副本模型 | 副本固定 1，`Recreate`，单写者 |
| 6 | 版本模型 | 新增 `deployments` 实体；静态 `versions` 不动 |
| 7 | 身份 | `App ID` 是身份；静态 slug 可变、删除后可复用；后端 slug 创建后不可变 |
| 8 | 域名 | 沿用现有站点域；静态与后端共用 slug 命名空间 |
| 9 | 控制面 | 平台 VM 持有运维提供的 namespace 级 kubeconfig |
| 10 | namespace | 运维预置共享 `deploypages`，按 pod label 区分应用 |
| 11 | 入口故障转移 | 每应用 upstream 列全部节点 IP，`proxy_next_upstream` |
| 12 | nginx 改配 | root 窄权限助手 + 固定模板；Node 进程无 sudo |
| 13 | 删除 | 立即删除资源、路由与记录；不保留数据 |
| 14 | 机密 | 环境变量只写 k8s Secret，平台不落库；仅应用所有者可在项目配置中读取回填 |
| 15 | 网络与隔离 | 由运维在 namespace 层提供；平台不生成 NetworkPolicy |
| 16 | 健康检查 | 用户端口 + 可选路径，只做 readiness，不做 liveness |
| 17 | 日志 | 实时 tail + 最近 500 行；不落平台磁盘 |
| 18 | 资源 | 三档 CPU/内存预设；每用户 5 个后端应用及 CPU/内存上限 |
| 19 | 试点资格 | `users.can_deploy_backend` 布尔字段 |
| 20 | 镜像仓库 | 仓库前缀白名单 + 集群预置 imagePullSecret |
| 21 | 部署失败 | 保持 failed、保留 Pod、人工回滚、回滚追加记录 |
| 22 | 传输 | nginx → NodePort 走 VPC HTTP，安全边界由运维网络策略保证 |
| 23 | 状态真相 | k8s 是运行时真相；SQLite 存期望状态与历史；reconciler 对账 |
| 24 | MVP 操作 | 部署、回滚、停止、启动、重启、日志、环境变量、删除 |

## 3. 领域模型

完整术语见 `CONTEXT.md`。与本次相关的核心区分：

- **应用类型**：`static` / `backend`，创建后不可变。现有应用默认 `static`。
- **静态应用**：发布包 → 版本 → 当前版本。发布、回滚都只改变文件快照。
- **后端应用**：镜像 → 部署 → 当前部署。部署是「镜像 digest + 配置快照」的不可变记录；应用本身不持有持久数据。
- **App ID**：不可变内部身份，用于 k8s 资源名、审计与历史记录。slug 只是访问地址的一部分。
- **试点资格**：允许创建后端应用的用户范围，服务端强制校验，不只是隐藏 UI。

术语冲突已裁决：静态应用 slug 可改名，所有应用删除后 slug 可复用，后端应用 slug 创建后不可变；`App ID` 才是身份，`docs/adr/0004` 由 `0007` 取代。

静态与后端应用共用 slug 的全局唯一命名空间；一个 slug 只能属于一个应用。静态应用改名只更新目录与路由，不改 k8s 资源名；后端应用不允许改 slug，只允许改标题，更换访问地址需删除重建。

## 4. 架构

```text
浏览器 ──https──► 平台 VM / nginx
                    ├─ 管理域                    → 127.0.0.1:3000 (Express)
                    ├─ 站点域泛域名（静态）       → /var/www/sites/{slug}/current/
                    └─ 站点域精确 server（后端） → upstream: 全部 k8s 节点:NodePort
                                                       │ VPC HTTP
                                                       ▼
┌──────────────── k8s 集群（独立，运维提供） ────────────────┐
│ namespace: deploypages（预置）                             │
│  app-<id>        Deployment (replicas=1, Recreate)         │
│  app-<id>-svc    Service (NodePort)                        │
│  env-app-<id>    Secret                                    │
└────────────────────────────────────────────────────────────┘
        ▲ k8s API（命名空间级 kubeconfig）
        │
平台 VM / Express ── SQLite（期望状态、部署历史）
```

- 平台进程不接触 Docker socket，也不在集群内运行 agent。
- 平台 VM 是控制面；集群是数据面；nginx 是唯一入口。
- NodePort 不直接暴露给公网，只允许平台 VM 访问；该约束由运维安全组保证。
- 没有持久卷、没有备份 Job、没有 OSS。

## 5. Kubernetes 资源合同

### 5.1 应用合同

用户镜像必须满足：

- **无状态**：不依赖任何跨重启保留的数据；容器文件系统可随时丢弃。需要持久化的数据必须放在平台之外（用户自己的数据库等），本方案不提供。
- 监听 `0.0.0.0:$PORT`，`PORT` 由平台注入；内部端口与容器端口一致。
- 以非 root 用户运行，兼容 UID/GID `10001`；不要求额外 capabilities。
- 根文件系统只读；只能写 `/tmp`（内存盘，64MiB 上限）。
- 不依赖 ServiceAccount、Docker socket、宿主机路径或云元数据。
- 处理 SIGTERM，30 秒内退出，避免部署时被迫强杀。
- 提供 readiness 路径，就绪时返回 2xx；平台只做 readiness，不做 liveness。
- 镜像来自批准仓库，使用不可变 digest；镜像必须能在非 root、只读根下启动。

### 5.2 命名与标签

| 资源 | 名称 |
|---|---|
| Deployment | `app-<appId>` |
| Service | `app-<appId>-svc` |
| Secret | `env-app-<appId>` |

统一标签：

```yaml
deploypages.io/managed: "true"
deploypages.io/app-id: "<appId>"
deploypages.io/app-kind: "backend"
deploypages.io/deployment-id: "<deploymentId>"
```

资源名只依赖 `App ID`。删除后 slug 复用不会重命名或复用集群资源；后端应用 slug 创建后不可变。

### 5.3 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app-<appId>
  namespace: deploypages
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      deploypages.io/app-id: "<appId>"
  template:
    metadata:
      labels:
        deploypages.io/app-id: "<appId>"
        deploypages.io/deployment-id: "<deploymentId>"
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: "<allowlisted-repo>@sha256:<digest>"
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: <port>
          envFrom:
            - secretRef:
                name: env-app-<appId>
          env:
            - name: PORT
              value: "<port>"
            - name: HOME
              value: /tmp
          resources:
            requests: { cpu: "<cpu>", memory: "<memory>" }
            limits:   { cpu: "<cpu>", memory: "<memory>" }
          readinessProbe:
            httpGet: { path: "<healthPath>", port: <port> }
            initialDelaySeconds: 5
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 24
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: { drop: ["ALL"] }
          volumeMounts:
            - { name: tmp, mountPath: /tmp }
      volumes:
        - name: tmp
          emptyDir: { medium: Memory, sizeLimit: 64Mi }
```

硬约束：

- 只用 `Recreate`；`subPath`、hostPath、持久卷全部禁止。
- 不做 liveness。单副本下误杀会直接停机，也无法判断业务是否真的卡死。
- 根文件系统只读；临时文件只能写 `/tmp`，重启即清空。应用合同必须写清楚。
- 不挂 ServiceAccount token，不使用 hostNetwork、privileged、设备或额外 capabilities。
- 不注入用户自定义的 Pod 字段；所有资源参数由平台模板生成。

### 5.4 Service

```yaml
apiVersion: v1
kind: Service
metadata:
  name: app-<appId>-svc
  namespace: deploypages
spec:
  type: NodePort
  selector:
    deploypages.io/app-id: "<appId>"
  ports:
    - name: http
      protocol: TCP
      port: <port>
      targetPort: <port>
      nodePort: <allocatedNodePort>
  externalTrafficPolicy: Cluster
```

- NodePort 由平台从配置区间分配并写入 `apps.node_port`，显式传给 Service，不依赖 k8s 随机分配；区间必须落在集群 `service-node-port-range` 内；冲突时换下一个端口并重试。
- NodePort 在应用生命周期内保持不变，重新部署不换端口。
- `Cluster` 策略让任一节点都能转发到 Pod，这是 nginx upstream 列全部节点的基础。
- 代价：源地址会被 SNAT 成节点 IP；应用看到的客户端 IP 以 nginx 的 `X-Forwarded-For` 为准。
- 首版只支持 TCP/HTTP，不支持 UDP 或 gRPC。

### 5.5 环境变量

- 用户在“项目配置”里维护环境变量；保存时以界面提交的完整集合替换 k8s Secret `env-app-<appId>` 的内容：新增/修改直接写入，界面中删掉的变量从 Secret 中移除，全部清空则删除 Secret。变量不落平台数据库。
- 每行一个 `KEY=VALUE`；空值表示空字符串，删除整行表示移除该变量。
- 读取项目配置时，平台从 Secret 解码后把值回填给应用所有者（响应 `Cache-Control: no-store`），便于直接编辑；其他用户读不到该应用的配置。环境变量标题旁显示对应的 Secret 名称 `env-app-<appId>`。
- 保留名禁止用户设置：`PORT`、`HOME`、`PATH`、`NODE_ENV`、`HOSTNAME`、`KUBERNETES_*`、`DEPLOYPAGES_*`。
- 保存后立即更新 Secret，但运行中的 Pod 不会重启；新值在下次构建/部署创建新 Pod 时生效。
- Secret 的静态加密与访问控制由运维在集群层负责；k8s Secret 默认只是 base64，不是加密。

### 5.6 镜像与拉取

- 只接受 `repo@sha256:<64 hex>`，不接受 tag、`latest` 或用户提供的仓库凭据。
- 仓库前缀必须在运维配置的白名单内，例如 `registry.example.com/deploypages/`。
- 集群使用预置的 imagePullSecret；平台不保存、不转发用户仓库密码。
- 镜像不存在、拉取失败表现为 `ImagePullBackOff` → readiness 超时 → 部署 failed，平台展示 Pod 事件。

### 5.7 代码构建（平台 VM 本机 + ACR）

构建是可选的入口，产物仍然必须是批准仓库里的不可变 digest；部署路径不区分镜像来源。

**项目配置**

- 后端应用创建后，第一个操作是“项目配置”，保存构建与运行所需的设置：Git 地址、可选用户名/密码、分支（默认 `main`）、Dockerfile 路径（默认 `Dockerfile`）、程序端口、环境变量、数据卷路径（首版仅占位）。
- “验证连接”用当前填写的凭据（未填密码时用已保存的）执行 `git ls-remote --heads <url>`，超时默认 10 秒，成功后返回分支列表供用户点选；凭据只在内存中用于本次校验。
- Git 密码用 `BACKEND_CREDENTIAL_KEY`（32 字节，AES-256-GCM）加密后存 `apps.git_secret`；读取项目配置时把解密后的密码回填给应用所有者（响应带 `Cache-Control: no-store`），保存接口本身不回显密码，其他用户拿不到该应用配置。
- 清除凭据的方式是用户名与密码都留空；修改用户名时必须同时提供新密码。
- 程序端口保存到 `runtime_config`；保存后不重建现有 Pod，下次构建/部署时生效。NodePort 在应用生命周期内不变。
- 用户名/密码只支持 http(s) 仓库；ssh/git 形式只支持公开访问。

**发布流程**

- 用户点击“发布”后，平台先把应用置为 `queued` 并返回 202，由后台队列执行构建（默认同时 1 个，`BACKEND_BUILD_CONCURRENCY`）。
- 每个构建在 `BACKEND_BUILD_ROOT` 下创建临时工作区执行 `git clone --depth 1 --single-branch --branch <branch>`；http(s) 凭据通过 `GIT_ASKPASS` 临时脚本传入，不进入命令行参数。
- 使用临时 `DOCKER_CONFIG` 目录执行 `docker login <registry> --password-stdin`（账号来自 `BACKEND_REGISTRY_USERNAME` / `BACKEND_REGISTRY_PASSWORD`），随后 `docker build -f <dockerfile> -t <repo>:<commit>`、`docker push`。
- 用 `docker image inspect` 的 `RepoDigests` 解析出 `repo@sha256:...`；tag 使用 commit 前 12 位。
- 推送成功后复用现有部署流程：校验 digest 与白名单、配额和并发，然后入队部署；若当前活跃部署已是同一 digest，则不追加记录，只补齐 `gitCommit`（幂等）。
- 构建失败只更新应用的 CI 状态与错误信息（含最后一行命令错误），不产生部署记录，不影响当前运行版本。
- 构建结束后删除临时工作区、临时 docker 配置与本地镜像；单次构建总超时 `BACKEND_BUILD_TIMEOUT_MS`（默认 15 分钟）。
- 镜像仓库按 slug 自动派生：`BACKEND_REGISTRY_PREFIXES` 第一项 + `/` + slug。ACR 中同名命名空间需提前存在；该前缀同时受部署白名单约束。
- 应用新增 `ci_status`（`idle|queued|building|success|failed`）、`ci_error`；部署记录新增 `git_commit`。平台重启时把残留的 `queued`/`building` 标记为失败。

**边界**

- 平台保存项目配置（Git 地址、分支、Dockerfile 路径、可选用户名和加密后的密码）；Git 密码以密文入库，ACR 推送账号只存在平台 `.env`，构建日志不落库（失败原因只保留一行摘要）。
- 构建配置不全（镜像前缀、ACR 账号或密码任一缺失）时，控制台只显示手动镜像部署。
- 平台不解析 Dockerfile、不做构建缓存；构建串行排队，资源与主机隔离由运维保障。

### 5.8 运维前置（手工完成，不属平台代码）

| 项 | 要求 |
|---|---|
| 集群 | 至少 2 节点；节点内网 IP 清单交给平台配置 |
| NodePort | 规划一段保留区间，落在 `service-node-port-range` 内，且不与集群其他服务冲突 |
| namespace | 预置 `deploypages` |
| kubeconfig | 命名空间级 ServiceAccount，允许 `deployments`/`services`/`secrets`/`pods`/`pods/log` 的 CRUD 与 watch；禁止 `nodes`、`pods/exec`、`pods/portforward` |
| 拉取凭据 | 预置 imagePullSecret，供工作负载引用 |
| VPC | 平台 VM 可访问 k8s API 与节点 NodePort；NodePort 不对公网开放 |
| DNS/证书 | 沿用现有 `*.agentic-ai.ali.bba.cloud.bmw` 泛域名与证书，无需新增 |
| 网络隔离 | 如需默认拒绝或出站白名单，由运维在 namespace 层配置；平台不生成 NetworkPolicy |
| 构建主机 | 平台 VM 需安装 `git` 与 `docker`，运行平台的服务账号可调用 docker（通常加入 docker 组）；预留构建磁盘空间（`BACKEND_BUILD_ROOT`），并能访问 Git 仓库与 ACR |
| 推送凭据 | 平台 `.env` 配置 `BACKEND_REGISTRY_USERNAME` / `BACKEND_REGISTRY_PASSWORD`（ACR 推送账号），只用于构建时临时 `docker login` |

### 5.9 平台连接 k8s 的方式

二选一，同时配置时首次调用即报错：

| 方式 | 配置 |
|---|---|
| kubeconfig 文件（推荐） | `K8S_KUBECONFIG=/etc/deploypages/kubeconfig`，文件 `chmod 600`；可用 `K8S_CONTEXT` 指定 context，默认用 `current-context` |
| 显式凭据 | `K8S_API_URL` + `K8S_TOKEN` + `K8S_CA_CERT_PATH` |

kubeconfig 支持 `token`、`tokenFile`、客户端证书（`client-certificate(-data)` / `client-key(-data)`）、basic auth、`certificate-authority(-data)` 与 `insecure-skip-tls-verify`；相对路径按 kubeconfig 所在目录解析。不支持 `exec` 凭据插件（kubelogin/browser 登录等）和 `auth-provider`，这两种情况会给出明确报错，需运维换成静态 token 或客户端证书。凭据只在首次调用时读取并缓存，轮换后需重启平台进程。目标命名空间固定为 `deploypages`（代码内硬编码，不读环境变量，也不取 kubeconfig context 里的 namespace）。

## 6. 控制面与数据模型

沿用现有 `src/migrate.ts` 的内联 DDL 与 `try/catch ALTER` 模式，不引入迁移框架。

### 6.1 增量表

```sql
ALTER TABLE users ADD COLUMN can_deploy_backend INTEGER NOT NULL DEFAULT 0;
ALTER TABLE apps  ADD COLUMN kind TEXT NOT NULL DEFAULT 'static';
ALTER TABLE apps  ADD COLUMN desired_state TEXT NOT NULL DEFAULT 'none';   -- none|running|stopped|deleted
ALTER TABLE apps  ADD COLUMN backend_status TEXT NOT NULL DEFAULT 'none';  -- none|deploying|running|stopped|failed|deleting
ALTER TABLE apps  ADD COLUMN active_deployment_id INTEGER;
ALTER TABLE apps  ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE apps  ADD COLUMN node_port INTEGER;
ALTER TABLE apps  ADD COLUMN runtime_config TEXT;             -- JSON：port/healthPath/tier
-- 项目配置；Git 密码以 AES-256-GCM 密文保存
ALTER TABLE apps  ADD COLUMN git_url TEXT;
ALTER TABLE apps  ADD COLUMN git_branch TEXT;
ALTER TABLE apps  ADD COLUMN dockerfile_path TEXT;
ALTER TABLE apps  ADD COLUMN git_username TEXT;
ALTER TABLE apps  ADD COLUMN git_secret TEXT;
ALTER TABLE apps  ADD COLUMN ci_status TEXT NOT NULL DEFAULT 'idle';  -- idle|queued|building|success|failed
ALTER TABLE apps  ADD COLUMN ci_build_url TEXT;                      -- 历史字段，本机构建不再写入
ALTER TABLE apps  ADD COLUMN ci_error TEXT;
ALTER TABLE apps  ADD COLUMN ci_updated_at TEXT;
```

```sql
CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  deployment_number INTEGER NOT NULL,
  image_ref TEXT NOT NULL,              -- repo@sha256:...
  image_digest TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,        -- JSON：port/healthPath/tier 快照
  status TEXT NOT NULL DEFAULT 'queued',-- queued|deploying|ready|failed|superseded
  node_port INTEGER,
  k8s_generation INTEGER,
  failure_reason TEXT,
  created_by INTEGER,
  git_commit TEXT,                      -- 构建检出并部署的 commit
  build_url TEXT,                       -- 历史字段，本机构建不再写入
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(app_id, deployment_number)
);
```

约束：

- `apps.kind` 创建后不可变；`apps.node_port` 首次部署时分配，删除应用后释放。
- 后端部署不再写 `versions`；静态版本 API 对 `kind=backend` 返回 409。
- `deployments` 是追加式历史；回滚不修改旧记录，而是新增一条。应用删除时一并删除该应用的历史。
- 环境变量只存在于 k8s Secret，平台数据库不保存名称或值；读取项目配置时按需从 Secret 解码回填给所有者。Git 密码只保存密文，明文仅在读取配置、构建或校验时短暂驻留内存。
- 没有资源账本：NodePort 记录在 `apps`，不存在需要跨应用保留的存储或备份对象。

### 6.2 状态机

```text
desired_state: none ──首次部署成功──► running
               running ──stop──► stopped
               stopped ──start──► running
               * ──delete──► 记录删除

backend_status: none → deploying → running
                       deploying → failed
                running → stopped
                *       → deleting → 记录删除
```

- `deployments.status`：`queued → deploying → ready`；失败 `failed`；新的成功后旧的标记 `superseded`。
- 部署失败时 `active_deployment_id` 仍指向最后一次成功的部署，`backend_status=failed`；人工回滚会追加新记录。
- 一次部署、回滚、删除都按应用串行；并发请求返回 409。
- 平台必须单实例运行；若未来多实例，操作前必须获取数据库租约，不能靠进程内锁。

### 6.3 Reconciler

- 平台启动时和每 10 秒对账所有后端应用。
- 以 k8s Deployment `.status`、Pod 状态、Service `nodePort` 为准，更新 `backend_status` 和 `deployments.status`。
- 发现漂移（Pod 被删、Deployment 被改、NodePort 不一致）按期望状态修复或告警。
- 平台重启时如果存在 `deploying` 记录：检查 Deployment 是否 ready；ready 则收敛为 running，否则标记 failed，**不自动再启动第二个写者**。

## 7. 生命周期

### 7.1 创建

1. 校验试点资格、slug 格式/唯一性、端口（1024–65535）、healthPath（以 `/` 开头）、资源档位、用户配额。
2. 写 `apps(kind='backend', desired_state='none', backend_status='none', generation=0)`；未部署前 reconciler 不创建任何 k8s 资源。
3. NodePort 留到首次部署时分配。

### 7.2 首次部署

1. 校验镜像 digest 与仓库前缀；校验配额与并发。
2. 分配 NodePort（如尚未分配），追加 `deployments(status='queued')`，`generation++`。
3. Worker 确保 Secret 存在（环境变量在项目配置保存时写入，未配置时创建空 Secret），按项目配置的端口创建 Service（NodePort）和 Deployment。
4. 等待 readiness（最长 120 秒），同时观察 Pod 事件与崩溃循环。
5. 成功：`deployments.status='ready'`、`apps.active_deployment_id`、`desired_state='running'`、`backend_status='running'`，由 nginx 助手按 slug 添加域名路由。
6. 失败：`deployments.status='failed'`、`backend_status='failed'`，保留 Pod 供查日志，不添加路由（该 slug 仍落到静态泛域名 404）。

### 7.3 重新部署

1. 追加新部署记录，保留旧记录。
2. 将现有 Deployment 缩到 0，等待 Pod 退出（最多 60 秒）；确认旧写者停止。
3. 使用当前 `runtime_config`（新镜像、端口、健康路径）更新 Deployment；Secret 在项目配置保存时已更新；NodePort 不变。
4. 等待 readiness；成功标记 ready、旧的标记 superseded；失败保持 failed，**不自动拉起旧镜像**。
5. 部署期间 Service 没有 ready endpoint，nginx 返回 503 并由维护页接管；这是已接受的停机窗口。

### 7.4 回滚

- 用户选择历史部署序号；用**该部署的镜像 + 该部署的非机密配置快照 + 当前环境变量**追加一条新部署。
- 不改历史记录。没有可回滚的数据，因此回滚只影响代码与配置。

### 7.5 停止 / 启动 / 重启

- 停止：`desired_state=stopped`，Deployment 缩到 0；路由保留，返回维护页。
- 启动：`desired_state=running`，按当前 active 部署重新应用；等待 readiness。
- 重启：删除 Pod 让 Deployment 重建；等待 readiness；停止状态下等价于启动。

### 7.6 删除

1. 校验归属/管理员权限；要求输入 slug 确认。
2. `desired_state=deleted`，缩到 0，确认 Pod 退出。
3. 删除 Deployment、Service、Secret，并清除该应用的 `deployments` 历史。
4. 移除 nginx 路由；删除应用行；释放 NodePort。
5. 任一步失败保持 `deleting`，由 reconciler 重试；不能先删记录再希望外部清理成功。
6. 完成后 slug 立即可以再次被创建；新应用获得新的 App ID，不复用旧资源名。
7. 管理员删除用户时，先对该用户的每个后端应用执行同一流程。

## 8. nginx 域名路由

### 8.1 域名

- 管理域：不变，`deploypages.agentic-ai.ali.bba.cloud.bmw`。
- 站点域：不变，`*.agentic-ai.ali.bba.cloud.bmw`。静态应用由泛域名 server 直接读盘；后端应用用精确 server 块覆盖同一域名下的某个 slug。
- 证书沿用现有泛域名证书，不新增域名。
- HTTP 80 由现有泛域名块统一 301 到 HTTPS。
- 同域意味着后端应用可以设置 `Domain=cloud.bmw` 的 cookie，与管理域存在竞争面；这是本版接受的取舍，见 ADR-0009。

### 8.2 路由生成

每个后端应用生成一个精确 server 块 + 一个 upstream。精确 `server_name` 优先于泛域名，未注册的 slug 落到泛域名 server（静态目录不存在则 404）。

```nginx
upstream backend_app_<appId> {
    server <node1-ip>:<nodePort>;
    server <node2-ip>:<nodePort>;
}

server {
    listen 443 ssl;
    http2 on;
    server_name <slug>.agentic-ai.ali.bba.cloud.bmw;

    ssl_certificate     /etc/nginx/ssl/agentic-ai.ali.bba.cloud.bmw.crt;
    ssl_certificate_key /etc/nginx/ssl/agentic-ai.ali.bba.cloud.bmw.key;

    location / {
        proxy_pass http://backend_app_<appId>;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;              # SSE
        proxy_read_timeout 3600s;         # WebSocket / SSE
        proxy_connect_timeout 5s;
        proxy_next_upstream error timeout http_502 http_503 http_504;
        client_max_body_size 50m;

        error_page 502 503 504 = @maintenance;
    }

    location @maintenance {
        internal;
        default_type text/html;
        return 503 "<!doctype html>... (美化错误页：状态码 503 + 友好提示，见 nginx-router/server.mjs) ...";
    }
}
```

- `connection_upgrade` map 放在主 nginx 配置；如果还没有就补上。
- 停止、失败、部署中：路由保留，Service 无 ready endpoint，nginx 走维护页。
- 删除后：路由移除，slug 落到泛域名块。
- WebSocket/SSE 首版支持；HTTP/2 到应用不做，gRPC 不支持。
- 应用通过 `Host`、`X-Forwarded-Proto`、`X-Forwarded-For` 识别外部请求；NodePort SNAT 后源 IP 不可靠。

### 8.3 改配权限

- nginx 由一个 root 所有的 systemd 助手管理，监听本机 Unix socket（`/run/deploypages/nginx-router.sock`，属组 `deploypages`，0660）。
- 平台发送完整路由快照 `{revision, routes:[...]}`，字段只允许 slug、App ID、NodePort、节点 IP 列表、状态。
- 助手用固定模板渲染 `/etc/nginx/conf.d/deploypages-backends.conf`：临时文件 + rename 原子替换，`nginx -t`，reload；失败恢复上一版并返回错误。
- 平台串行化路由更新，2 秒去抖，记录 revision；失败重试并告警。
- Node 进程没有 sudo，也不能写 nginx 配置目录；助手不接受任何原始 nginx 指令。

## 9. 安全边界

| 威胁 | 控制 |
|---|---|
| 容器逃逸 / 提权 | non-root、只读根、cap-drop ALL、no-new-privileges、RuntimeDefault seccomp、无设备、无 hostPath |
| 恶意镜像 | 仅批准仓库 + digest；构建不在业务节点执行；镜像扫描由仓库侧负责（首版不承诺） |
| 构建代码执行 | 用户 Dockerfile 在平台 VM 上执行，等价于执行用户代码；平台 VM 只额外授予 docker 调用权限，不放置其他高权限凭据。需要更强隔离时由运维把构建迁到独立主机 |
| 机密泄漏 | 值只进 k8s Secret；API 只回显变量名；静态加密由运维在集群层负责 |
| 用户凭据泄漏 | Git 密码加密入库、构建时经 `GIT_ASKPASS` 传入；ACR 推送账号只存 `.env`，构建时用临时 `DOCKER_CONFIG` 登录，结束即删除 |
| 资源耗尽 | Pod limits、每用户配额、NodePort 保留区间 |
| 跨应用网络 / 出站 | 由运维在 namespace 层配置；平台不生成策略，也不承诺隔离强度 |
| 认证域 cookie 竞争 | 后端与静态、管理域同属 `cloud.bmw`；接受该风险，试点范围内使用 |
| 传输嗅探 | nginx → NodePort 走 VPC HTTP；由运维安全组限制来源与路径 |
| 越权 | owner/admin 校验；试点资格服务端校验 |

共享 namespace 是有意识的取舍：配额、Secret、网络的隔离弱于每应用 namespace。首版只对试点用户开放；如果用户可信边界扩大，必须重新评估 namespace 与域名方案。

## 10. API

所有接口复用现有 `requireAuth` / `requireAdmin`，并增加 `requireBackendPilot`。归属校验沿用现有规则。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/apps` | 扩展 `kind`、`runtimeConfig`（端口、健康路径）、`tier`；`kind` 不可变 |
| GET | `/api/apps/config` | 扩展 `backendEnabled`、可用档位、`backendBuildEnabled` |
| GET | `/api/apps` | 扩展 `kind`、`backendStatus`、`siteUrl` |
| PATCH | `/api/apps/:slug` | 静态应用可改标题和 slug；后端应用只能改标题，改 slug 返回 409 |
| GET | `/api/apps/:slug/project-config` | 项目配置（Git/分支/Dockerfile/端口、回填的 Git 密码与环境变量值）、构建目标与启用状态；仅所有者可读 |
| PATCH | `/api/apps/:slug/project-config` | 保存 Git 连接、分支、Dockerfile、程序端口与环境变量（整集合替换，缺省变量即删除）；密码加密入库，保存响应不回显密码 |
| POST | `/api/apps/:slug/git/validate` | 用提交的凭据或已存凭据执行 `git ls-remote`，返回 `{ok, branches}` |
| POST | `/api/apps/:slug/deployments` | `{image}`，校验 digest/仓库/配额/并发，202；端口与环境变量取自项目配置 |
| GET | `/api/apps/:slug/deployments` | 部署历史、状态、镜像、时间 |
| GET | `/api/apps/:slug/build` | 派生镜像仓库与构建启用状态 |
| POST | `/api/apps/:slug/builds` | 按已保存的项目配置排队构建，202；未完成项目配置、已有构建或应用繁忙返回 409 |
| GET | `/api/apps/:slug/deployments/:n/logs` | `?tail=500` 或 `?follow=1`（SSE）；只读当前/上次容器日志 |
| POST | `/api/apps/:slug/rollback` | 扩展现有路由，按 kind 分支；后端用 `{deploymentNumber}`，追加新部署 |
| POST | `/api/apps/:slug/stop` / `start` / `restart` | 202，幂等 |
| GET | `/api/apps/:slug/status` | 轻量状态，供 2 秒轮询 |
| GET | `/api/apps/:slug/env` | 从 Secret 读取变量名，值不可读；修改通过项目配置保存 |
| DELETE | `/api/apps/:slug` | 立即删除资源与记录；slug 可复用 |
| GET | `/api/admin/backend` | NodePort 使用、失败部署、每用户配额 |
| PUT | `/api/admin/users/:id/backend-pilot` | 授予/撤销试点资格 |

静态接口的边界：

- `POST /api/apps/:slug/versions`、`GET /versions` 对 `kind=backend` 返回 409；`POST /rollback` 按 kind 分支，静态只接受 `version`，后端只接受 `deploymentNumber`，字段不匹配返回 400。
- 静态应用的行为、上传校验和磁盘配额保持不变。

## 11. 控制台与管理端

控制台：

- 创建应用增加「静态 / 后端」选择；后端表单包含 slug、标题、内部端口、健康路径、资源档位。
- 应用卡片按 `kind` 展示不同操作：后端第一个按钮是“项目配置”，随后是“发布”（CI 可用时）、手动部署镜像、部署历史、日志、停止/启动/重启、回滚、删除。
- “项目配置”弹窗包含 Git 地址、用户名/密码（保存后回填，无需重复输入，清空用户名可移除凭据）、“验证连接”按钮与分支列表、分支、Dockerfile 路径、程序端口、环境变量、数据卷路径占位；保存成功后自动关闭弹窗并提示“下次构建或部署生效”，点击弹窗外空白处可关闭。
- “发布”按钮在未保存 Git 配置时禁用；点击后提交构建并提示“发布已开始”，卡片显示排队/构建中；构建成功后自动部署，卡片展示站点链接，顶部提示发布完成与访问地址。
- 构建状态 `queued`/`building` 显示进行中，`failed` 显示最近错误；手动部署只填写镜像 digest。
- 日志查看器用 SSE，转义所有内容；显示最近 500 行。
- 环境变量以 `KEY=VALUE` 多行文本展示在项目配置中，打开时回填已保存的值；编辑、增删行后保存即整体替换 Secret 内容。
- 删除弹窗明确说明「应用会立即停止并删除，容器内数据不可恢复，slug 可被他人复用」。
- 后端应用的重命名弹窗隐藏 slug 字段，仅允许改标题；更换访问地址需删除重建。
- 后端应用需在 UI 上重复提示「无持久存储」。

管理端：

- 后端应用列表、NodePort 使用、每用户配额、失败部署告警。
- 试点资格开关。
- 中英文同步补齐，保持现有 key parity 测试。

## 12. 分阶段实施

### P0：运维前置（手工）

- [ ] 准备 k8s 集群、节点 IP、NodePort 保留区间。
- [ ] 创建 `deploypages` namespace、命名空间级 ServiceAccount/kubeconfig、imagePullSecret。
- [ ] 打通平台 VM 到 k8s API 与节点 NodePort 的 VPC 路由/安全组。
- [ ] 确认站点域泛域名与证书继续可用；在 nginx 主配置补 `connection_upgrade` map。
- [ ] 安装并验证 root nginx 改配助手。

**验收**：手工创建一个 Deployment/Service 的示例应用，临时加一条精确 server 块后能通过 `slug.站点域` 访问；静态应用回归通过。

### P1：单应用部署闭环

- [ ] 数据模型与迁移；`kind`、试点资格、配额。
- [ ] k8s 客户端、资源模板、NodePort 分配、reconciler。
- [ ] 创建、首次部署、状态、日志；nginx 路由助手接入。
- [ ] 镜像 digest/仓库白名单校验。

**验收**：无状态示例镜像部署成功并通过域名访问；未知 slug 返回 404；静态功能不变；平台重启后状态收敛。

### P2：生命周期与控制台

- [ ] 环境变量 Secret 物化、停止/启动/重启。
- [ ] 重新部署、回滚、删除与 NodePort 释放。
- [ ] 配额、管理端 panel、试点开关、控制台 UI 与 i18n。

**验收**：重新部署与回滚正确切换镜像；任意时刻只有一个写者；删除后资源清理干净、slug 可复用；浏览器完成全部主流程和错误流程。

### P3：代码构建（可选）

- [ ] 平台 VM 安装 `git`/`docker`，服务账号可调用 docker；创建 ACR 命名空间并配置推送账号。
- [ ] 平台增加构建配置、本机构建执行器（clone/build/push/digest）、构建队列、同 digest 幂等部署。
- [ ] “项目配置”保存 Git/分支/Dockerfile/端口/环境变量，Git 密码加密保存；“验证连接”返回分支列表。
- [ ] 控制台“发布”、排队/构建中状态、完成与失败提示、部署记录中的 commit 与中英文案。

**验收**：项目配置保存后发布；Git 构建成功后自动部署并通过 slug 域名访问；构建失败只回写状态、不影响当前运行版本；同一 digest 不追加部署记录；构建配置未启用时手动镜像部署照常可用。

### P4：上线与加固

- [ ] 节点故障演练与运行手册（人工恢复，不承诺自动迁移）。
- [ ] 容量/告警调优。
- [ ] 与运维确认 namespace 网络策略与镜像扫描范围。
- [ ] 既有静态应用文件清理等问题的单独修复（不夹带在本方案）。

## 13. 验证矩阵

| 层次 | 必须覆盖 |
|---|---|
| 单元/API | kind 边界、试点资格、越权、配额、digest 校验、并发 409、静态 slug 改名/复用、后端改 slug 被拒；构建配置校验、构建参数、成功/失败/幂等部署、仓库白名单 |
| k8s | 资源模板无 privileged/hostPath/hostNetwork/持久卷；单副本；Recreate；readiness；NodePort 稳定；删除后资源消失 |
| 机密 | API 不回显、日志脱敏、Pod 无 SA token |
| 路由 | `nginx -t`、精确匹配优先、未知 slug 404、reload 失败回滚、WebSocket/SSE、维护页 |
| 生命周期 | 部署、失败、人工回滚、停止/启动/重启、删除、平台重启对账 |
| 静态回归 | 创建、上传、SPA、回滚、改名、管理员删除；`domain-isolation.test.ts` 断言静态块无 `proxy_pass` |
| 浏览器 | 正常和错误流程都在真实开发服务上验证；编译/单测不能替代 |

## 14. 前置条件与风险

**需要运维提供（未提供前不能上线）：**

1. 节点内网 IP 清单与 NodePort 保留区间。
2. 镜像仓库前缀白名单与预置 imagePullSecret。
3. 平台 VM → k8s API / NodePort 的 VPC 路由与安全组。
4. namespace 级 kubeconfig（权限范围见 5.9）。
5. 试点用户名单、每用户资源上限与预期应用数。
6. （启用代码构建时）平台 VM 的 git/docker 与构建磁盘、ACR 命名空间、`BACKEND_REGISTRY_USERNAME/PASSWORD`。

**主要风险：**

- 无持久化、无备份：Pod 重建或重新部署丢失容器内全部写入；用户必须把状态放在平台之外。
- 单副本：节点故障需要人工恢复，不能承诺自动迁移。
- 无 liveness：进程假死时依赖 readiness 与人工重启。
- NodePort 走 VPC HTTP，内网链路未加密；依赖运维网络安全边界。
- 后端与静态、管理域同属 `cloud.bmw`，cookie 竞争面存在；试点范围外使用前必须重评（ADR-0009）。
- 共享 namespace 的隔离弱于每应用 namespace，且网络策略由运维掌握。
- 平台 VM 执行用户仓库中的 Dockerfile，等同于执行用户代码；平台 VM 因此必须视为构建主机，只授予 docker 调用权限，不放置其他高权限凭据；需要更强隔离时迁到独立构建主机。

## 15. 代码落点

**修改：**

| 文件 | 调整 |
|---|---|
| `src/migrate.ts` | `users.can_deploy_backend`、`apps.kind/desired_state/backend_status/active_deployment_id/generation/node_port/runtime_config/git_*`、`deployments` |
| `src/config.ts` | k8s API、节点 IP、NodePort 区间、仓库白名单、资源档位、配额；`BACKEND_CREDENTIAL_KEY`、构建根目录/超时/并发、仓库推送账号、Git 校验超时 |
| `src/apps-routes.ts` | 创建时 kind/配额；改名更新路由；删除走生命周期；配置接口返回 `backendBuildEnabled` |
| `src/backend-routes.ts` | 后端状态/部署/日志/环境变量/构建触发；序列化 CI 字段 |
| `src/versions-routes.ts` | 后端应用拒绝静态版本接口 |
| `src/admin-routes.ts` | 试点开关、后端应用列表、用户删除联动 |
| `src/quota-routes.ts` | 后端资源用量 |
| `nginx/nginx.conf`、`nginx/static-publish.conf` | `connection_upgrade`、include 生成文件；控制台 location 为日志 SSE 关闭 `proxy_buffering` 并放长 `proxy_read_timeout`；静态块保持无 `proxy_pass` |
| `public/console.html`、`public/admin.html`、`public/i18n.js` | 后端应用 UI |
| `src/domain-isolation.test.ts` | 增加后端路由断言，保留静态块无 proxy_pass |

**新增：**

- `src/k8s-client.ts`、`src/k8s-connection.ts`、`src/kubeconfig.ts`、`src/k8s-templates.ts`、`src/nodeport-allocator.ts`
- `src/backend-routes.ts`、`src/backend-deploy.ts`、`src/backend-reconciler.ts`
- `src/backend-secrets.ts`、`src/backend-quota.ts`
- `src/build-runner.ts`、`src/ci-service.ts`
- `src/project-config.ts`、`src/credential-crypto.ts`、`src/git-validate.ts`
- `src/nginx-router-client.ts`
- `deploy/nginx-router/`（root 助手、固定模板、systemd unit、Unix socket 权限）
- 测试：`backend-*.test.ts`、`build-runner.test.ts`、`nginx-router.test.ts`、静态回归测试

**文档：**

- 本文取代旧两稿；`CONTEXT.md` 已更新；ADR-0006/0007 保留，ADR-0008 由 ADR-0009 取代；`README.md` 与 `DEPLOYMENT.md` 在 P1 落地时更新。

## 16. 非目标

- 源码 ZIP 构建；平台内自建构建集群（构建仅在平台本机串行执行，需要横向扩展时再引入独立构建服务）。
- 持久卷、持久数据、备份与恢复、数据库代管。
- 每应用独立域名、自定义域名、路径路由。
- 蓝绿、自动扩缩容、多副本、自动跨节点迁移、liveness。
- 每应用 namespace、服务网格、mTLS、gRPC、UDP。
- 自动回滚、自动数据迁移。
- 高可用承诺；平台 VM、nginx、单副本应用仍是单点。
