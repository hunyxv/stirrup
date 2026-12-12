# Stirrup bridge

DSH Host 插件，是 Stirrup 两端协议里的"服务端"。

## 它做什么

在本机 `$DSH_HOME/stirrup/bridge.sock`（权限 `0600`，目录 `0700`）上监听，
按 `docs/protocol.md` 与 Stirrup VS Code 扩展交换 NDJSON JSON-RPC。

职责（按里程碑）：

| 里程碑 | 能力 |
|---|---|
| M0 ✅ | 传输、分帧、握手、能力协商、`ping`；**编辑器上下文通道**（`context/update` 收、`context/snapshot` 查、有界渲染） |
| M0 ✅ | 版本适配层 `src/adapters/`（按 DSH 版本选择能力声明） |
| M1 ✅ | `session/create · resume · prompt · cancel` + `session/event` 转发 + `agent/pre-step` 上下文注入 |
| M1 剩余 | `session/list · history`、模型选择 |
| M1 ✅ | preset 组合（`agentPresets.mount`）+ 审批路由（`approval/request` 作用域应答） |
| M2 | `review/summary · diff · accept · reject`（逐轮变更与评审数据） |
| M3 | `checkpoint/restore`（`ctx.sessions.fork`）、审批与提问回传 |

## 设计约束

- **零运行时依赖、无构建步骤**：只使用 Node 内置模块，安装即源码；避免 `approvedBuilds` 与安装失败面。
- **鉴权靠文件系统权限**：不做 token；socket `0600` + 目录 `0700` 已排除本机其他用户。
- **能力协商**：`initialize` 返回的 `capabilities` 必须如实反映已实现的方法，扩展据此降级 UI。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `socketPath` | `$DSH_HOME/stirrup/bridge.sock` | 覆盖 socket 路径（调试用） |
| `logLevel` | `warn` | `info` 会打印每次监听与连接 |

## 已知限制

- Windows Named Pipe 分支尚未验证。
- 会话/评审方法尚未实现，返回 `-32601`；已实现的只有握手、`ping`、`context/*`。
- 上下文注入（`agent/pre-step` → UserMessage）留在 M1；当前只保存与渲染，尚未喂给模型。
- 回退语义为"fork 新会话"，因此 `sessionId` 会变化，血缘由扩展侧记录。
