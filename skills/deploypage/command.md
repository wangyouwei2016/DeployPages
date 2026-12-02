---
description: 把本地静态站点发布到 Static Publish Platform；也支持列出应用/版本、回滚和验证 API Key
---
请使用 deploypage skill 处理静态发布平台操作。

**执行前必须遵守两步：**

1. **配置体检**：先检查当前项目目录（及其父目录）是否存在 `.static-publish.json`，内容是否完整（必须有 `apiKey`，`apiUrl` 可缺省，缺省时默认使用 `https://deploypage.weigeai.com`；JSON 必须合法）。若文件不存在、缺少 `apiKey`、为空、是占位符或 JSON 损坏，先进入交互式配置引导（询问配置方式、获取 `apiKey`、通过 `verify.js` 校验、再按用户选择写入项目根目录），修复前不要执行任何发布/列表/回滚脚本。
2. **主菜单**：配置完整后，如果用户只输入 `/deploypage`（或未给出完整参数），展示主菜单（发布静态站点 / 列出我的应用 / 查看应用版本 / 回滚到指定版本 / 验证 API 连接 / 首次配置 API Key），等待用户选择后再调用对应脚本。不要直接执行脚本，也不要替用户猜测 slug、标题、目录、版本号或控制台地址。

用户附带参数时（如 `$ARGUMENTS`），先完成配置体检，再按 `SKILL.md` 的子命令规则直接处理已完整的操作，仅在缺少必要参数时追问。

### 交互降级（弹窗不可用时）

若当前聊天前端不支持交互弹窗（返回 `aborted` / 报错 / 无响应），不要重试弹窗，立即输出与选项一致的**编号文字菜单**，注明「请回复编号或选项名称」，等待用户下一条消息后按对应分支继续。降级后所有强制规则保持不变——配置不完整不得执行任何脚本，不得替用户猜测参数。

### 子命令路由

| 用户参数 | 执行 |
|----------|------|
| `publish ...` | 静态站发布 `publish.js` |
| `list` | `list-apps.js` |
| `versions --app <slug>` | 静态站版本 `list-versions.js` |
| `rollback --app <slug> --version <n>` | 静态站回滚 `rollback.js` |
| `verify` | `verify.js` |
| `setup` | 首次配置流程 |
