# 后端应用运行在独立 Kubernetes 集群，由平台 nginx 经 NodePort 暴露

平台要支持用户部署带后端的应用，而现有自托管单机平台没有任何容器能力。此前评审过的方案是「单独一台 App VM + Docker + 特权 agent」，但需要自研任务领取、容器对账、端口分配和节点恢复，本质上是在造一个缩水编排器。因此决定：后端应用运行在另一套独立的 k8s 集群；集群、namespace、RBAC、拉取凭据和域名证书由运维手工准备；平台进程用命名空间级 ServiceAccount 直接操作运维预置的共享 `deploypages` namespace；每个应用一组 Deployment（副本 1，`Recreate`）、NodePort Service 和 Secret，资源名用 `app-<App ID>`，不挂持久卷、不做备份；入口仍由平台 VM 的 nginx 承担，为每个应用生成精确 server 块 + upstream（列全部节点 IP），由 root 窄权限助手原子改配并 reload。首版只接受批准仓库中的不可变镜像 digest，不在集群内构建源码。

## 备选方案

- App VM + Docker + 特权 agent：不引入 k8s，但需要自研 agent、任务队列、端口分配、对账和节点恢复；已被本方案取代。
- Docker 直接跑在平台 VM：平台被攻破时爆炸半径覆盖控制面和所有应用，否决。
- 每应用一个 namespace：隔离更强，但试点规模下对象数量和运维成本更高；首版用共享 namespace，网络与出站策略交给运维，并明确这是可逆性较差的取舍。
- Ingress controller 暴露：比 NodePort 更标准，但需要额外的入口组件和域名配置层，与「nginx 自动配置域名」的现有运维方式冲突；首版不用。
- 托管运行时 / ECI：需要重新评估网络、存储、调度和恢复，不能承诺「换掉 docker run 就自动扩缩容」，本轮不做。

## 后果

k8s 提供调度、健康检查、资源限制和声明式对账，平台不再维护 agent 与 Docker 生命周期。代价是：后端应用必须无状态，Pod 重建即丢失容器内写入，平台不提供持久卷与备份；共享 namespace 的 Secret 与网络隔离弱于每应用 namespace，且网络策略由运维掌握；单副本使节点故障需要人工恢复；NodePort 到 nginx 是 VPC 内明文 HTTP；平台必须单实例运行、靠 reconciler 收敛状态；不承诺高可用、自动迁移、持久化或源码构建。
