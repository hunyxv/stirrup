import * as vscode from 'vscode'

import type { EditorContext, EditorDiagnostic } from '@stirrup/protocol'

import type { BridgeClient } from './client'

const SEVERITY: Record<number, EditorDiagnostic['severity']> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
}

const MAX_DIAGNOSTICS_SENT = 80
const DEBOUNCE_MS = 300

/**
 * Streams a debounced editor snapshot to the bridge as a `context/update`
 * notification. The bridge keeps only the latest one and renders it into the
 * model's next step, so sending "now" repeatedly is cheap and safe.
 */
export class ContextWatcher implements vscode.Disposable {
  private timer: NodeJS.Timeout | undefined
  private disposables: vscode.Disposable[] = []

  constructor(private readonly client: BridgeClient) {}

  start(): void {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.schedule()),
      vscode.window.onDidChangeTextEditorSelection(() => this.schedule()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
      vscode.languages.onDidChangeDiagnostics(() => this.schedule()),
      vscode.workspace.onDidOpenTextDocument(() => this.schedule()),
      vscode.workspace.onDidCloseTextDocument(() => this.schedule()),
    )
    // Seed immediately so the bridge has context before the first prompt.
    this.flush()
  }

  schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, DEBOUNCE_MS)
  }

  flush(): void {
    if (!this.client.connected) return
    try {
      this.client.notify('context/update', collectEditorContext())
    } catch {
      // Context is advisory; never let it break the session.
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    for (const disposable of this.disposables) disposable.dispose()
    this.disposables = []
  }
}

export function collectEditorContext(): EditorContext {
  const editor = vscode.window.activeTextEditor
  const diagnostics = collectDiagnostics()

  const openEditors = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .map((tab) => (tab.input instanceof vscode.TabInputText ? tab.input.uri.fsPath : undefined))
    .filter((value): value is string => Boolean(value))

  const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)

  return {
    ...(editor
      ? {
          activeFile: {
            path: editor.document.uri.fsPath,
            languageId: editor.document.languageId,
            selection: editor.selections.map((selection) => [selection.start.line, selection.end.line] as [number, number]),
          },
        }
      : {}),
    ...(openEditors.length ? { openEditors } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(workspaceFolders.length ? { workspaceFolders } : {}),
    updatedAt: Date.now(),
  }
}

function collectDiagnostics(): EditorDiagnostic[] {
  const entries = vscode.languages.getDiagnostics()
  const out: EditorDiagnostic[] = []

  // A large workspace can hold thousands; stop early instead of sorting them all.
  for (const [uri, list] of entries) {
    if (out.length >= MAX_DIAGNOSTICS_SENT) break
    for (const diagnostic of list) {
      if (out.length >= MAX_DIAGNOSTICS_SENT) break
      if (diagnostic.severity === vscode.DiagnosticSeverity.Hint) continue
      out.push({
        path: uri.fsPath,
        line: diagnostic.range.start.line,
        severity: SEVERITY[diagnostic.severity] ?? 'info',
        message: diagnostic.message,
      })
    }
  }
  return out
}
