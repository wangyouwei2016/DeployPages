# 后端应用使用独立注册域名的站点域

状态：已被 ADR-0009 取代（2026-11-07）。

后端应用运行的是用户提供的服务端代码，可以任意设置 `Set-Cookie`、响应头和页面内容。生产环境的管理域是 `deploypages.agentic-ai.ali.bba.cloud.bmw`，静态站点域是 `*.agentic-ai.ali.bba.cloud.bmw`，二者的注册域都是 `cloud.bmw`；任何 `*.cloud.bmw` 主机都能设置 `Domain=cloud.bmw` 的 cookie 并被管理域收到。管理域的 session cookie 虽然是 host-only、HttpOnly、SameSite=Lax，但这只能阻止读取，不能阻止同名 cookie 覆盖和同站 CSRF。因此决定：后端应用使用一个与管理域、静态站点域**不同的注册域**作为站点域（例如 `*.deploypages-apps.bmw-brilliance.cn`），nginx 在该域上终止 TLS，再把请求经 VPC 转发到 NodePort。

## 备选方案

- 与管理域同父域，只把 session cookie 改名为 `__Host-session` 并加 Origin 校验：能缓解命名覆盖，但后端应用仍与管理域同站，SameSite 不能提供跨站隔离，且服务端代码可以设置父域 cookie；否决作为唯一措施。
- 在 `cloud.bmw` 下再起一个父域（如 `*.apps.ali.bba.cloud.bmw`）：只是换了主机名，cookie 仍可写到 `cloud.bmw`，没有真正隔离；否决。
- 不拆域：风险最高，与 ADR-0001 的意图冲突；否决。

## 后果

需要新增 DNS zone 或至少一个不在 `cloud.bmw` 下的可注册域名，以及对应泛域名证书。静态应用仍留在原站点域，既有的 cookie 竞争面不会因本方案消失；`__Host-` cookie 前缀与严格 Origin 校验仍建议作为独立加固项推进。
