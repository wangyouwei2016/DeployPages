# 后端应用复用现有站点域，接受 cookie 竞争风险

管理域 `deploypages.agentic-ai.ali.bba.cloud.bmw` 与站点泛域名 `*.agentic-ai.ali.bba.cloud.bmw` 同属注册域 `cloud.bmw`。ADR-0008 曾决定为后端应用另备独立注册域以避免 cookie 竞争，但后端应用只对管理员授予的试点用户开放，域名与证书由运维维护。因此决定：后端应用直接使用现有站点域下的 `slug.agentic-ai.ali.bba.cloud.bmw`，由 nginx 精确 server 块覆盖静态泛域名，不新增域名与证书；接受用户服务端代码可以设置 `Domain=cloud.bmw` cookie 的风险。

## 备选方案

- 独立注册域（ADR-0008）：隔离最强，但需要新注册域、DNS zone 与证书，试点阶段的运维成本不划算；暂缓。
- 嵌套子域（如 `*.apps.agentic-ai.ali.bba.cloud.bmw`）：仍能写 `cloud.bmw` cookie，没有隔离收益。
- 改 session cookie 为 `__Host-` 前缀并加严格 Origin 校验：能缓解同名覆盖，但不能阻止同站请求与父域 cookie；留作后续加固项。

## 后果

后端应用与管理域同属 `cloud.bmw`，恶意或有缺陷的用户代码可能干扰后台会话；风险随试点范围扩大而上升。开放给不受信用户前必须重新评估，必要时回退到 ADR-0008 的独立域名方案。静态应用已有的 cookie 竞争面不因本决定改变。
