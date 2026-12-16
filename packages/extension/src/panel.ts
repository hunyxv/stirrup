import * as vscode from 'vscode'

import type { ChangedFile } from '@stirrup/protocol'

export type PanelStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface PanelState {
  status: PanelStatus
  detail: string
  capabilities?: Record<string, boolean>
}

export type EntryKind =
  | 'user'
  | 'info'
  | 'error'
  | 'assistant'
  | 'thinking'
  | 'retry'
  | 'tool'
  | 'approval'
  | 'question'
  | 'sessions'
  | 'checkpoints'
  | 'changes'
  | 'hunks'

export interface QuestionEntry {
  requestId: string
  questions: Array<{
    id: string
    question: string
    detail?: string
    header?: string
    multiSelect?: boolean
    options?: Array<{ label: string; description?: string }>
  }>
}

export interface SessionsEntry {
  sessions: Array<{ sessionId: string; title: string; cwd: string; updatedAt: number; turns?: number; live?: boolean }>
}

export interface CheckpointsEntry {
  turns: Array<{ turn: number; files: number; capturedAt: number; turnEndSeq?: number }>
  messages?: Array<{ seq: number; turn: number; at: number; preview: string; files: number }>
}

export interface HunkView {
  index: number
  state: 'pending' | 'kept' | 'reverted'
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface HunksEntry {
  id: string
  turn: number
  path: string
  display: string
  hunks: HunkView[]
  message?: string
}

export interface ChangesEntry {
  turn: number
  total: number
  added: number
  deleted: number
  files: ChangedFile[]
  /** Per-file decision counts, keyed by the bridge path. */
  state?: Array<{ path: string; pending: number; kept: number; reverted: number }>
}

export interface Entry {
  kind: EntryKind
  text?: string
  /** approval entries only */
  requestId?: string
  /** question entries only */
  question?: QuestionEntry
  /** sessions entries only */
  sessions?: SessionsEntry
  /** checkpoints entries only */
  checkpoints?: CheckpointsEntry
  /** changes entries only */
  changes?: ChangesEntry
  /** hunks entries only */
  hunks?: HunksEntry
  callId?: string
  name?: string
  args?: string
  status?: 'running' | 'ok' | 'error'
  result?: string
}

export interface PromptImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  /** Base64 without the data: prefix. */
  data: string
  name?: string
}

export interface MentionItem {
  path: string
  name: string
}

export interface WebviewMessage {
  type:
    | 'prompt'
    | 'reconnect'
    | 'doctor'
    | 'stop'
    | 'approval'
    | 'question'
    | 'openDiff'
    | 'reviewAction'
    | 'resumeSession'
    | 'newSession'
    | 'checkpoints'
    | 'restoreCheckpoint'
    | 'selectModel'
    | 'sessions'
    | 'renameSession'
    | 'deleteSession'
    | 'retry'
    | 'insertCode'
    | 'queryMentions'
    | 'openHunks'
    | 'hunkAction'
  text?: string
  /** insertCode */
  code?: string
  language?: string
  /** queryMentions */
  query?: string
  /** hunkAction: the card that asked */
  hunkId?: string
  /** hunkAction */
  index?: number
  /** restoreCheckpoint: message checkpoint (assistant message seq) */
  seq?: number
  /** prompt only: attached images, each base64 without the data: prefix. */
  images?: PromptImage[]
  requestId?: string
  outcome?: 'allowed-once' | 'rejected' | 'cancelled'
  /** openDiff / reviewAction only */
  path?: string
  turn?: number
  action?: 'accept' | 'reject' | 'keep-all' | 'revert-all' | 'keepHunk' | 'revertHunk'
  /** question only */
  answers?: Array<{ id: string; selected: string[]; custom?: string }>
  cancelled?: boolean
  /** resumeSession only */
  sessionId?: string
  /** open the checkpoint list when a session exists */
  open?: boolean
}

/**
 * The sidebar panel: an HTML shell plus a bundled webview script.
 *
 * Markdown and sanitization live in the webview (they need a DOM); this class
 * only moves structured entries across the boundary — never HTML.
 */
export class AgentPanel implements vscode.WebviewViewProvider {
  public static readonly viewId = 'stirrup.panel'

  private view: vscode.WebviewView | undefined
  private messageSubscription: vscode.Disposable | undefined
  private state: PanelState = { status: 'disconnected', detail: 'not connected' }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (message: WebviewMessage) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    // VS Code may resolve the view again after it is hidden and shown; without
    // this, every re-resolution adds another handler and one click sends
    // several prompts (observed: one "hello" started two turns).
    this.messageSubscription?.dispose()
    this.messageSubscription = undefined

    this.view = view
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    }
    view.webview.html = this.renderHtml(view.webview)
    this.messageSubscription = view.webview.onDidReceiveMessage((message: WebviewMessage) =>
      this.onMessage(message),
    )
    this.setState(this.state)
  }

  setState(state: PanelState): void {
    this.state = state
    this.post({ type: 'state', state })
  }

  append(kind: EntryKind, text: string): void {
    this.post({ type: 'entry', entry: { kind, text } })
  }

  tool(args: {
    callId: string
    name: string
    arguments: string
    status: 'running' | 'ok' | 'error'
    result?: string
  }): void {
    this.post({
      type: 'entry',
      entry: {
        kind: 'tool',
        callId: args.callId,
        name: args.name,
        args: args.arguments,
        status: args.status,
        result: args.result,
      },
    })
  }

  approval(args: { requestId: string; toolName: string; reason?: string }): void {
    const detail = args.reason ? ` — ${args.reason}` : ''
    this.post({
      type: 'entry',
      entry: {
        kind: 'approval',
        requestId: args.requestId,
        name: args.toolName,
        text: `Allow ${args.toolName}?${detail}`,
      },
    })
  }

  changes(changes: ChangesEntry): void {
    this.post({ type: 'entry', entry: { kind: 'changes', changes } })
  }

  question(entry: QuestionEntry): void {
    this.post({ type: 'entry', entry: { kind: 'question', question: entry } })
  }

  resolveQuestion(requestId: string, outcome: 'answered' | 'cancelled'): void {
    this.post({ type: 'question-resolved', requestId, outcome })
  }

  sessions(entry: SessionsEntry): void {
    this.post({ type: 'entry', entry: { kind: 'sessions', sessions: entry } })
  }

  checkpoints(entry: CheckpointsEntry): void {
    this.post({ type: 'entry', entry: { kind: 'checkpoints', checkpoints: entry } })
  }

  /** Append live text to the in-progress answer for this attempt. */
  streamDelta(id: string, kind: string, text: string): void {
    this.post({ type: 'stream', id, kind, text })
  }

  hunks(entry: HunksEntry): void {
    this.post({ type: 'entry', entry: { kind: 'hunks', hunks: entry } })
  }

  hunksUpdate(entry: HunksEntry): void {
    this.post({ type: 'hunks-update', entry })
  }

  /** A collapsible reasoning block (durable message, not the live stream). */
  thinking(text: string): void {
    this.post({ type: 'entry', entry: { kind: 'thinking', text } })
  }

  /** Offer a retry after a failed turn. */
  offerRetry(): void {
    this.post({ type: 'retry-offer' })
  }

  mentionResults(requestId: string, items: MentionItem[]): void {
    this.post({ type: 'mentionResults', requestId, items })
  }

  /** Replace the live text with a baseline (a client that joined mid-attempt). */
  streamSet(id: string, text: string): void {
    this.post({ type: 'streamSet', id, text })
  }

  /** Drop the live element (the durable message replaces it, or the attempt died). */
  streamEnd(id?: string): void {
    this.post({ type: 'streamEnd', ...(id ? { id } : {}) })
  }

  setRunning(running: boolean): void {
    this.post({ type: 'running', running })
  }

  clear(): void {
    this.post({ type: 'clear' })
  }

  resolveChange(args: {
    turn: number
    path: string
    action: 'accept' | 'reject'
    ok: boolean
    reason?: string
  }): void {
    this.post({ type: 'change-resolved', ...args })
  }

  resolveApproval(requestId: string, outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'allow-session'): void {
    this.post({ type: 'approval-resolved', requestId, outcome })
  }

  resolveTool(callId: string, status: 'ok' | 'error', result?: string): void {
    this.post({ type: 'tool', callId, status, result })
  }

  dispose(): void {
    this.messageSubscription?.dispose()
    this.messageSubscription = undefined
    this.view = undefined
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message)
  }

  private renderHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'))
    const csp = [
      "default-src 'none'",
      `script-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      'img-src data:',
      "font-src 'none'",
    ].join('; ')

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; padding: 10px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: transparent;
    display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; gap: 8px;
    /* The body owns the viewport; only #log scrolls. Without this a tall
       transcript produces a second, competing scrollbar on the body. */
    overflow: hidden;
  }
  #status { display: flex; align-items: center; gap: 6px; font-size: 11px; opacity: .85; }
  #dot { width: 8px; height: 8px; border-radius: 50%; background: #888; flex: none; }
  #dot.connected { background: #3fb950; }
  #dot.connecting { background: #d29922; }
  #dot.error { background: #f85149; }
  #detail { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #model, #sessions, #rollback, #new {
    flex: none; padding: 2px 8px; font-size: 11px;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  #log { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
  /* A column flex container shrinks its children by default, and a shrunken row
     clips its content while scrollHeight keeps the compressed height: the
     transcript then cannot be scrolled to its end. Rows must keep their size. */
  #log > * { flex: 0 0 auto; }
  .row { line-height: 1.5; word-break: break-word; }
  .row.user { opacity: .8; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; }
  .row.info { opacity: .7; font-size: 11px; }
  .row.error { color: var(--vscode-errorForeground); font-size: 11px; }
  .row.assistant { margin-top: 2px; }
  /* Markdown */
  .thinking { margin: 2px 0; }
  .thinking summary { cursor: pointer; color: var(--vscode-descriptionForeground); font-size: 11px; }
  .thinking .markdown { color: var(--vscode-descriptionForeground); font-size: .92em; }
  .code-block { position: relative; margin: 6px 0; }
  .code-block pre { margin: 0; }
  .code-toolbar {
    display: flex; gap: 6px; align-items: center; justify-content: flex-end;
    font-size: 11px; color: var(--vscode-descriptionForeground); padding: 2px 4px;
  }
  .code-toolbar button {
    background: none; border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    color: inherit; cursor: pointer; font-size: 11px; padding: 1px 6px;
  }
  .code-toolbar button:hover { background: var(--vscode-list-hoverBackground); }
  .code-toolbar .lang { margin-right: auto; }
  .tok-kw { color: var(--vscode-symbolIcon-keywordForeground, #c586c0); }
  .tok-str { color: var(--vscode-symbolIcon-stringForeground, #ce9178); }
  .tok-num { color: var(--vscode-symbolIcon-numberForeground, #b5cea8); }
  .tok-com { color: var(--vscode-descriptionForeground); font-style: italic; }
  .hunks-card {
    border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin: 4px 0; padding: 6px 8px;
  }
  .hunks-title { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; word-break: break-all; }
  .hunk-header { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-top: 8px; }
  .hunk-header .hunk-pos { font-family: var(--vscode-editor-font-family); font-size: 11px; color: var(--vscode-descriptionForeground); }
  .hunk-actions button {
    background: none; border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    color: inherit; cursor: pointer; font-size: 11px; padding: 1px 6px; margin-left: 4px;
  }
  .hunk-actions button:hover { background: var(--vscode-list-hoverBackground); }
  .hunk-line {
    font-family: var(--vscode-editor-font-family); font-size: 11.5px; line-height: 1.45;
    white-space: pre-wrap; word-break: break-word; padding: 0 2px;
  }
  .hunk-line.added { background: rgba(40, 160, 40, .16); }
  .hunk-line.removed { background: rgba(200, 40, 40, .16); }
  .hunk-sign { display: inline-block; width: 10px; opacity: .65; user-select: none; }
  .retry-row { display: flex; gap: 8px; align-items: center; }
  .retry-row button {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: none; border-radius: 4px; padding: 3px 10px; cursor: pointer;
  }
  .sessions-search {
    width: 100%; box-sizing: border-box; margin-bottom: 6px; font-size: 11px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 3px 6px;
  }
  .session-actions { display: inline-flex; gap: 4px; margin-left: 6px; }
  .session-actions button {
    background: none; border: none; color: inherit; cursor: pointer; padding: 0 3px; font-size: 12px;
    opacity: .65;
  }
  .session-actions button:hover { opacity: 1; }
  #mention-popup {
    position: absolute; left: 10px; right: 10px; bottom: 100%;
    max-height: 180px; overflow-y: auto; display: none; z-index: 5;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background));
    border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border));
    border-radius: 4px; box-shadow: 0 2px 8px rgba(0,0,0,.3);
  }
  #mention-popup.open { display: block; }
  .mention-row { display: block; width: 100%; text-align: left; background: none; border: none;
    color: inherit; padding: 4px 8px; cursor: pointer; font-size: 12px; }
  .mention-row.active, .mention-row:hover { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .mention-row .mention-name { opacity: .7; font-size: 11px; margin-left: 6px; }
  .entry.streaming .stream-text { white-space: pre-wrap; word-break: break-word; }
  .entry.streaming .stream-text::after { content: '▍'; opacity: .45; margin-left: 1px; }
  .markdown > :first-child { margin-top: 0; }
  .markdown > :last-child { margin-bottom: 0; }
  .markdown p { margin: 6px 0; }
  .markdown h1, .markdown h2, .markdown h3 { margin: 10px 0 6px; font-size: 1.05em; }
  .markdown ul, .markdown ol { margin: 6px 0; padding-left: 18px; }
  .markdown code {
    font-family: var(--vscode-editor-font-family, monospace); font-size: .92em;
    background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.15));
    padding: 1px 4px; border-radius: 3px;
  }
  .markdown pre {
    background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.15));
    padding: 8px; border-radius: 4px; overflow-x: auto;
  }
  .markdown pre code { background: none; padding: 0; }
  .markdown a { color: var(--vscode-textLink-foreground); text-decoration: none; }
  .markdown blockquote {
    margin: 6px 0; padding-left: 8px; border-left: 3px solid var(--vscode-panel-border); opacity: .85;
  }
  .markdown table { border-collapse: collapse; font-size: .95em; }
  .markdown th, .markdown td { border: 1px solid var(--vscode-panel-border); padding: 3px 6px; }
  /* Tool cards */
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 4px; overflow: hidden; }
  .card > summary {
    display: flex; align-items: center; gap: 6px; cursor: pointer;
    padding: 5px 8px; font-size: 11px; list-style: none;
    background: var(--vscode-editorWidget-background, rgba(127,127,127,.06));
  }
  .card > summary::-webkit-details-marker { display: none; }
  .card-title { font-weight: 600; font-family: var(--vscode-editor-font-family, monospace); }
  .card-hint {
    flex: 1; opacity: .65; font-family: var(--vscode-editor-font-family, monospace);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .card-status { flex: none; font-size: 10px; opacity: .9; }
  .card-status.ok { color: #3fb950; }
  .card-status.error { color: #f85149; }
  .card-body { padding: 6px 8px; border-top: 1px solid var(--vscode-panel-border); }
  .block + .block { margin-top: 6px; }
  .block-label { font-size: 10px; opacity: .6; margin-bottom: 2px; text-transform: uppercase; letter-spacing: .04em; }
  .block pre {
    margin: 0; max-height: 220px; overflow: auto; font-size: 11px; line-height: 1.45;
    font-family: var(--vscode-editor-font-family, monospace);
    background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.12));
    padding: 6px; border-radius: 3px; white-space: pre-wrap;
  }
  .approval-card {
    border: 1px solid var(--vscode-inputValidation-warningBorder, #b89500);
    border-radius: 4px; padding: 8px; display: flex; flex-direction: column; gap: 6px;
    background: var(--vscode-inputValidation-warningBackground, rgba(184,149,0,.08));
  }
  .approval-text { font-size: 11px; line-height: 1.5; }
  .approval-actions { display: flex; gap: 6px; }
  .approval-card.done { opacity: .6; }
  .approval-card .resolved { font-size: 11px; }
  .sessions-card {
    border: 1px solid var(--vscode-panel-border); border-radius: 4px; overflow: hidden;
  }
  .sessions-card > .sessions-title {
    padding: 5px 8px; font-size: 11px;
    background: var(--vscode-editorWidget-background, rgba(127,127,127,.06));
  }
  .session-row {
    display: flex; gap: 8px; align-items: baseline; width: 100%;
    padding: 5px 8px; border: none; border-top: 1px solid var(--vscode-panel-border);
    background: transparent; color: inherit; cursor: pointer; text-align: left;
  }
  .session-row:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.12)); }
  .session-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  .session-meta { flex: none; font-size: 10px; opacity: .65; }
  .question-card {
    border: 1px solid var(--vscode-focusBorder, var(--vscode-panel-border));
    border-radius: 4px; padding: 8px; display: flex; flex-direction: column; gap: 8px;
  }
  .question-head { font-size: 11px; opacity: .8; text-transform: uppercase; letter-spacing: .04em; }
  .question-text { font-size: 12px; font-weight: 600; }
  .question-detail { font-size: 11px; opacity: .75; white-space: pre-wrap; }
  .question-options { display: flex; flex-direction: column; gap: 4px; }
  .question-option {
    display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
    padding: 4px 6px; text-align: left; font-size: 11px;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .question-option.selected {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .question-option small { opacity: .7; font-size: 10px; }
  .question-other {
    width: 100%; padding: 4px 6px; font-size: 11px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px;
  }
  .question-actions { display: flex; gap: 6px; }
  .question-actions button {
    padding: 3px 10px; font-size: 11px;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  }
  .question-actions button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .question-card.resolved { opacity: .55; }
  .changes-card {
    border: 1px solid var(--vscode-panel-border); border-radius: 4px; overflow: hidden;
  }
  .changes-card > summary {
    padding: 5px 8px; font-size: 11px; cursor: pointer; list-style: none;
    background: var(--vscode-editorWidget-background, rgba(127,127,127,.06));
  }
  .changes-card > summary::-webkit-details-marker { display: none; }
  .change-row {
    display: flex; gap: 8px; align-items: center; width: 100%;
    padding: 4px 8px; border: none; border-top: 1px solid var(--vscode-panel-border);
    background: transparent; color: inherit; cursor: pointer; text-align: left;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
  }
  .change-row:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,.12)); }
  .change-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .change-counts { flex: none; opacity: .75; }
  .change-actions-footer {
    display: flex; gap: 6px; padding: 6px 8px; border-top: 1px solid var(--vscode-panel-border);
  }
  .change-actions-footer button {
    padding: 3px 10px; font-size: 11px;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .change-actions { flex: none; display: flex; gap: 2px; }
  .change-actions button {
    padding: 0 5px; font-size: 11px; line-height: 16px;
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground);
  }
  .change-row.resolved { opacity: .55; }
  .hunk-open {
    margin-left: auto; flex: none; background: none; border: 1px solid var(--vscode-panel-border);
    border-radius: 4px; color: inherit; cursor: pointer; font-family: inherit; font-size: 11px; padding: 0 5px;
  }
  .hunk-open:hover { background: var(--vscode-list-hoverBackground); }
  .change-state { flex: none; font-size: 10px; }
  .change-plus { color: #3fb950; }
  .change-minus { color: #f85149; }
  #composer textarea {
    width: 100%; box-sizing: border-box; resize: none; min-height: 56px; padding: 6px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 4px; font-family: inherit; font-size: inherit;
  }
  #actions { display: flex; gap: 6px; }
  button {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: none; border-radius: 4px; padding: 5px 10px; cursor: pointer;
    font-family: inherit; font-size: inherit;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
</style>
</head>
<body>
  <div id="status">
    <span id="dot"></span><span id="detail">not connected</span>
    <button id="model" title="Switch this session's model route (provider/model)">模型</button>
    <button id="sessions" title="Browse, rename or delete previous sessions">会话</button>
    <button id="rollback" title="Roll the code and the conversation back to an earlier turn">⏪ 回退</button>
    <button id="new" title="Start a new session instead of continuing this one">＋ New</button>
  </div>
  <div id="log"></div>
  <div id="composer">
    <div id="attachments"></div>
    <textarea id="input" placeholder="让 DSH Agent 做点什么…（Enter 发送，Shift+Enter 换行）"></textarea>
  </div>
  <div id="actions">
    <button id="send">Send</button>
    <button id="stop" class="secondary">Stop</button>
    <button id="reconnect" class="secondary">Reconnect</button>
    <button id="doctor" class="secondary">Doctor</button>
  </div>
<script src="${scriptUri}"></script>
</body>
</html>`
  }
}
