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

## 能做什么

| 能力 | 说明 |
|---|---|
| **对话** | 侧栏面板发送 prompt，流式 Markdown 渲染、工具卡片（参数摘要 / 状态 / 结果） |
| **审批** | agent 申请沙箱升级时，卡片出现在 VS Code 而不是桌面端；拒绝/放行即时回传 |
| **提问** | `ask_user_question` 渲染成选项卡片，单选点选即答，也可 Skip |
| **评审** | 每轮改动列出文件；**代码编辑器内逐块** `✓ 保留` / `↺ 还原`（CodeLens + 行高亮），面板按整轮聚合 |
| **回退** | 「回到第 N 轮」：分叉对话 + 把之后各轮的文件改动改回去 |
| **会话** | 重开窗口自动续用同工作区的上一个会话、回放历史；`＋ New` 开新会话 |
| **上下文** | 当前文件 / 选区 / 打开的文件自动随消息注入；`@path` 显式附加文件内容 |
| **模型** | 面板切换 `provider/model`（宿主无目录服务，故为预填输入框） |

几个刻意的取舍：

- **接受不等于提交**：改动早已落盘，"保留"只是停止追问，所以按钮写 `保留` 而不是 Accept。
- **决定一旦做出就粘住**：编辑器里保留/还原过的块，面板的「全部保留/全部还原」不会推翻它，只作用于还没决定的块。
- **回退先分叉再动文件**：该组合无法 fork 时直接报错且不碰文件，避免对话记得后面几轮、磁盘却回退了。

## 状态

M0 ~ M3 全部完成，M4（发布）进行中。

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0 | UDS + NDJSON + 握手 + prompt + 流式 + cancel + Doctor | ✅ |
| M1 | 侧栏面板、工具卡片、上下文、模型选择 | ✅ |
| M2 | 事后基线 + 原生 diff + 接受/拒绝 + 变更列表 | ✅ 并超出：逐块评审、守卫、漂移检测 |
| M3 | fork 回退、审批 + 提问路由、`@file` 引用 | ✅ |
| M4 | README、截图、Release、装法说明 | 🔶 |
| M5 | onboarding、兼容矩阵、Doctor 完整版、Open VSX、Windows Named Pipe | 按需 |

真机联调记录（含只有实机才暴露的问题）见 [`docs/notes/bring-up.md`](docs/notes/bring-up.md)。

## 兼容性

| 组件 | 要求 |
|---|---|
| DeepSeek Harness | `>=0.2.2-rc.5 <0.4.0`（已在 **0.3.0-rc.1** 上验证） |
| VS Code | `^1.96.0`（见 `packages/extension/package.json` 的 `engines.vscode`） |
| 平台 | macOS / Linux（UDS）。Windows 需 Named Pipe，尚未实现 |

能力按握手协商，**扩展必须按 `capabilities` 渲染**，不假设：
`sessions` `cancel` `fork` `approvals` `questions` `workspaceChanges` `stagedFs` `modelSelection` `dshVersion` `editorContext`。

## 安装

### 1. DSH 侧（bridge）

二选一：

```text
# A. 分享/固定版本：装指定 commit
plugin_manager install_bundle
  target: "git+https://github.com/hunyxv/stirrup.git#<commit>&path:/packages/bridge"

# B. 本地开发：链接本机检出目录，改完重启即生效
plugin_manager install_bundle
  target: "link:/absolute/path/to/stirrup/packages/bridge"
```

- 装的是**指定 commit**（A）或**本机目录**（B），升级 = 换 SHA 或改代码后重启
- **替换已安装的 bundle 需要重启 DeepSeek Harness** 才会加载新代码
- 本包**零运行时依赖、无构建步骤**，安装即是源码
- 插件在 `~/.dsh/stirrup/` 下维护 `bridge.sock`、`bridge.json`、`state.json` 与会话快照

### 2. VS Code 侧（extension）

从 [Releases](https://github.com/hunyxv/stirrup/releases) 下载 `stirrup.vsix`：

```bash
code --install-extension stirrup.vsix --force
```

> macOS 若 `code` 不在 PATH：VS Code 里执行 `Shell Command: Install 'code' command in PATH`，或直接用
> `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`。

## 边界与已知限制

这些是设计时就知道的，不是"待修 bug"：

| 限制 | 原因 / 出路 |
|---|---|
| 评审决定持久化到 `~/.dsh/stirrup/sessions/<id>/review/` | 插件重载后仍可读回；但整机重启后 DSH 的 `workspaceChanges` 记录已失，`review/diff` 不再有 hunk 可算 |
| 高亮不追手动编辑 | 文件被外部改动（如 `git checkout .`）时**撤掉高亮**而不是画在错行；这是有意的 |
| 逐块还原有前提 | 该文件首次操作时必须仍等于该轮的 turn-end 内容；之后用缓存的 turn-end 全文重算 |
| 回退只覆盖被捕获的轮 | 快照从本功能启用后开始；二进制/超限/校验失败的文件会明确拒绝而非跳过 |
| 面板与桌面端并存 | 审批/提问由 `prepend` 抢先应答；编辑器无客户端时回落桌面 |
| 无模型目录 | 宿主未提供，`model/list` 只列能说出名字的路由；切换由宿主校验 |

## 开发

```bash
pnpm install
pnpm typecheck      # 三个包一起类型检查（bridge 用 checkJs）
pnpm test           # bridge 协议/评审/快照/回退测试 + 扩展的 @file 解析测试
pnpm build          # 打包扩展 → packages/extension/dist
pnpm package        # 生成 vsix（首次会用 npx 拉 @vscode/vsce，需要联网）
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
