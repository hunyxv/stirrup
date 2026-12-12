# Stirrup

> **Mount your DeepSeek Harness agent in VS Code.**
> 把 DSH Agent 扶上 VS Code 的马镫。

> ⚠️ **Unofficial / 社区项目**：与 DeepSeek 官方无关，不代表官方立场。

Stirrup 让 DeepSeek Harness（DSH）的 Agent 能力出现在 VS Code 侧栏里，并复用 VS Code 原生的 diff 编辑器做变更评审。

```
┌─────────────────────────┐            ┌──────────────────────────────┐
│ VS Code                 │            │ DeepSeek Harness (Desktop)   │
│                         │            │                              │
│  Agent Panel (Webview)  │            │  packages/bridge  (Host 插件) │
│         ↕ postMessage   │            │        ↕                     │
│  Extension Host (Node)  │◄── UDS ───►│  ctx.agents / ctx.sessions   │
│                         │  NDJSON    │  ctx.workspaceChanges        │
│  Native diff editor     │  JSON-RPC  │  ctx.approval                │
└─────────────────────────┘            └──────────────────────────────┘
```

## 组成

| 包 | 角色 | 分发方式 |
|---|---|---|
| `packages/bridge` | DSH Host 插件：通过本机 Unix Domain Socket 暴露 Agent 能力 | 从本仓库**子目录**安装（pin commit） |
| `packages/extension` | VS Code 扩展：侧栏 Agent 面板 + 原生 diff 评审 | `.vsix` |
| `packages/protocol` | 两端线路契约（**只有类型，无运行时**） | 不发布 |

设计取舍见 [`docs/design/feasibility.zh.md`](docs/design/feasibility.zh.md)，线路契约见 [`docs/protocol.md`](docs/protocol.md)。

## 状态

**M1 进行中**：握手、能力协商、编辑器上下文通道、`session/create|resume|prompt|cancel`、事件流转发、`agent/pre-step` 上下文注入已打通。
已在真实 Desktop（DSH 0.2.2-rc.5）上联调通过：建会话 → 发 prompt → 事件流 → 模型回复 `收到` → `turn/end completed`。
尚未实现：`session/list`、`session/history`、`review/*`（评审）、`checkpoint/*`（fork 回退）、审批与提问回传。
联调记录（含两个只有真机才暴露的 bug）见 [`docs/notes/bring-up.md`](docs/notes/bring-up.md)。

## 安装

### 1. DSH 侧（bridge）

在 DeepSeek Harness 里安装本仓库的 `packages/bridge` 子目录：

```text
plugin_manager install_bundle
  target: "git+https://github.com/hunyxv/stirrup.git#<commit>&path:/packages/bridge"
```

- 装的是**指定 commit**，升级 = 换 SHA 重装
- **替换已安装的 bundle 需要重启 DeepSeek Harness** 才会加载新代码
- 本包**零运行时依赖、无构建步骤**，安装即是源码

### 2. VS Code 侧（extension）

从 [Releases](https://github.com/hunyxv/stirrup/releases) 下载 `stirrup.vsix`：

```bash
code --install-extension stirrup.vsix --force
```

> macOS 若 `code` 不在 PATH：VS Code 里执行 `Shell Command: Install 'code' command in PATH`，或直接用
> `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`。

## 开发

```bash
pnpm install
pnpm typecheck      # 三个包一起类型检查（bridge 用 checkJs）
pnpm test           # bridge 的协议冒烟测试（node:test，零依赖）
pnpm build          # 打包扩展 → packages/extension/dist
pnpm package        # 生成 vsix
pnpm dev            # 打包 + 安装 vsix，并打印当前 HEAD 的 bridge 安装串
```

调试扩展：在 VS Code 里打开本仓库，按 `F5`（`.vscode/launch.json` 已配置）。

### 真机联调

```bash
# 不开 VS Code，直接验证 bridge 链路（建会话 → 发 prompt → 打事件流）
node scripts/probe.mjs --cwd ~/Projects/your-repo --prompt "只回复两个字：收到"
```

排障顺序固定，别跳步：

1. `~/.dsh/stirrup/bridge.json` 是否存在（bridge 没起）
2. `probe.mjs` 能否 `session/create`（Cordis `inject` 或模型路由配置问题）
3. 事件流里有没有 `turn/start` / `step/start`（bridge 到 DSH 的接线问题）
4. 有没有 `assistant/attempt` 内容（到这里就是**模型路由/网络**问题，与 bridge 无关——
   表现为 `llm/retry` 若干次后 `turn/end(reason.kind='error')`）

首次联调的实测记录（含两个只有真机才会暴露的 bug）见
[`docs/notes/bring-up.md`](docs/notes/bring-up.md)。

排障：命令面板执行 **`Stirrup: Doctor`**，会输出 DSH 版本、协议版本、capabilities、socket 路径与连接状态。

## 目录

```
packages/
├─ protocol/     # 只放类型：方法表、事件形状、capabilities
├─ bridge/       # DSH Host 插件（零依赖 / 无构建 / 手写 ESM）
└─ extension/    # VS Code 扩展（esbuild 打包）
```

## License

Apache-2.0
