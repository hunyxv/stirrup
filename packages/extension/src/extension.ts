import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as vscode from 'vscode'

import { BASELINE_SCHEME, BaselineProvider, openReviewDiff } from './baseline'
import { expandMentions } from './mentions'
import { ReviewUI, type FileReview } from './review-ui'
import { BridgeClient } from './client'
import { ContextWatcher, collectEditorContext } from './context'
import { AgentPanel, type HunksEntry, type WebviewMessage } from './panel'

let client: BridgeClient | undefined
let panel: AgentPanel | undefined
let output: vscode.OutputChannel | undefined
let contextWatcher: ContextWatcher | undefined
let sessionId: string | undefined
/** Folder this window opened; sessions are matched to it so one workspace keeps one conversation. */
let workspaceRoot: string | undefined
let baselineProvider: BaselineProvider | undefined
let reviewUi: ReviewUI | undefined
let reviewStatus: vscode.StatusBarItem | undefined
/** Turn of the most recent change summary, for ad-hoc diff opens. */
let latestTurn = 0
/** path -> content hash the user was shown, used as the reject guard. */
const reviewHashes = new Map<string, string>()
/** Review state is per (turn, file): the same path can appear in several turns. */
const reviewKey = (turn: number, path: string) => `${turn}::${path}`
/** Turns whose change card has already been posted; guards against double render. */
const renderedTurns = new Set<number>()
/**
 * Highest session event seq already rendered, per session.
 *
 * Notifications are delivered at-least-once in practice (a second socket, a
 * re-entrant refresh, a replayed frame). Every `session/event` carries a
 * monotonic seq, so the client can make rendering exactly-once.
 */
const highestSeq = new Map<string, number>()
/** Last agent status rendered, per session; statuses carry no seq. */
const lastStatus = new Map<string, string>()
/**
 * path -> the baseline text we displayed. Kept so rejecting stays possible
 * after the file diverges, where hunks alone can no longer reconstruct it.
 */
const reviewBaselines = new Map<string, string>()
/** One turn at a time: a second send while running would fork the conversation. */
let turnRunning = false
/**
 * Mid-attempt join: while a resume is in flight, incoming deltas are buffered
 * so the baseline replaces whatever the element showed and the rest are
 * applied in order (skipping indexes the baseline already contains).
 */
let restoringStream = false
/** The last prompt's content blocks, so a failed turn can be retried. */
let lastPromptContent: any[] | undefined
const bufferedDeltas: Array<{ messageId: string; index: number; text: string }> = []
const streamNextIndex = new Map<string, number>()

function applyStreamDelta(messageId: string, index: number, text: string): void {
  const next = streamNextIndex.get(messageId)
  if (next !== undefined && index < next) return
  streamNextIndex.set(messageId, index + 1)
  panel?.streamDelta(messageId, 'text', text)
}
/** callId -> tool name, for cards awaiting their result. */
const inFlightTools = new Set<string>()

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Stirrup')
  context.subscriptions.push(output)

  panel = new AgentPanel(context.extensionUri, (message) => {
    void handleWebviewMessage(message, context)
  })

  client = new BridgeClient((method, params) => {
    output?.appendLine(`notification ${method} ${JSON.stringify(params)}`)
    if (method === 'session/event') renderSessionEvent(params)
    if (method === 'approval/request') {
      const approval = params as { requestId?: string; toolName?: string; reason?: string; displayReason?: string }
      if (approval?.requestId) {
        panel?.approval({
          requestId: approval.requestId,
          toolName: approval.toolName ?? 'tool',
          reason: approval.reason ?? approval.displayReason,
        })
      }
    }
    if (method === 'review/updated') {
      void syncReviewUi()
    }
    if (method === 'question/ask') {
      const ask = params as {
        requestId?: string
        questions?: Array<{
          id: string
          question: string
          detail?: string
          header?: string
          multiSelect?: boolean
          options?: Array<{ label: string; description?: string }>
        }>
      }
      if (ask?.requestId && Array.isArray(ask.questions)) {
        panel?.question({ requestId: ask.requestId, questions: ask.questions })
      }
    }
    if (method === 'question/resolved') {
      const resolved = params as { requestId?: string; outcome?: 'answered' | 'cancelled' }
      if (resolved?.requestId) panel?.resolveQuestion(resolved.requestId, resolved.outcome ?? 'cancelled')
    }
    if (method === 'assistant/delta') {
      const delta = params as { sessionId?: string; messageId?: string; index?: number; text?: string; kind?: string }
      if (delta?.sessionId === sessionId && delta.messageId && delta.kind !== 'reasoning') {
        const entry = { messageId: delta.messageId, index: Number(delta.index ?? 0), text: delta.text ?? '' }
        if (restoringStream) bufferedDeltas.push(entry)
        else applyStreamDelta(entry.messageId, entry.index, entry.text)
      }
    }
    if (method === 'assistant/stream-end') {
      const ended = params as { sessionId?: string; messageId?: string }
      if (ended?.sessionId === sessionId && ended.messageId) {
        panel?.streamEnd(ended.messageId)
        streamNextIndex.delete(ended.messageId)
      }
    }
    if (method === 'agent/status') {
      const statusParams = params as { sessionId?: string; status?: string }
      const key = String(statusParams?.sessionId ?? 'default')
      const status = String(statusParams?.status ?? '')
      if (lastStatus.get(key) === status) {
        output?.appendLine(`dedupe: dropped repeated agent/status ${status}`)
        return
      }
      lastStatus.set(key, status)
      if (statusParams?.sessionId === sessionId) panel?.setRunning(status === 'running')
      panel?.append('info', `agent ${status}`)
    }
  })

  baselineProvider = new BaselineProvider(() => client, (line) => output?.appendLine(line))
  reviewUi = new ReviewUI((line) => output?.appendLine(line))
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  context.subscriptions.push(
    reviewUi.onDidChangeDocument(() => {
      if (refreshTimer) clearTimeout(refreshTimer)
      // Wait for the editor to settle (a save, an external reload, our own write)
      // before asking the bridge whether the blocks still apply.
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void syncReviewUi()
      }, 200)
    }),
    { dispose: () => refreshTimer && clearTimeout(refreshTimer) },
  )
  reviewStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90)
  reviewStatus.command = 'stirrup.focusFirstHunk'

  context.subscriptions.push(
    reviewUi,
    vscode.languages.registerCodeLensProvider(
      { scheme: 'file' },
      {
        provideCodeLenses: (document) => reviewUi?.provideCodeLenses(document) ?? [],
        onDidChangeCodeLenses: reviewUi.onDidChangeCodeLenses,
      },
    ),
    reviewStatus,
    vscode.commands.registerCommand('stirrup.noop', () => undefined),
    vscode.commands.registerCommand('stirrup.keepHunk', (absolute: string, index: number, turn: number) =>
      void resolveHunk('keep', absolute, index, turn),
    ),
    vscode.commands.registerCommand('stirrup.revertHunk', (absolute: string, index: number, turn: number) =>
      void resolveHunk('revert', absolute, index, turn),
    ),
    vscode.commands.registerCommand('stirrup.openFileDiff', (absolute: string, turn: number) =>
      void openFileDiff(absolute, turn),
    ),
    vscode.commands.registerCommand('stirrup.focusFirstHunk', () => void focusFirstHunk()),
  )
  output.appendLine(`stirrup activated (extension ${String(context.extension.packageJSON.version)})`)

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselineProvider),
    vscode.window.registerWebviewViewProvider(AgentPanel.viewId, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('stirrup.connect', () => connect(context)),
    vscode.commands.registerCommand('stirrup.showLogs', () => output?.show(true)),
    vscode.commands.registerCommand('stirrup.doctor', () => doctor(context)),
  )

  const autoConnect = vscode.workspace.getConfiguration('stirrup').get<boolean>('autoConnect', true)
  if (autoConnect) void connect(context)
}

export function deactivate(): void {
  contextWatcher?.dispose()
  contextWatcher = undefined
  sessionId = undefined
  turnRunning = false
  latestTurn = 0
  reviewHashes.clear()
  reviewBaselines.clear()
  renderedTurns.clear()
  highestSeq.clear()
  lastStatus.clear()
  inFlightTools.clear()
  streamNextIndex.clear()
  bufferedDeltas.length = 0
  restoringStream = false
  baselineProvider?.invalidate()
  client?.dispose()
  client = undefined
}

async function connect(context: vscode.ExtensionContext): Promise<void> {
  if (!client || !panel) return

  const socketPath = resolveSocketPath()
  panel.setState({ status: 'connecting', detail: socketPath })
  contextWatcher?.dispose()
  contextWatcher = undefined
  sessionId = undefined
  turnRunning = false
  latestTurn = 0
  reviewHashes.clear()
  reviewBaselines.clear()
  renderedTurns.clear()
  highestSeq.clear()
  lastStatus.clear()
  inFlightTools.clear()
  streamNextIndex.clear()
  bufferedDeltas.length = 0
  restoringStream = false
  baselineProvider?.invalidate()

  try {
    if (!fs.existsSync(socketPath)) {
      throw new Error(
        `No bridge socket at ${socketPath}. Install packages/bridge into DeepSeek Harness and make sure it is running.`,
      )
    }

    output?.appendLine('connect: opening bridge socket')
    const result = await client.connect(
      socketPath,
      { name: 'vscode', version: String(context.extension.packageJSON.version ?? '0.0.0') },
      workspaceRootUri(),
    )

    output?.appendLine(
      `connected to bridge ${result.serverInfo.version} (protocol v${result.protocolVersion}) at ${socketPath}`,
    )
    workspaceRoot = vscode.Uri.parse(workspaceRootUri()).fsPath
    panel.setState({
      status: 'connected',
      detail: `protocol v${result.protocolVersion} · ${socketPath}`,
      capabilities: result.capabilities as unknown as Record<string, boolean>,
    })
    void continuePreviousSession()

    // Editor context flows over the same socket as a notification, so the
    // bridge can render it into the model's next step (no extra HTTP bridge,
    // no second token — unlike the competitors' IDE side-channels).
    if (result.capabilities.editorContext) {
      contextWatcher = new ContextWatcher(client)
      contextWatcher.start()
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    output?.appendLine(`connect failed: ${message}`)
    panel.setState({ status: 'error', detail: message })
  }
}

async function handleWebviewMessage(message: WebviewMessage, context: vscode.ExtensionContext): Promise<void> {
  if (message.type === 'reconnect') {
    await connect(context)
    return
  }

  if (message.type === 'doctor') {
    await doctor(context)
    return
  }

  if (message.type === 'prompt') {
    const text = message.text?.trim() ?? ''
    const images = Array.isArray(message.images) ? message.images : []
    if (!text && images.length === 0) return
    // A prompt sent while a turn is live joins the next step (the bridge steers),
    // so the composer stays usable during a run.
    if (!client?.connected) {
      panel?.append('error', 'Not connected. Run "Stirrup: Connect" first.')
      return
    }
    turnRunning = true
    try {
      const id = await ensureSession(context)
      const expanded = expandPromptMentions(text)
      if (expanded.included.length > 0) {
        output?.appendLine(`attached ${expanded.included.join(', ')} for @mentions`)
      }
      for (const skipped of expanded.skipped) {
        panel?.append('info', `@${skipped.written} 未附加：${skipped.reason}`)
      }
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string; name?: string }
      > = []
      if (expanded.text.trim()) content.push({ type: 'text', text: expanded.text })
      for (const image of images) {
        if (!image?.data || !image?.mediaType) continue
        content.push({
          type: 'image',
          mediaType: image.mediaType,
          data: image.data,
          ...(image.name ? { name: image.name } : {}),
        })
      }
      lastPromptContent = content
      await client.request('session/prompt', {
        sessionId: id,
        content,
        context: collectEditorContext(),
      })
    } catch (error) {
      turnRunning = false
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'openDiff') {
    const target = message.path
    if (!target || !client?.connected || !sessionId) {
      panel?.append('error', 'Nothing to open: the bridge is disconnected or no session exists yet.')
      return
    }
    const turn = Number(message.turn ?? latestTurn)
    try {
      const result = await openReviewDiff(client, { sessionId, turn, path: target })
      if (!result.opened) {
        panel?.append('info', result.reason ?? 'No comparison available.')
      } else {
        const key = reviewKey(turn, target)
        if (result.currentHash) reviewHashes.set(key, result.currentHash)
        if (typeof result.baseline === 'string') reviewBaselines.set(key, result.baseline)
      }
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'selectModel') {
    await pickModel()
    return
  }

  if (message.type === 'checkpoints') {
    await showCheckpoints()
    return
  }

  if (message.type === 'restoreCheckpoint') {
    if (typeof message.turn !== 'number') {
      panel?.append('error', 'Cannot restore: no turn was given.')
      return
    }
    await restoreCheckpoint(message.turn, typeof message.seq === 'number' ? message.seq : undefined)
    return
  }

  if (message.type === 'newSession') {
    await startNewSession()
    return
  }

  if (message.type === 'sessions') {
    await offerRecentSessions()
    return
  }

  if (message.type === 'renameSession') {
    if (!client?.connected) return
    const target = message.sessionId ?? ''
    if (!target) return
    try {
      const listed = await client.request('session/list', {})
      const current = (listed.sessions ?? []).find((session) => session.sessionId === target)
      const title = await vscode.window.showInputBox({
        title: 'Stirrup: 重命名会话',
        prompt: '输入新的标题',
        value: current?.title ?? '',
      })
      if (!title?.trim()) return
      await client.request('session/rename', { sessionId: target, title: title.trim() })
      await offerRecentSessions()
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'deleteSession') {
    if (!client?.connected) return
    const target = message.sessionId ?? ''
    if (!target) return
    const choice = await vscode.window.showWarningMessage(
      '删除会话会移除它的对话记录、评审决定与回退快照，不可恢复。继续？',
      { modal: true },
      '删除',
    )
    if (choice !== '删除') return
    try {
      await client.request('session/delete', { sessionId: target })
      if (sessionId === target) {
        sessionId = undefined
        panel?.clear()
        renderedTurns.clear()
        highestSeq.clear()
        reviewHashes.clear()
        reviewBaselines.clear()
      }
      await offerRecentSessions()
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'retry') {
    if (!client?.connected) {
      panel?.append('error', 'Not connected.')
      return
    }
    if (!lastPromptContent?.length) {
      panel?.append('error', '没有可重试的内容。')
      return
    }
    try {
      const id = await ensureSession(context)
      await client.request('session/prompt', { sessionId: id, content: lastPromptContent, context: collectEditorContext() })
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'insertCode') {
    await insertCodeIntoEditor(message.code ?? '', message.language)
    return
  }

  if (message.type === 'queryMentions') {
    void queryMentionFiles(message.query ?? '', message.requestId ?? '0')
    return
  }

  if (message.type === 'resumeSession') {
    const target = message.sessionId
    if (!target) {
      panel?.append('error', 'Cannot resume: no session id.')
      return
    }
    await resumeSession(target)
    return
  }

  if (message.type === 'question') {
    const requestId = message.requestId
    if (!requestId || !client?.connected) {
      panel?.append('error', 'Cannot answer: the bridge is disconnected.')
      return
    }
    try {
      await client.request('question/respond', {
        requestId,
        ...(message.cancelled
          ? { cancelled: true }
          : { answers: message.answers ?? [] }),
      })
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'openHunks') {
    const target = message.path
    if (!client?.connected || !sessionId || !target) return
    try {
      const entry = await buildHunkEntry(Number(message.turn ?? latestTurn), target)
      if (entry) panel?.hunks(entry)
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'hunkAction') {
    const target = message.path
    const action = message.action
    if ((action === 'keepHunk' || action === 'revertHunk') && target) {
      await applyHunkAction(action, Number(message.turn ?? latestTurn), target, Number(message.index ?? 0), message.hunkId)
    }
    return
  }

  if (message.type === 'reviewAction') {
    const target = message.path
    const action = message.action
    if (!action || !client?.connected || !sessionId) {
      panel?.append('error', 'Nothing to resolve: the bridge is disconnected or no session exists yet.')
      return
    }
    const turn = Number(message.turn ?? latestTurn)

    if (action === 'keepHunk' || action === 'revertHunk') {
      if (!target) {
        panel?.append('error', 'Nothing to resolve: no file was given.')
        return
      }
      await applyHunkAction(action, turn, target, Number(message.index ?? 0), message.hunkId)
      return
    }

    // Turn-level aggregates. The bridge only touches blocks still pending, so a
    // decision already made in the editor survives this click.
    if (action === 'keep-all' || action === 'revert-all') {
      try {
        await client.request('review/resolve', { sessionId, turn, action })
        await syncReviewUi()
        await refreshReview()
        panel?.append(
          'info',
          action === 'keep-all' ? 'kept every pending block' : 'reverted every pending block',
        )
      } catch (error) {
        panel?.append('error', error instanceof Error ? error.message : String(error))
      }
      return
    }

    if (!target) {
      panel?.append('error', 'Nothing to resolve: no file was given.')
      return
    }

    try {
      if (action === 'accept') {
        await client.request('review/accept', { sessionId, turn, paths: [target] })
        panel?.resolveChange({ turn, path: target, action, ok: true })
        return
      }

      // Reject must not overwrite edits made after the comparison was shown.
      const key = reviewKey(turn, target)
      let hash = reviewHashes.get(key)
      if (!hash) {
        const fresh = await client.request('review/diff', { sessionId, turn, path: target })
        hash = fresh.currentHash
      }
      let outcome = (
        await client.request('review/reject', {
          sessionId,
          turn,
          paths: [target],
          expected: { [target]: hash },
        })
      ).results[0]

      // The file drifted after the comparison. Offer an explicit force, using
      // the baseline this editor already showed (the bridge cannot rebuild it).
      const cached = reviewBaselines.get(key)
      if (outcome && !outcome.restored && cached !== undefined && /changed after this comparison/.test(outcome.reason ?? '')) {
        const choice = await vscode.window.showWarningMessage(
          `${target} changed after this comparison. Revert it to the turn-start content anyway? Your manual edits will be lost.`,
          'Revert anyway',
        )
        if (choice === 'Revert anyway') {
          outcome = (
            await client.request('review/reject', {
              sessionId,
              turn,
              paths: [target],
              content: { [target]: cached },
            })
          ).results[0]
          if (outcome?.restored) reviewHashes.delete(key)
        }
      }

      panel?.resolveChange({
        turn,
        path: target,
        action,
        ok: Boolean(outcome?.restored),
        reason: outcome?.reason,
      })
      if (outcome?.restored) {
        reviewHashes.delete(key)
        reviewBaselines.delete(key)
        baselineProvider?.invalidate()
      }
    } catch (error) {
      panel?.resolveChange({
        turn,
        path: target,
        action,
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }

  if (message.type === 'approval') {
    const requestId = message.requestId ?? ''
    const outcome = message.outcome ?? 'rejected'
    if (!requestId) return
    if (!client?.connected) {
      panel?.append('error', 'Not connected — the approval will be handed back to Desktop.')
      return
    }
    try {
      const result = await client.request('approval/respond', { requestId, outcome })
      panel?.resolveApproval(requestId, outcome)
      if (!result.matched) {
        panel?.append('info', 'approval was already settled (expired or answered elsewhere)')
      }
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (message.type === 'stop') {
    if (!sessionId || !client?.connected) {
      panel?.append('error', 'Nothing to stop.')
      return
    }
    try {
      await client.request('session/cancel', { sessionId })
      panel?.append('info', 'cancellation requested')
    } catch (error) {
      panel?.append('error', error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * Creates the DSH session on first use, then reuses it.
 * The cwd must come from the workspace: the agent edits real files.
 */
async function ensureSession(context: vscode.ExtensionContext): Promise<string> {
  if (sessionId) return sessionId
  if (!client?.connected) throw new Error('Not connected to the Stirrup bridge.')

  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  if (!root) throw new Error('Open a folder first: the agent needs a working directory.')

  // No model route from this side: the bridge falls back to the host default
  // (the same route the Desktop GUI uses), which is the only route guaranteed
  // to be valid on this machine. A real picker arrives with model/list (M2).
  const result = await client.request('session/create', { cwd: root })
  sessionId = result.sessionId
  output?.appendLine(`session created: ${sessionId} (cwd=${root})`)
  panel?.append('info', `session ${result.sessionId.slice(0, 8)} ready`)
  return result.sessionId
}

/**
 * Renders only the facts a user needs to follow a turn.
 *
 * Filtering is deliberate: `assistant/attempt` fires once per retry (pure noise),
 * `user/message` duplicates the composer echo, and its system-reminder payload
 * would flood the panel. Failures must be visible — a turn that dies on
 * `TRANSPORT` has to say so instead of silently ending.
 */
function renderSessionEvent(params: unknown): void {
  const event = params as { sessionId?: string; seq?: number; type?: string; data?: Record<string, any> } | undefined
  const type = String(event?.type ?? '')
  const data = event?.data ?? {}
  if (!type) return

  // Exactly-once rendering: a seq we have already passed is a duplicate.
  const sessionKey = String(event?.sessionId ?? 'default')
  const seq = Number(event?.seq ?? NaN)
  if (Number.isFinite(seq)) {
    const previous = highestSeq.get(sessionKey) ?? -1
    if (seq <= previous) {
      output?.appendLine(`dedupe: dropped session/event seq=${seq} (last=${previous})`)
      return
    }
    highestSeq.set(sessionKey, seq)
  }

  if (type === 'turn/start') {
    turnRunning = true
    panel?.setRunning(true)
    panel?.append('info', '▸ turn started')
    return
  }

  if (type === 'llm/retry') {
    const failure = data.failure ?? {}
    const attempt = Number(data.retry ?? 0)
    const max = Number(data.maxRetries ?? 0)
    const code = failure.code ? ` [${failure.code}]` : ''
    panel?.append('error', `↻ retry ${attempt}/${max}${code} ${failure.message ?? ''}`.trim())
    return
  }

  if (type === 'assistant/message') {
    // The durable message replaces whatever streamed live.
    panel?.streamEnd()
    const thinking = extractThinking(data)
    if (thinking) panel?.thinking(thinking)
    const text = extractText(data)
    if (text) panel?.append('assistant', text)
    return
  }

  if (type === 'tool/call') {
    const callId = String(data.callId ?? '')
    const name = String(data.name ?? 'tool')
    if (callId) inFlightTools.add(callId)
    panel?.tool({ callId, name, arguments: String(data.arguments ?? ''), status: 'running' })
    return
  }

  if (type === 'tool/result') {
    const message = (data.message ?? {}) as { toolCallId?: string; content?: unknown; isError?: boolean }
    const callId = String(message.toolCallId ?? data.callId ?? '')
    const failed = Boolean(message.isError) || Boolean(data.error)
    const text = extractText({ content: message.content }) ?? (data.error?.reason ?? data.error?.code ?? '')
    inFlightTools.delete(callId)
    panel?.resolveTool(callId, failed ? 'error' : 'ok', text)
    return
  }

  if (type === 'turn/end') {
    turnRunning = false
    panel?.streamEnd()
    panel?.setRunning(false)
    void refreshReview()
    const reason = data.reason ?? {}
    if (reason.kind === 'error') {
      const error = reason.error ?? {}
      const code = error.code ? ` [${error.code}]` : ''
      panel?.append('error', `✖ turn failed${code}: ${error.message ?? 'unknown error'}`)
      if (lastPromptContent?.length) panel?.offerRetry()
    } else if (reason.kind === 'completed') {
      panel?.append('info', '✔ turn completed')
    } else {
      panel?.append('info', `turn ended: ${reason.kind ?? 'unknown'}`)
    }
    return
  }



  // Everything else stays in the "Stirrup" output channel only.
}

function extractThinking(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const record = data as { content?: unknown; message?: { content?: unknown } }
  const blocks = record.content ?? record.message?.content
  if (!Array.isArray(blocks)) return undefined
  const joined = blocks
    .filter((block) => block && typeof block === 'object')
    .filter((block) => (block as { type?: unknown }).type === 'reasoning')
    .map((block) => (typeof (block as { text?: unknown }).text === 'string' ? String((block as { text: string }).text) : ''))
    .join('\n')
    .trim()
  return joined ? joined.slice(0, 20000) : undefined
}

/** Insert a code block into the active editor: replace selection, else insert at cursor. */
async function insertCodeIntoEditor(code: string, language?: string): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (!editor) {
    panel?.append('error', '没有活动编辑器可插入代码。')
    return
  }
  const selection = editor.selection
  const ok = await editor.edit((edit) => {
    if (selection.isEmpty) edit.insert(selection.active, code)
    else edit.replace(selection, code)
  })
  if (ok) {
    output?.appendLine(`inserted ${code.length} chars${language ? ` (${language})` : ''}`)
  }
}

let mentionCache: { at: number; files: string[] } | undefined

/** Answer a webview @-mention query from the workspace file list. */
async function queryMentionFiles(query: string, requestId: string): Promise<void> {
  const root = workspaceRoot
  if (!root) {
    panel?.mentionResults(requestId, [])
    return
  }
  try {
    if (!mentionCache || Date.now() - mentionCache.at > 15000) {
      const uris = await vscode.workspace.findFiles('**/*', '**/{node_modules,.git,dist}/**', 8000)
      mentionCache = {
        at: Date.now(),
        files: uris
          .map((uri) => path.relative(root, uri.fsPath))
          .filter((relative) => relative && !relative.startsWith('..')),
      }
    }
    const needle = query.toLowerCase()
    const items = mentionCache.files
      .filter((file) => file.toLowerCase().includes(needle))
      .slice(0, 40)
      .map((file) => ({ path: file, name: path.basename(file) }))
    panel?.mentionResults(requestId, items)
  } catch {
    panel?.mentionResults(requestId, [])
  }
}

function extractText(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const record = data as { text?: unknown; content?: unknown; message?: { content?: unknown } }

  if (typeof record.text === 'string' && record.text.trim()) return record.text.slice(0, 4000)

  const blocks = record.content ?? record.message?.content
  if (Array.isArray(blocks)) {
    const joined = blocks
      .filter((block) => block && typeof block === 'object')
      .filter((block) => {
        // Only visible answer text: reasoning/thinking blocks are not the reply.
        const kind = (block as { type?: unknown }).type
        if (kind === undefined) return true
        return kind === 'text' || kind === 'markdown'
      })
      .map((block) =>
        typeof (block as { text?: unknown }).text === 'string' ? String((block as { text: string }).text) : '',
      )
      .join('')
      .trim()
    if (joined) return joined.slice(0, 4000)
  }
  return undefined
}

/**
 * Asks the bridge what this turn changed and posts a review card.
 * Runs after every turn; a quiet turn only logs.
 */
/**
 * Offer the sessions this bridge recorded, so a restarted editor can pick up
 * where the user left off instead of starting from scratch.
 */
/**
 * Continue the most recent session recorded for this folder.
 *
 * Without this, every window reload adds a session to the Desktop's list, all
 * of them unrelated — the panel looked like it started over each time, and the
 * session list filled up with orphaned conversations.
 */
async function continuePreviousSession(): Promise<void> {
  if (!client?.connected || sessionId) return
  if (client.capabilities?.sessions !== true) return
  try {
    const listed = await client.request('session/list', {})
    const sessions = listed.sessions ?? []
    if (sessions.length === 0) return

    const mine = sessions.filter((session) => session.cwd && session.cwd === workspaceRoot)
    const previous = mine[0]
    if (previous) {
      output?.appendLine(`auto-resuming ${previous.sessionId} for ${workspaceRoot}`)
      await resumeSession(previous.sessionId)
      return
    }
    panel?.sessions({ sessions })
  } catch (error) {
    output?.appendLine(`could not list sessions: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function offerRecentSessions(): Promise<void> {
  if (!client?.connected) return
  if (client.capabilities?.sessions !== true) return
  try {
    const listed = await client.request('session/list', {})
    const sessions = listed.sessions ?? []
    if (sessions.length === 0) return
    panel?.sessions({ sessions })
  } catch (error) {
    output?.appendLine(`session/list failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Resume a recorded session and replay its transcript into the panel.
 *
 * Replay goes through the same renderer as live events, so tool cards pair up
 * and the transcript looks identical to a conversation that just happened.
 */
/**
 * Start a conversation that is not the one auto-resumed for this folder.
 *
 * Without this the auto-resume would trap the user in a single session with no
 * way to begin fresh short of reopening the window on another folder.
 */
async function startNewSession(): Promise<void> {
  if (!client?.connected) {
    panel?.append('error', 'Cannot start a session: the bridge is disconnected.')
    return
  }
  if (!workspaceRoot) {
    panel?.append('error', 'Cannot start a session: this window has no folder open.')
    return
  }
  try {
    const created = await client.request('session/create', { cwd: workspaceRoot })
    sessionId = created.sessionId
    panel?.clear()
    renderedTurns.clear()
    highestSeq.clear()
    lastStatus.clear()
    reviewHashes.clear()
    reviewBaselines.clear()
    baselineProvider?.invalidate()
    panel?.append('info', `new session ${created.sessionId.slice(0, 8)}`)
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

/**
 * Turn `@path` mentions into attached file content.
 *
 * Only files inside the opened folder are readable, so a mention can never pull
 * an arbitrary host path into the model's context.
 */
function expandPromptMentions(text: string): ReturnType<typeof expandMentions> {
  const root = workspaceRoot
  if (!root) return { text, included: [], skipped: [] }

  const resolveInside = (written: string): string | null => {
    const candidate = path.isAbsolute(written) ? written : path.join(root, written)
    const resolved = path.resolve(candidate)
    const relative = path.relative(root, resolved)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
    return relative
  }

  return expandMentions(text, {
    resolve: resolveInside,
    read: (relative: string) => {
      try {
        const absolute = path.join(root, relative)
        const stat = fs.statSync(absolute)
        if (!stat.isFile()) return null
        return fs.readFileSync(absolute, 'utf8')
      } catch {
        return null
      }
    },
  })
}

/**
 * Switch this session's model route.
 *
 * The host publishes no catalogue and its contract puts validation on the
 * caller, so the input is a `provider/model` field prefilled with the current
 * route instead of a dropdown of options that may not exist.
 */
async function pickModel(): Promise<void> {
  if (!client?.connected || !sessionId) {
    panel?.append('error', 'Cannot pick a model: the bridge is disconnected or no session exists yet.')
    return
  }
  try {
    const listed = await client.request('model/list', { sessionId })
    const current = listed.models.find((model) => model.source === 'session') ?? listed.models[0]
    const answer = await vscode.window.showInputBox({
      title: 'Stirrup: 模型路由',
      prompt: '输入 provider/model（由宿主校验可用性）',
      value: current ? `${current.provider}/${current.model}` : '',
      placeHolder: 'provider/model',
      validateInput: (value) => (value.includes('/') ? undefined : '写成 provider/model'),
    })
    if (!answer) return

    const slash = answer.indexOf('/')
    const provider = answer.slice(0, slash).trim()
    const model = answer.slice(slash + 1).trim()
    if (!provider || !model) {
      panel?.append('error', '模型路由格式应为 provider/model')
      return
    }
    await client.request('session/selectModel', { sessionId, model: { provider, model } })
    panel?.append('info', `模型已切换为 ${provider}/${model}`)
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

/** List the turns this session can roll back to. */
let hunkCardSeq = 0
const pendingHunkCards = new Map<string, string>()

/** Fetch a file's diff and shape it for the panel's per-block card. */
async function buildHunkEntry(turn: number, path: string, reuseId?: string): Promise<HunksEntry | null> {
  if (!client?.connected || !sessionId) return null
  const diff = await client.request('review/diff', { sessionId, turn, path })
  if (!diff || diff.kind !== 'text' || !Array.isArray(diff.hunks)) {
    panel?.append('info', `没有可显示的逐块差异：${path}`)
    return null
  }
  const id = reuseId ?? `hunk-${Date.now()}-${++hunkCardSeq}`
  pendingHunkCards.set(`${turn}::${path}`, id)
  return {
    id,
    turn,
    path: String(diff.path ?? path),
    display: String(diff.display ?? path),
    hunks: diff.hunks.map((/** @type {any} */ hunk, index) => ({
      index,
      state: hunk.state ?? 'pending',
      oldStart: Number(hunk.oldStart ?? 0),
      oldLines: Number(hunk.oldLines ?? 0),
      newStart: Number(hunk.newStart ?? 0),
      newLines: Number(hunk.newLines ?? 0),
      lines: Array.isArray(hunk.lines) ? hunk.lines : [],
    })),
  }
}

async function applyHunkAction(
  action: 'keepHunk' | 'revertHunk',
  turn: number,
  path: string,
  index: number,
  hunkId?: string,
): Promise<void> {
  if (!client?.connected || !sessionId) return
  try {
    const result =
      action === 'keepHunk'
        ? await client.request('review/keepHunk', { sessionId, turn, path, index })
        : await client.request('review/revertHunk', { sessionId, turn, path, index })
    if (action === 'revertHunk' && !result.reverted) {
      panel?.append('error', result.reason ?? 'could not revert this block')
    }
    await syncReviewUi()
    const id = hunkId ?? pendingHunkCards.get(`${turn}::${path}`)
    if (id) {
      const entry = await buildHunkEntry(turn, path, id)
      if (entry) panel?.hunksUpdate(entry)
    }
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

async function showCheckpoints(): Promise<void> {
  if (!client?.connected || !sessionId) {
    panel?.append('error', 'Cannot list checkpoints: the bridge is disconnected or no session exists yet.')
    return
  }
  if (client.capabilities?.fork !== true) {
    panel?.append('info', 'This composition cannot fork, so rollback is unavailable.')
    return
  }
  try {
    const listed = await client.request('checkpoint/list', { sessionId })
    if ((listed.turns ?? []).length === 0 && (listed.messages ?? []).length === 0) {
      panel?.append('info', 'No checkpoint yet: they are captured when a turn ends.')
      return
    }
    panel?.checkpoints({ turns: listed.turns ?? [], messages: listed.messages ?? [] })
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

/**
 * Roll back to the end of `turn`: the conversation is forked (the current
 * session survives) and later turns' file changes are undone.
 */
async function restoreCheckpoint(turn: number, seq?: number): Promise<void> {
  if (!client?.connected || !sessionId) {
    panel?.append('error', 'Cannot restore: the bridge is disconnected or no session exists yet.')
    return
  }
  const confirmed = await vscode.window.showWarningMessage(
    seq === undefined
      ? `回到第 ${turn} 轮：对话会分叉出新的会话（当前会话保留），并把第 ${turn} 轮之后的文件改动改回去。继续？`
      : `回到这条消息（第 ${turn} 轮）：对话会分叉到这条消息（新会话，当前会话保留），文件回到这条消息时的内容；该轮此后的改动与之后各轮一并撤销。继续？`,
    { modal: true },
    '回退',
  )
  if (confirmed !== '回退') return

  try {
    const result = await client.request('checkpoint/restore', {
      sessionId,
      turn,
      ...(seq === undefined ? {} : { seq }),
    })
    sessionId = result.sessionId
    panel?.clear()
    renderedTurns.clear()
    highestSeq.clear()
    lastStatus.clear()
    reviewHashes.clear()
    reviewBaselines.clear()
    baselineProvider?.invalidate()
    reviewUi?.clear()

    const written = result.files.filter((file) => file.action === 'written').length
    const deleted = result.files.filter((file) => file.action === 'deleted').length
    const failed = result.files.filter((file) => file.action === 'failed').length
    panel?.append(
      'info',
      `已回到${seq === undefined ? `第 ${turn} 轮` : '这条消息'}：新会话 ${result.sessionId.slice(0, 8)}，` +
        `文件 ${written} 个写回${deleted ? `、${deleted} 个删除` : ''}${failed ? `、${failed} 个失败` : ''}`,
    )
    for (const file of result.files.filter((entry) => entry.action === 'failed')) {
      panel?.append('error', `${file.path}: ${file.reason ?? 'failed'}`)
    }
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

async function resumeSession(targetSessionId: string): Promise<void> {
  if (!client?.connected) {
    panel?.append('error', 'Cannot resume: the bridge is disconnected.')
    return
  }
  try {
    restoringStream = true
    bufferedDeltas.length = 0
    streamNextIndex.clear()

    const resumed = await client.request('session/resume', { sessionId: targetSessionId })
    sessionId = targetSessionId
    panel?.clear()
    renderedTurns.clear()
    highestSeq.clear()
    lastStatus.clear()
    reviewHashes.clear()
    reviewBaselines.clear()
    baselineProvider?.invalidate()

    const history = await client.request('session/history', { sessionId: targetSessionId })
    panel?.append('info', `session ${targetSessionId.slice(0, 8)} resumed`)
    for (const event of history.events ?? []) renderSessionEvent(event)
    panel?.append('info', `replayed ${(history.events ?? []).length} recorded event(s)`)

    // A live attempt keeps running while we replayed; show its text so far and
    // continue from the index the bridge says is next.
    const stream = (resumed as { stream?: { attemptId: string; nextIndex: number; text: string } | null })?.stream
    if (stream && stream.attemptId) {
      streamNextIndex.set(stream.attemptId, Number(stream.nextIndex ?? 0))
      if (stream.text) panel?.streamSet(stream.attemptId, stream.text)
      if (stream.text) panel?.setRunning(true)
    }
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  } finally {
    restoringStream = false
    const pending = bufferedDeltas.splice(0)
    for (const delta of pending) applyStreamDelta(delta.messageId, delta.index, delta.text)
  }
}

/**
 * Rebuild the editor-side review state for the latest turn.
 *
 * Block positions come from the bridge's decisions: a reverted block shifts
 * every later block by (oldLines − newLines), which keeps the CodeLens anchored
 * correctly even after partial reverts.
 */
async function syncReviewUi(): Promise<void> {
  if (!client?.connected || !sessionId || !reviewUi) return
  if (client.capabilities?.workspaceChanges !== true) return
  try {
    const summary = await client.request('review/summary', { sessionId })
    const files: FileReview[] = []

    for (const file of summary.files ?? []) {
      const diff = await client.request('review/diff', { sessionId, turn: summary.turn, path: file.path })
      if (diff.kind !== 'text') continue
      // `exact: false` means the recorded blocks no longer describe the file on
      // disk (git checkout, a tool outside the agent, a failed reconstruction).
      // Decorating it would point at the wrong lines, so drop it instead.
      if (diff.exact === false) {
        reviewUi?.forget(diff.absolute)
        output?.appendLine(`review UI cleared for ${diff.display}: the file changed on disk`)
        continue
      }

      let delta = 0
      const hunks = (diff.hunks ?? []).map((hunk, position) => {
        const index = hunk.index ?? position
        const state = hunk.state ?? 'pending'
        const newLines = Number(hunk.newLines ?? 0)
        const oldLines = Number(hunk.oldLines ?? 0)
        const lines = hunk.lines ?? []
        const added = lines.filter((line) => line.startsWith('+')).length
        const removed = lines.filter((line) => line.startsWith('-')).length

        // `newStart`/`newLines` span the whole hunk *including its context*, so
        // painting that range would highlight lines nobody touched. Walk the
        // body instead and keep only the lines the hunk actually changed.
        let cursor = Math.max(0, Number(hunk.newStart ?? 1) - 1)
        let firstChanged = -1
        let lastChanged = -1
        for (const line of lines) {
          const kind = line.charAt(0)
          if (kind === '+') {
            if (firstChanged < 0) firstChanged = cursor
            lastChanged = cursor
            cursor += 1
          } else if (kind === ' ') {
            cursor += 1
          } else if (kind === '-' && firstChanged < 0) {
            // A pure deletion has no new-side lines: mark where it happened.
            firstChanged = cursor
            lastChanged = cursor
          }
        }
        if (firstChanged < 0) {
          firstChanged = cursor
          lastChanged = cursor
        }

        const startLine = Math.max(0, firstChanged + delta)
        const endLine = Math.max(startLine, lastChanged + delta)
        const view = { index, state, startLine, endLine, added, removed }
        // A reverted block shifts everything that follows it.
        if (state === 'reverted') delta += oldLines - newLines
        return view
      })

      files.push({ absolute: diff.absolute, path: diff.path, display: diff.display, turn: summary.turn, hunks })
    }

    reviewUi.setTurn(files)
    updateReviewStatus()
  } catch (error) {
    output?.appendLine(`syncReviewUi failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function updateReviewStatus(): void {
  if (!reviewStatus || !reviewUi) return
  const pending = reviewUi.pendingCount
  if (pending === 0) {
    reviewStatus.hide()
    return
  }
  reviewStatus.text = `$(git-compare) Stirrup: ${pending} 待评审`
  reviewStatus.tooltip = 'Click to jump to the first unreviewed block'
  reviewStatus.show()
}

/** Apply one block decision; `review/updated` makes both surfaces re-render. */
async function resolveHunk(kind: 'keep' | 'revert', absolute: string, index: number, turn: number): Promise<void> {
  const file = reviewUi?.lookup(absolute)
  if (!file || !client?.connected || !sessionId) return
  try {
    const result =
      kind === 'keep'
        ? await client.request('review/keepHunk', { sessionId, turn, path: file.path, index })
        : await client.request('review/revertHunk', { sessionId, turn, path: file.path, index })
    if (kind === 'revert' && !result.reverted) {
      panel?.append('error', result.reason ?? 'could not revert this block')
    }
    await syncReviewUi()
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

/** Open the side-by-side comparison for a file the review UI knows. */
async function openFileDiff(absolute: string, turn: number): Promise<void> {
  const file = reviewUi?.lookup(absolute)
  if (!file || !client?.connected || !sessionId) return
  try {
    const result = await openReviewDiff(client, { sessionId, turn, path: file.path })
    if (!result.opened) panel?.append('info', result.reason ?? 'No comparison available.')
  } catch (error) {
    panel?.append('error', error instanceof Error ? error.message : String(error))
  }
}

/** Jump to the first block that still needs a decision. */
async function focusFirstHunk(): Promise<void> {
  for (const absolute of reviewUi?.absolutePaths() ?? []) {
    const file = reviewUi?.lookup(absolute)
    if (!file) continue
    const pending = file.hunks.find((hunk) => hunk.state === 'pending')
    if (!pending) continue
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file.absolute))
    const editor = await vscode.window.showTextDocument(document, { preview: false })
    const line = Math.min(pending.startLine, Math.max(0, document.lineCount - 1))
    const range = new vscode.Range(line, 0, line, 0)
    editor.selection = new vscode.Selection(range.start, range.end)
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter)
    return
  }
}

async function refreshReview(): Promise<void> {
  if (!client?.connected || !sessionId) return
  if (client.capabilities?.workspaceChanges !== true) return
  try {
    const summary = await client.request('review/summary', { sessionId })
    latestTurn = summary.turn
    // New turn ⇒ any cached baseline is stale.
    baselineProvider?.invalidate()

    if (summary.total === 0) {
      output?.appendLine(`review: turn ${summary.turn} changed nothing`)
      return
    }
    if (renderedTurns.has(summary.turn)) {
      // Same turn observed twice (duplicate notification or re-entrant refresh):
      // posting a second card would be pure noise.
      output?.appendLine(`review: turn ${summary.turn} already rendered; skipping duplicate card`)
      return
    }

    renderedTurns.add(summary.turn)
    void syncReviewUi()

    // Per-file progress comes from the same decision state the editor shows.
    let state: Array<{ path: string; pending: number; kept: number; reverted: number }> = []
    try {
      const counted = await client.request('review/state', { sessionId, turn: summary.turn })
      state = counted.files.map((file) => ({
        path: file.path,
        pending: file.pending,
        kept: file.kept,
        reverted: file.reverted,
      }))
    } catch (error) {
      output?.appendLine(`review/state failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    output?.appendLine(
      `review: card for turn ${summary.turn} — ${summary.total} file(s) ` +
        `[${summary.files.map((file) => file.display).join(', ')}]`,
    )
    panel?.changes({
      turn: summary.turn,
      total: summary.total,
      added: summary.added,
      deleted: summary.deleted,
      files: summary.files,
    })

    // Reveal the first file that still has undecided blocks, without stealing focus.
    const autoOpen = vscode.workspace.getConfiguration('stirrup').get<boolean>('autoOpenChanges', true)
    const pendingFile = state.find((file) => file.pending > 0) ?? (summary.total > 0 ? { path: summary.files[0]?.path } : undefined)
    if (autoOpen && pendingFile?.path && workspaceRoot) {
      try {
        await vscode.window.showTextDocument(vscode.Uri.file(path.join(workspaceRoot, pendingFile.path)), {
          preview: true,
          preserveFocus: true,
        })
      } catch {
        /* opening a file is best effort */
      }
    }
  } catch (error) {
    output?.appendLine(`review/summary failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function doctor(context: vscode.ExtensionContext): Promise<void> {
  if (!output || !panel) return
  const socketPath = resolveSocketPath()
  const discoveryPath = path.join(path.dirname(socketPath), 'bridge.json')

  output.show(true)
  output.appendLine('--- Stirrup doctor ---')
  output.appendLine(`extension: ${context.extension.id}@${String(context.extension.packageJSON.version)}`)
  output.appendLine(`vscode:    ${vscode.version}`)
  output.appendLine(`socket:    ${socketPath} (exists: ${fs.existsSync(socketPath)})`)
  output.appendLine(`discovery: ${discoveryPath} (exists: ${fs.existsSync(discoveryPath)})`)

  if (fs.existsSync(discoveryPath)) {
    try {
      output.appendLine(`bridge:    ${fs.readFileSync(discoveryPath, 'utf8').trim()}`)
    } catch (error) {
      output.appendLine(`bridge:    unreadable (${String(error)})`)
    }
  }

  output.appendLine(`connected: ${client?.connected === true}`)
  output.appendLine(`capabilities: ${JSON.stringify(client?.capabilities ?? null)}`)
  output.appendLine('----------------------')

  panel.append('info', 'Doctor output written to the "Stirrup" output channel.')
}

function resolveSocketPath(): string {
  const configured = vscode.workspace.getConfiguration('stirrup').get<string>('socketPath', '')
  if (configured) return configured

  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'stirrup', 'bridge.sock')
}

function workspaceRootUri(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]
  return folder ? folder.uri.toString() : ''
}
