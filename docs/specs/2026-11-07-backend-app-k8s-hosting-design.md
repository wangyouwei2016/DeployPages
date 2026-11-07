# DeployPages 后端应用托管：独立 Kubernetes 集群 + NodePort + nginx 域名路由

- 日期：2026-11-07
- 状态：方案已确认；环境事实待 P0 核对；未实施
- 范围：为平台增加「后端应用」类型；静态应用路径保持零回归。本文只做设计与实施计划，不修改代码、不创建云资源。
- 取代：`2026-11-06-dynamic-app-hosting-appvm-design.md`（App VM + Docker agent）、`2026-11-04-dynamic-app-hosting-design.md`（单机 Docker + RDS）。旧稿保留为历史参考，不能与本方案叠加实施。
- 关联 ADR：`0006-kubernetes-runtime-for-backend-apps.md`、`0007-app-id-is-identity-slug-is-mutable.md`、`0008-separate-backend-site-domain.md`

## 1. 背景与结论

平台当前只托管静态文件：用户上传 zip，解压到 `/var/www/sites/<slug>/versions/<N>`，`current` 软链指向活跃版本，nginx 泛域名直接读盘。没有任何容器、调度或持久卷能力。

新增需求：用户可以创建「后端应用」，把已构建的容器镜像部署到**另一套独立 k8s 集群**，通过 NodePort 暴露，由平台 nginx 自动配置域名路由。

本文的结论：

- 用 k8s 取代旧稿的「单台 App VM + Docker + 特权 agent」。不引入 agent，平台进程通过受限 ServiceAccount 直接调用 k8s API。
- 后端应用只接受**批准仓库中的不可变镜像 digest**；首版不做源码构建。
- 每个后端应用一组 k8s 资源：1 个 Deployment（副本固定 1）、1 个 NodePort Service、1 个 PVC、1 个 Secret、1 个 NetworkPolicy，统一放在共享的 `deploypages` namespace，资源名用 `app-<App ID>`。
- 入口仍由平台 VM 上的 nginx 承担：为每个后端应用生成精确 server 块 + upstream（列全部 k8s 节点 IP），由 root 窄权限助手原子写配置、`nginx -t`、reload，失败回滚。
- 后端应用使用与管理域、静态站点域**不同的注册域**，避免用户服务端代码参与认证域的 cookie 竞争。
- 部署是「镜像 digest + 配置快照」的不可变记录；`Recreate` 停旧启新；失败不自动回滚，人工回滚追加新记录；任意时刻只有一个写者。
- 持久数据按应用 PVC；删除应用保留数据，管理员显式 purge；备份是停机冷备 tar 到 OSS，每日一次、保留 7 天。

本方案明确**不承诺高可用**：集群多节点、nginx upstream 做故障转移，但单副本和 RWO 数据仍意味着节点故障需要人工恢复；平台 VM 与 nginx 仍是单点。

## 2. 决策摘要

| # | 决策 | 结论 |
|---|---|---|
| 1 | 运行时 | 独立 k8s 集群；旧 App VM / Docker agent 方案作废 |
| 2 | 交付物 | 批准仓库的 `repo@sha256:...`；首版不构建源码 |
| 3 | 集群 | 新建独立集群，至少 2 节点 |
| 4 | 使用者 | 管理员授予试点资格的用户，服务端强制校验 |
| 5 | 持久化 | 每应用 PVC，`ReadWriteOnce`，副本固定 1 |
| 6 | 版本模型 | 新增 `deployments` 实体；静态 `versions` 不动 |
| 7 | 身份 | `App ID` 是身份；slug 可变、删除后可复用 |
| 8 | 域名 | 后端应用使用独立注册域名的站点域 |
| 9 | 控制面 | 平台 VM 持有受限 ServiceAccount 的 kubeconfig |
| 10 | namespace | 共享 `deploypages`，按 pod label 区分应用 |
| 11 | 入口故障转移 | 每应用 upstream 列全部节点 IP，`proxy_next_upstream` |
| 12 | nginx 改配 | root 窄权限助手 + 固定模板；Node 进程无 sudo |
| 13 | 存储 | 云盘 CSI 动态供给，每应用一块 PVC |
| 14 | 删除 | 保留数据为 retained，管理员显式 purge |
| 15 | 机密 | 平台加密存储为真相源，部署时物化 k8s Secret |
| 16 | 出站 | 默认拒绝，仅 DNS + 管理员白名单 |
| 17 | 健康检查 | 用户端口 + 可选路径，只做 readiness，不做 liveness |
| 18 | 日志 | 实时 tail + 最近 500 行；不落平台磁盘 |
| 19 | 资源 | 三档预设；每用户 5 个后端应用及 CPU/内存/存储上限 |
| 20 | 试点资格 | `users.can_deploy_backend` 布尔字段 |
| 21 | 镜像仓库 | 仓库前缀白名单 + 集群预置 imagePullSecret |
| 22 | 部署失败 | 保持 failed、保留 Pod、人工回滚、回滚追加记录 |
| 23 | 备份 | 停机冷备 tar 到 OSS，每日一次、保留 7 天 |
| 24 | 传输 | nginx → NodePort 走 VPC HTTP，安全组限制来源 |
| 25 | 状态真相 | k8s 是运行时真相；SQLite 存期望状态与历史；reconciler 对账 |
| 26 | MVP 操作 | 部署、回滚、停止、启动、重启、日志、环境变量、备份、恢复、删除、purge |

## 3. 领域模型

完整术语见 `CONTEXT.md`。与本次相关的核心区分：

- **应用类型**：`static` / `backend`，创建后不可变。现有应用默认 `static`。
- **静态应用**：发布包 → 版本 → 当前版本。发布、回滚都只改变文件快照。
- **后端应用**：镜像 → 部署 → 当前部署。部署是「镜像 digest + 配置快照」的不可变记录。
- **App ID**：不可变内部身份，用于 k8s 资源名、PVC、账本、审计。slug 只是访问地址的一部分。
- **持久数据**：跨部署保留；**保留数据**是应用删除后仍存在、等待 purge 的数据，继续计入配额。
- **试点资格**：允许创建后端应用的用户范围，服务端强制校验，不只是隐藏 UI。

术语冲突已裁决：slug 可改名、删除后可复用，`App ID` 才是身份；`docs/adr/0004` 由 `0007` 取代。

静态与后端应用共用 slug 的全局唯一命名空间；一个 slug 只能属于一个应用。slug 改名与部署、备份、恢复、删除互斥，改名只更新 nginx 路由，不改 k8s 资源名，也不触碰 `SITES_ROOT`。

## 4. 架构

```text
浏览器 ──https──► 平台 VM / nginx
                    ├─ 管理域          → 127.0.0.1:3000 (Express)
                    ├─ 静态站点域泛域名 → /var/www/sites/{slug}/current/
                    └─ 后端站点域
                         ├─ 精确 server: {slug}.后端站点域
                         └─ upstream: 全部 k8s 节点:NodePort
                                          │ VPC HTTP
                                          ▼
┌──────────────── k8s 集群（独立） ────────────────┐
│ namespace: deploypages                          │
│  app-<id>        Deployment (replicas=1)        │
│  app-<id>-svc    Service (NodePort)             │
│  data-app-<id>   PVC (RWO)                      │
│  env-app-<id>    Secret                         │
│  np-app-<id>     NetworkPolicy                  │
└─────────────────────────────────────────────────┘
        ▲ k8s API（受限 SA）
        │
平台 VM / Express ── SQLite（期望状态、部署历史、账本）
        └── 冷却备份 Job ──► OSS
```

- 平台进程不接触 Docker socket，也不在集群内运行 agent。
- 平台 VM 是控制面；集群是数据面。
- nginx 是唯一入口；NodePort 不直接暴露给公网，只允许平台 VM 访问。
- 备份 Job 在集群内运行，使用平台提供的专用镜像与 OSS 凭据。

## 5. Kubernetes 资源合同

### 5.0 应用合同

用户镜像必须满足：

- 监听 `0.0.0.0:$PORT`，`PORT` 由平台注入；内部端口与容器端口一致。
- 以非 root 用户运行，兼容 UID/GID `10001`；不要求额外 capabilities。
- 根文件系统只读；只能写 `/data` 和 `/tmp`。持久内容一律放 `/data`，SQLite 路径也必须在 `/data` 下。
- 不依赖 ServiceAccount、Docker socket、宿主机路径或云元数据。
- 处理 SIGTERM，30 秒内退出，避免部署时被迫强杀。
- 提供 readiness 路径，就绪时返回 2xx；平台只做 readiness，不做 liveness。
- 镜像来自批准仓库，使用不可变 digest；镜像必须能在非 root、只读根下启动。

### 5.1 命名与标签

| 资源 | 名称 |
|---|---|
| Deployment | `app-<appId>` |
| Service | `app-<appId>-svc` |
| PVC | `data-app-<appId>` |
| Secret | `env-app-<appId>` |
| NetworkPolicy | `np-app-<appId>` |

统一标签：

```yaml
deploypages.io/managed: "true"
deploypages.io/app-id: "<appId>"
deploypages.io/app-kind: "backend"
deploypages.io/deployment-id: "<deploymentId>"
```

资源名只依赖 `App ID`。slug 改名、删除后复用都不会重命名或复用集群资源。

### 5.2 Deployment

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
        fsGroup: 10001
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
            - { name: data, mountPath: /data }
            - { name: tmp,  mountPath: /tmp }
      volumes:
        - name: data
          persistentVolumeClaim: { claimName: data-app-<appId> }
        - name: tmp
          emptyDir: { medium: Memory, sizeLimit: 64Mi }
```

硬约束：

- 只用 `Recreate`；`ReadWriteOnce` + 单副本不允许滚动时两个 Pod 同时挂同一块盘。
- 不做 liveness。单副本 + 有状态，误杀会直接停机，甚至造成写中断。
- 根文件系统只读；持久内容只能写 `/data`，临时文件只能写 `/tmp`。应用合同必须写清楚。
- 不挂 ServiceAccount token，不使用 hostPath、hostNetwork、privileged、设备或额外 capabilities。
- 不注入用户自定义的 Pod 字段；所有资源参数由平台模板生成。

### 5.3 Service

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

- NodePort 由平台从保留区间分配并写入账本，显式传给 Service，不依赖 k8s 随机分配；区间必须落在集群 `service-node-port-range` 内；冲突时换下一个端口并重试。
- `Cluster` 策略让任一节点都能转发到 Pod，这是 nginx upstream 列全部节点的基础。
- 代价：源地址会被 SNAT 成节点 IP；应用看到的客户端 IP 以 nginx 的 `X-Forwarded-For` 为准。
- 首版只支持 TCP/HTTP，不支持 UDP 或 gRPC。

### 5.4 PVC

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-app-<appId>
  namespace: deploypages
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: "<configured>"
  resources:
    requests:
      storage: <storageGiB>Gi
```

- 每应用一块云盘；容量在创建时选定（20 / 50 / 100 GiB），首版不支持扩容或缩容。
- Q19A 的三档把 CPU/内存与存储绑在一起；实现时拆开：档位只决定 CPU/内存，存储单独选择，避免为了调 CPU 而迁移数据。
- 必须验证 CSI 对 `fsGroup` 的支持：Pod 以 UID 10001 写 `/data`；如果 CSI 不应用 `fsGroup`，用受控 initContainer 调整目录属主，不能退化成 root 运行。
- RWO 绑定节点。节点故障后 Pod 迁到其他节点需要云盘 detach/attach；节点失联时可能需要人工 force detach，写入运行手册。
- 删除应用不删 PVC；purge 才删除。详见第 8 节。

资源档位与每用户配额：

| 档位 | CPU | 内存 |
|---|---|---|
| Small | 250m | 256Mi |
| Medium | 500m | 512Mi |
| Large | 1 | 1Gi |

存储容量在创建时单独选择：20 / 50 / 100 GiB。档位可在重新部署时调整；存储首版不可变。每用户默认上限（可配置）：后端应用 5 个、CPU 合计 2、内存合计 4Gi、存储合计 200Gi。平台在创建、重新部署、修改档位时检查；namespace ResourceQuota 只做总量兜底，不能替代每用户准入。

### 5.5 Secret

- 平台 SQLite 加密保存环境变量，是唯一真相源；部署时解密并写入 `env-app-<appId>`。
- Secret 只通过 `envFrom` 注入，不挂载文件；API 永不回显值，管理员也不能读取明文。
- 保留名禁止用户设置：`PORT`、`HOME`、`PATH`、`NODE_ENV`、`HOSTNAME`、`KUBERNETES_*`、`DEPLOYPAGES_*`。
- 修改环境变量不自动重启；标记 `pending_redeploy`，下次部署/启动/回滚才生效。

### 5.6 NetworkPolicy

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: np-app-<appId>
  namespace: deploypages
spec:
  podSelector:
    matchLabels:
      deploypages.io/app-id: "<appId>"
  policyTypes: ["Ingress", "Egress"]
  ingress:
    - from:
        - ipBlock: { cidr: "<nodeCidr>" }
      ports:
        - { protocol: TCP, port: <port> }
  egress:
    - to:
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: kube-system }
          podSelector:
            matchLabels: { k8s-app: kube-dns }
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
    # 管理员按应用维护的白名单，逐条渲染；以下为示例
    - to:
        - ipBlock: { cidr: "<approved-destination>" }
      ports:
        - { protocol: TCP, port: <approved-port> }
```

- 默认拒绝全部出站；只放行 DNS 和管理员白名单。
- 白名单只接受 CIDR + 端口，拒绝 `0.0.0.0/0`、云元数据 `100.100.100.200`、`169.254.0.0/16`、平台私网地址、集群 Pod/Service CIDR。
- 入站只放行节点 CIDR 到容器端口。NodePort 在不同 CNI 上的策略执行点不同，P0 必须用真实 CNI 验证「外部经 NodePort 可达、Pod 不能横向访问其他应用」；如果 CNI 无法满足，改用每应用 namespace 或入口网关，不能假设策略生效。
- 这条策略不保护宿主机内核；它是网络层收敛，不是强隔离。
- 备份 Job 使用独立标签和独立 NetworkPolicy，只放行 DNS 与 OSS；不要复用应用策略，也不要把 OSS 凭据注入应用 Pod。

### 5.7 镜像与拉取

- 只接受 `repo@sha256:<64 hex>`，不接受 tag、`latest` 或用户提供的仓库凭据。
- 仓库前缀必须在运维配置的白名单内，例如 `registry.example.com/deploypages/`。
- 集群使用预置的 imagePullSecret；平台不保存、不转发用户仓库密码。
- 镜像不存在、拉取失败表现为 `ImagePullBackOff` → readiness 超时 → 部署 failed，平台展示 Pod 事件。

### 5.8 控制面 RBAC

平台使用专用 ServiceAccount `deploypages-controller`，Role 只绑定 `deploypages` namespace：

- 允许：`deployments`、`services`、`persistentvolumeclaims`、`secrets`、`pods`、`pods/log`、`events`、`networkpolicies`、`jobs` 的常规 CRUD 与 watch。
- 禁止：`nodes` 读、`pods/exec`、`pods/portforward`、跨 namespace 读 Secret、`cluster-admin`。
- 节点 IP 列表由配置提供，平台不查询 Node。
- kubeconfig 存放在平台 VM 的 0400 文件，支持轮换；所有写操作记录审计。

## 6. 控制面与数据模型

沿用现有 `src/migrate.ts` 的内联 DDL 与 `try/catch ALTER` 模式，不引入迁移框架。

### 6.1 增量表

```sql
ALTER TABLE users ADD COLUMN can_deploy_backend INTEGER NOT NULL DEFAULT 0;
ALTER TABLE apps  ADD COLUMN kind TEXT NOT NULL DEFAULT 'static';
ALTER TABLE apps  ADD COLUMN desired_state TEXT NOT NULL DEFAULT 'none';   -- running|stopped|deleted|none
ALTER TABLE apps  ADD COLUMN backend_status TEXT NOT NULL DEFAULT 'none';  -- none|deploying|running|stopped|failed|deleting|deleted
ALTER TABLE apps  ADD COLUMN active_deployment_id INTEGER;
ALTER TABLE apps  ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
```

```sql
CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  deployment_number INTEGER NOT NULL,
  image_ref TEXT NOT NULL,              -- repo@sha256:...
  image_digest TEXT NOT NULL,
  config_snapshot TEXT NOT NULL,        -- JSON：port/healthPath/sqlitePath/tier/storageGiB/envVersion/egress 快照
  env_version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',-- queued|deploying|ready|failed|superseded
  node_port INTEGER,
  k8s_generation INTEGER,
  failure_reason TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(app_id, deployment_number)
);

CREATE TABLE IF NOT EXISTS app_env_vars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  value_cipher TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(app_id, name)
);

CREATE TABLE IF NOT EXISTS app_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  deployment_id INTEGER,
  object_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  consistency TEXT NOT NULL DEFAULT 'cold',
  status TEXT NOT NULL DEFAULT 'running', -- running|completed|failed
  restore_verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 资源账本：不随 app/user 删除级联消失
CREATE TABLE IF NOT EXISTS app_resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  resource_type TEXT NOT NULL,          -- pvc|nodeport
  resource_name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active', -- active|retained|purged
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  released_at TEXT,
  purged_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER,
  app_id INTEGER,
  type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

约束：

- `apps.kind` 创建后不可变。
- 后端部署不再写 `versions`；静态版本 API 对 `kind=backend` 返回 409。
- `deployments` 是追加式历史；回滚不修改旧记录，而是新增一条。应用删除后保留部署历史用于审计，它不阻止删除，也不含明文机密。
- `app_resources` 不设 `ON DELETE CASCADE`；应用删除后仍能定位 PVC 和 NodePort。
- `app_env_vars` 的密文使用 AES-256-GCM，AAD 绑定 `app_id + name + version`；主密钥独立于 SQLite 存放，生产缺失则拒绝启动。

### 6.2 状态机

```text
desired_state: none ──首次部署成功──► running
               running ──stop──► stopped
               stopped ──start──► running
               none|running|stopped|failed ──delete──► deleted

backend_status: none → deploying → running
                       deploying → failed
               running → stopped
               *       → deleting → deleted
```

- `deployments.status`：`queued → deploying → ready`；失败 `failed`；新的成功后旧的标记 `superseded`。
- 部署失败时 `active_deployment_id` 仍指向最后一次成功的部署，`backend_status=failed`；人工回滚会追加新记录。
- 一次部署、回滚、备份、恢复、删除都按应用串行；并发请求返回 409。
- 平台必须单实例运行；若未来多实例，操作前必须获取数据库租约，不能靠进程内锁。

### 6.3 Reconciler

- 平台启动时和每 10 秒对账所有后端应用。
- 以 k8s Deployment `.status`、Pod 状态、Service `nodePort`、PVC 存在性为准，更新 `backend_status` 和 `deployments.status`。
- 发现漂移（Pod 被删、Deployment 被改、NodePort 不一致）按期望状态修复或告警。
- 平台重启时如果存在 `deploying` 记录：检查 Deployment 是否 ready；ready 则收敛为 running，否则标记 failed，**不自动再启动第二个写者**。
- 不建 `jobs` 表；备份 Job 的状态通过 k8s Job/Pod 观察，写入 `app_backups`。

## 7. 生命周期

### 7.1 创建

1. 校验试点资格、slug 格式/唯一性、端口（1024–65535）、healthPath（以 `/` 开头）、资源档位、存储容量、用户配额。
2. 写 `apps(kind='backend', desired_state='none', backend_status='none', generation=0)`；未部署前 reconciler 不创建 Deployment。
3. 在账本中预留 NodePort；创建 PVC 记录（k8s 资源在首次部署时创建）。
4. 若未部署就删除，释放 NodePort 和账本。

### 7.2 首次部署

1. 校验镜像 digest 与仓库前缀；校验配额与并发。
2. 追加 `deployments(status='queued')`，`generation++`。
3. Worker 创建 PVC、Secret、NetworkPolicy、Service（NodePort 用预留值）、Deployment。
4. 等待 readiness（最长 120 秒），同时观察 Pod 事件与崩溃循环。
5. 成功：`deployments.status='ready'`、`apps.active_deployment_id`、`desired_state='running'`、`backend_status='running'`，由 nginx 助手添加路由。
6. 失败：`deployments.status='failed'`、`backend_status='failed'`，保留 Pod 供查日志，不添加/保留维护路由，记录事件。

### 7.3 重新部署

1. 追加新部署记录，保留旧记录。
2. 将现有 Deployment 缩到 0，等待 Pod 退出（最多 60 秒）；确认旧写者停止。
3. 更新 Secret（当前环境变量）、NetworkPolicy（当前白名单）、Service（端口不变）、Deployment（新镜像 + 新配置）。
4. 等待 readiness；成功标记 ready、旧的标记 superseded；失败保持 failed，**不自动拉起旧镜像**。
5. 部署期间 Service 没有 ready endpoint，nginx 返回 503 并由维护页接管；这是已接受的停机窗口。

### 7.4 回滚

- 用户选择历史部署序号；用**该部署的镜像 + 该部署的非机密配置快照 + 当前环境变量**追加一条新部署。
- 不改历史记录，不回滚数据。UI 必须明确提示 schema/数据不会回退。
- 如果旧镜像与新数据不兼容，由用户承担；平台不判断。

### 7.5 停止 / 启动 / 重启

- 停止：`desired_state=stopped`，Deployment 缩到 0；路由保留，返回维护页。
- 启动：`desired_state=running`，按当前 active 部署重新应用；等待 readiness。
- 重启：删除 Pod 让 Deployment 重建，或 patch 模板触发重建；等待 readiness；停止状态下等价于启动。

### 7.6 删除与保留

1. 校验归属/管理员权限；要求输入 slug 确认。
2. `desired_state=deleted`，缩到 0，确认 Pod 退出。
3. 删除 Deployment、Service、NetworkPolicy、Secret，并清除 `app_env_vars`；**保留 PVC**。保留数据只包含 `/data` 内容，不保留平台机密。
4. 移除 nginx 路由；应用行删除；账本标记 `retained`。
5. 任一步失败保持 `deleting`，由 reconciler 重试；不能先删账本再希望外部清理成功。
6. slug 立即可以再次被创建；新应用获得新的 App ID，无法访问旧应用保留的数据。
7. Purge 是独立的管理员操作：确认应用行已不存在，删除 PVC、该应用的 OSS 备份对象和账本记录，标记 `purged`，写审计。保留数据在 purge 前继续计入配额。

### 7.7 用户删除

- 管理员删除用户前，先对该用户的每个后端应用执行 7.6 的生命周期；数据保留为 retained。
- 不能依赖数据库外键级联删除资源账本；账本必须能定位已删除用户的保留数据。

## 8. 备份与恢复

### 8.1 冷备

1. 备份与部署、恢复、删除互斥。
2. 缩到 0，确认应用进程全部停止；路由进入维护状态。
3. 在 `deploypages` namespace 运行备份 Job，挂载应用 PVC，打包完整 `/data`（不能只拷 `.db` 而漏掉 WAL/日志/关联文件）。
4. 使用平台专用备份镜像和 OSS 凭据；凭据只注入备份 Job，不进入应用 Pod。
5. 上传 OSS（私有、服务端加密、前缀隔离），记录 `sha256`、字节数、对象位置、镜像 digest、环境变量版本。
6. 成功后恢复应用；失败也要恢复应用，并把备份标记 failed。临时/部分上传不产生成功记录。
7. 每日 02:00 对运行中的应用执行一次，保留 7 天；目标 RPO ≤ 24 小时，这是目标不是保证。

### 8.2 恢复

1. 选择备份，校验归属、完成状态、sha256。
2. 停止应用；为恢复创建新 PVC（不要覆盖唯一好副本）。
3. 恢复 Job 下载、校验、解包到新 PVC；拒绝路径穿越和不安全链接。
4. 如果应用声明了 `sqlitePath`，在恢复副本上执行 `PRAGMA integrity_check`；结构完整不等于业务一致。
5. 通过后把 Deployment 切到新 PVC，启动并等待 readiness；应用的健康检查是最终业务验证。
6. 旧 PVC 保留一段时间作为回退，确认后再 purge；恢复操作写审计，明确提示会丢弃备份之后的写入。

## 9. nginx 域名路由

### 9.1 域名

- 管理域：不变。
- 静态站点域：不变，仍是 `*.static.example.net`，由 nginx 直接读盘。
- 后端站点域：`*.backend-apps.example.org`，**必须是与管理域、静态站点域不同的注册域**。生产上 `cloud.bmw` 是注册域，因此后端域名不能放在 `cloud.bmw` 下。
- HTTP 80 全部 301 到 HTTPS；使用后端站点域的泛域名证书。

### 9.2 路由生成

每个后端应用生成一个精确 server 块 + 一个 upstream。精确 `server_name` 优先于泛域名，未注册的 slug 落到泛域名 server 返回 404。

```nginx
upstream backend_app_<appId> {
    server 10.0.0.11:30080;
    server 10.0.0.12:30080;
}

server {
    listen 443 ssl;
    http2 on;
    server_name <slug>.backend-apps.example.org;

    ssl_certificate     /etc/nginx/ssl/backend-apps.example.org.crt;
    ssl_certificate_key /etc/nginx/ssl/backend-apps.example.org.key;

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
        root /var/www/maintenance;
        try_files /index.html =503;
    }
}
```

- `connection_upgrade` map 放在主 nginx 配置；如果还没有就补上。
- 停止、失败、部署中：路由保留，Service 无 ready endpoint，nginx 走维护页。
- 删除后：路由移除，slug 落到泛域名 404。由于 slug 可复用，不再承诺 410。
- WebSocket/SSE 首版支持；HTTP/2 到应用不做，gRPC 不支持。
- 应用通过 `Host`、`X-Forwarded-Proto`、`X-Forwarded-For` 识别外部请求；NodePort SNAT 后源 IP 不可靠。

### 9.3 改配权限

- nginx 由一个 root 所有的 systemd 助手管理，监听本机 Unix socket（`/run/deploypages/nginx-router.sock`，属组 `deploypages`，0660）。
- 平台发送完整路由快照 `{revision, routes:[...]}`，字段只允许 slug、App ID、NodePort、节点 IP 列表、状态。
- 助手用固定模板渲染 `/etc/nginx/conf.d/deploypages-backends.conf`：临时文件 + rename 原子替换，`nginx -t`，reload；失败恢复上一版并返回错误。
- 平台串行化路由更新，2 秒去抖，记录 revision；失败重试并告警。
- Node 进程没有 sudo，也不能写 nginx 配置目录；助手不接受任何原始 nginx 指令。

## 10. 安全边界

| 威胁 | 控制 |
|---|---|
| 容器逃逸 / 提权 | non-root、只读根、cap-drop ALL、no-new-privileges、RuntimeDefault seccomp、无设备、无 hostPath |
| Pod 访问平台 API / 内网 | 出站默认拒绝，白名单不含平台私网；无 ServiceAccount token；NetworkPolicy |
| 云元数据 SSRF | 默认拒绝；白名单显式拒绝 `100.100.100.200`、`169.254.0.0/16` |
| 跨应用访问 | 每应用 NetworkPolicy；共享 namespace 下靠 pod label，P0 必须实测 |
| 机密泄漏 | AES-256-GCM；API 不回显；Secret 只 envFrom；日志脱敏；管理员也不能读明文 |
| 恶意镜像 | 仅批准仓库 + digest；不在业务节点构建；镜像扫描由仓库侧负责（首版不承诺） |
| 用户凭据泄漏 | 不接收用户仓库凭据；只用集群预置 pull secret |
| 认证域 cookie 竞争 | 后端用独立注册域；console session 保持 host-only；建议后续加 `__Host-` 前缀与严格 Origin 校验 |
| 资源耗尽 | Pod limits、PVC 容量、每用户配额、namespace ResourceQuota 兜底、NodePort 保留区间 |
| 失联节点双写 | 单副本 + Recreate；节点故障先隔离旧节点，必要时 force detach；不自动跨节点拉起第二写者 |
| 日志 XSS | 控制台转义日志；不渲染 HTML |
| 越权 | owner/admin 校验；试点资格服务端校验；所有写操作审计 |

共享 namespace 是有意识的取舍：它让配额、Secret、网络策略、删除的隔离弱于每应用 namespace。首版只对试点用户开放；如果用户可信边界扩大到匿名用户，必须重新评估并考虑每应用 namespace 或独立集群。

## 11. API

所有接口复用现有 `requireAuth` / `requireAdmin`，并增加 `requireBackendPilot`。归属校验沿用现有规则。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/apps` | 扩展 `kind`、`runtimeConfig`（端口、健康路径、可选 `sqlitePath`）、`tier`、`storageGiB`；`kind` 不可变 |
| GET | `/api/apps/config` | 扩展 `backendSiteDomain`、`backendEnabled`、可用档位 |
| GET | `/api/apps` | 扩展 `kind`、`backendStatus`、`siteUrl`、`pendingRedeploy` |
| PATCH | `/api/apps/:slug` | 静态/后端都可改标题和 slug；后端改名只更新路由 |
| POST | `/api/apps/:slug/deployments` | `{image}`，校验 digest/仓库/配额/并发，202 |
| GET | `/api/apps/:slug/deployments` | 部署历史、状态、镜像、时间 |
| GET | `/api/apps/:slug/deployments/:n/logs` | `?tail=500` 或 `?follow=1`（SSE）；只读当前/上次容器日志 |
| POST | `/api/apps/:slug/rollback` | 扩展现有路由，按 kind 分支；后端用 `{deploymentNumber}`，追加新部署 |
| POST | `/api/apps/:slug/stop` / `start` / `restart` | 202，幂等 |
| GET | `/api/apps/:slug/status` | 轻量状态，供 2 秒轮询 |
| GET/PUT/DELETE | `/api/apps/:slug/env` | 只返回名称、是否机密、版本；值不可读 |
| GET/POST | `/api/apps/:slug/backups` | 列表/触发冷备 |
| POST | `/api/apps/:slug/backups/:id/restore` | 需输入 slug 确认 |
| DELETE | `/api/apps/:slug` | 保留数据；应用行删除；slug 可复用 |
| GET | `/api/admin/backend` | 节点、NodePort 使用、保留数据、失败告警 |
| PUT | `/api/admin/users/:id/backend-pilot` | 授予/撤销试点资格，写审计 |
| POST | `/api/admin/apps/:appId/purge` | 仅在应用行不存在时删除 PVC 与账本 |

静态接口的边界：

- `POST /api/apps/:slug/versions`、`GET /versions` 对 `kind=backend` 返回 409；`POST /rollback` 按 kind 分支，静态只接受 `version`，后端只接受 `deploymentNumber`，字段不匹配返回 400。
- 静态应用的行为、上传校验和磁盘配额保持不变。

## 12. 控制台与管理端

控制台：

- 创建应用增加「静态 / 后端」选择；后端表单包含 slug、标题、内部端口、健康路径、资源档位、存储容量。
- 应用卡片按 `kind` 展示不同操作：后端显示状态胶囊、站点链接、部署（镜像 digest）、日志、环境变量、备份、停止/启动/重启、回滚、删除。
- 日志查看器用 SSE，转义所有内容；显示最近 500 行。
- 环境变量只显示名称和版本；修改后提示「需重新部署生效」。
- 删除弹窗明确说明「数据会保留，slug 可被他人复用」。
- 回滚弹窗明确说明「不恢复数据，旧代码可能不兼容新数据」。

管理端：

- 后端应用列表、节点与 NodePort 使用、每用户配额、保留数据、失败部署与备份失败告警。
- 试点资格开关。
- purge 操作要求二次确认并审计。
- 中英文同步补齐，保持现有 key parity 测试。

## 13. 分阶段实施

### P0：基础设施与环境事实

- [ ] 确认集群（ACK/自建）、节点、CNI/NetworkPolicy、StorageClass、NodePort 范围、节点 IP。
- [ ] 创建 `deploypages` namespace、ServiceAccount/Role/RoleBinding、namespace ResourceQuota、预置 imagePullSecret。
- [ ] 申请后端站点域、泛域名 DNS、泛域名证书；更新 nginx 主配置（`connection_upgrade`、后端泛域名 404 站点）。
- [ ] 准备 OSS bucket、备份镜像、备份凭据 Secret。
- [ ] 打通平台 VM 到 k8s API 和节点 NodePort 的 VPC 路由/安全组。
- [ ] 安装并验证 root nginx 改配助手。

**验收**：手工创建一个 Deployment/Service/PVC 的示例应用，能通过 `slug.后端站点域` 访问；静态应用回归通过；网络策略实测能阻止跨应用和元数据访问。

### P1：单应用部署闭环

- [ ] 数据模型与迁移；`kind`、试点资格、配额。
- [ ] k8s 客户端、资源模板、NodePort 分配、reconciler。
- [ ] 创建、首次部署、状态、日志；nginx 路由助手接入。
- [ ] 镜像 digest/仓库白名单校验。

**验收**：无状态示例镜像部署成功并通过域名访问；未知 slug 404；静态功能不变；平台重启后状态收敛。

### P2：持久化与生命周期

- [ ] PVC、环境变量加密与 Secret 物化、停止/启动/重启。
- [ ] 重新部署、回滚、删除/保留、purge 账本。
- [ ] 配额与 namespace 兜底。

**验收**：重新部署后数据保留；任意时刻只有一个写者；回滚不改变数据；删除后 slug 可复用且新应用读不到旧数据；保留数据仍计入配额。

### P3：备份、恢复与控制台

- [ ] 冷备 Job → OSS、恢复 Job → 新 PVC。
- [ ] 管理端 panel、试点开关、purge、告警。
- [ ] 控制台完整 UI 与 i18n。

**验收**：WAL + 普通文件完整恢复；备份失败不产生成功记录；恢复不覆盖唯一好副本；浏览器完成全部主流程和错误流程。

### P4：加固与运维

- [ ] NetworkPolicy 实测矩阵、`__Host-` cookie 前缀与 Origin 校验（如安全评审要求）。
- [ ] 容量/成本/保留期调优；告警；运行手册；节点故障 force detach 演练。
- [ ] 静态应用文件清理等既有问题的单独修复（不夹带在本方案）。

## 14. 验证矩阵

| 层次 | 必须覆盖 |
|---|---|
| 单元/API | kind 边界、试点资格、越权、配额、digest 校验、并发 409、slug 改名/复用 |
| k8s | 资源模板无 privileged/hostPath/hostNetwork；单副本；Recreate；readiness；NodePort 稳定；PVC 保留 |
| 网络 | 跨应用阻断、元数据阻断、平台私网阻断、DNS 放行、NodePort 可达、CNI 差异 |
| 机密 | API 不回显、日志脱敏、Pod 无 SA token、不能读其他应用 Secret |
| 路由 | `nginx -t`、精确匹配优先、未知 slug 404、reload 失败回滚、WebSocket/SSE、维护页 |
| 生命周期 | 部署、失败、人工回滚、停止/启动/重启、删除/保留/purge、平台重启对账 |
| 存储 | 重新部署数据保留、RWO 迁移、备份/恢复、校验和、路径穿越拒绝 |
| 静态回归 | 创建、上传、SPA、回滚、改名、管理员删除；`domain-isolation.test.ts` 断言静态块无 `proxy_pass` |
| 浏览器 | 正常和错误流程都在真实开发服务上验证；编译/单测不能替代 |

## 15. 待确认的环境事实与风险

**P0 必须确认（未确认前不能对外承诺容量、成本或 SLA）：**

1. 集群是否存在；ACK/自建；节点数、节点内网 IP、`service-node-port-range`。
2. CNI 是否支持并正确执行 NetworkPolicy；NodePort 流量的策略执行点。
3. 云盘 CSI StorageClass 名称、`allowVolumeExpansion`、单节点可挂载云盘上限。
4. 后端站点域具体域名、DNS zone 与泛域名证书归属。
5. 镜像仓库地址/命名空间前缀、全局 imagePullSecret。
6. OSS bucket、region、备份镜像与凭据。
7. 平台 VM 到 k8s API/NodePort 的 VPC 路由与安全组。
8. 试点用户名单、预期应用数、资源预算与维护窗口。

**主要风险：**

- 共享 namespace 的隔离弱于每应用 namespace；用户可信边界扩大时必须重评。
- 单副本 + RWO：节点故障需要人工恢复，不能承诺自动迁移。
- 冷备有停机窗口；RPO ≤ 24h 依赖每日任务成功。
- NodePort 走 VPC HTTP，内网链路未加密；安全基线若要求端到端 TLS，需要另加证书方案。
- 静态应用仍在 `cloud.bmw` 下，已有 cookie 竞争面不因本方案消失；后端域名独立只降低新增面。

## 16. 代码落点

**修改：**

| 文件 | 调整 |
|---|---|
| `src/migrate.ts` | `users.can_deploy_backend`、`apps.kind/desired_state/backend_status/active_deployment_id/generation`、`deployments`、`app_env_vars`、`app_backups`、`app_resources`、`audit_events` |
| `src/config.ts` | 后端站点域、k8s API、节点 IP、NodePort 区间、StorageClass、仓库白名单、资源档位、配额、OSS |
| `src/apps-routes.ts` | 创建时 kind/配额；改名更新路由；删除走生命周期 |
| `src/versions-routes.ts` | 后端应用拒绝静态版本接口 |
| `src/admin-routes.ts` | 试点开关、后端应用列表、purge、用户删除联动 |
| `src/quota-routes.ts` | 后端资源用量 |
| `nginx/nginx.conf`、`nginx/static-publish.conf` | `connection_upgrade`、后端泛域名 404 站点、include 生成文件；控制台 location 为日志 SSE 关闭 `proxy_buffering` 并放长 `proxy_read_timeout`；静态块保持无 `proxy_pass` |
| `public/console.html`、`public/admin.html`、`public/i18n.js` | 后端应用 UI |
| `src/domain-isolation.test.ts` | 增加后端域名与路由断言，保留静态块无 proxy_pass |

**新增：**

- `src/k8s-client.ts`、`src/k8s-templates.ts`、`src/nodeport-allocator.ts`
- `src/backend-routes.ts`、`src/backend-deploy.ts`、`src/backend-reconciler.ts`
- `src/backend-secrets.ts`、`src/backend-quota.ts`、`src/backend-backups.ts`
- `src/nginx-router-client.ts`
- `deploy/nginx-router/`（root 助手、固定模板、systemd unit、Unix socket 权限）
- `deploy/k8s/`（namespace、ServiceAccount/Role/RoleBinding、ResourceQuota、imagePullSecret 占位）
- 测试：`backend-*.test.ts`、`nginx-router.test.ts`、静态回归与网络策略集成测试

**文档：**

- 本文取代旧两稿；`CONTEXT.md` 已更新；新增 ADR-0006/0007/0008；`README.md` 与 `DEPLOYMENT.md` 在 P1 落地时更新。

## 17. 非目标

- 源码 ZIP 构建、Git 集成、CI 流水线。
- 蓝绿、自动扩缩容、多副本、自动跨节点迁移。
- 每应用 namespace、独立集群、服务网格、mTLS。
- 平台代管数据库（RDS/Postgres）。
- 自定义域名、路径路由、gRPC、UDP。
- 自动回滚、自动数据迁移、自动强制 detach。
- 高可用承诺；平台 VM、nginx、单副本应用仍是单点。
