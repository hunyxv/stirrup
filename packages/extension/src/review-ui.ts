import * as vscode from 'vscode'

import type { HunkReviewState } from '@stirrup/protocol'

/** One block as the editor needs to see it: where it is *now*, and its decision. */
export interface HunkView {
  index: number
  state: HunkReviewState
  /** 0-based line where the block starts in the current buffer. */
  startLine: number
  /** 0-based last line the block covers in the current buffer. */
  endLine: number
  added: number
  removed: number
}

export interface FileReview {
  /** Host-absolute path; also the editor document key. */
  absolute: string
  /** The path the bridge matches on (relative to cwd, or absolute outside it). */
  path: string
  display: string
  turn: number
  hunks: HunkView[]
}

/**
 * Renders review state into the code editor: line decorations for changed
 * blocks and a CodeLens above each block with its decisions.
 *
 * Both surfaces (this UI and the panel card) read the bridge's decision state,
 * so they can never disagree; `review/updated` re-runs `setTurn`.
 */
export class ReviewUI implements vscode.Disposable {
  private readonly files = new Map<string, FileReview>()
  private readonly changed = new vscode.EventEmitter<void>()
  private readonly documentChanged = new vscode.EventEmitter<string>()
  private readonly addedLine: vscode.TextEditorDecorationType
  private readonly removedLine: vscode.TextEditorDecorationType
  private readonly disposables: vscode.Disposable[] = []

  /** Fires when the lens set changed, so VS Code re-asks for CodeLenses. */
  readonly onDidChangeCodeLenses = this.changed.event

  /**
   * Fires when a decorated document's content changed. The caller re-checks the
   * bridge, which is the only thing that knows whether the blocks still apply
   * (an external `git checkout .` makes them meaningless).
   */
  readonly onDidChangeDocument = this.documentChanged.event

  constructor(private readonly log: (line: string) => void) {
    this.addedLine = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    })
    this.removedLine = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    })

    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.paint()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) return
        const path = event.document.uri.fsPath
        if (!this.files.has(path)) return
        // Do not guess: ask the bridge whether the blocks still describe the
        // file. An external `git checkout .` changes the buffer here too.
        this.documentChanged.fire(path)
      }),
    )
  }

  /** Replace the whole turn's review state and repaint. */
  setTurn(files: FileReview[]): void {
    this.files.clear()
    for (const file of files) this.files.set(file.absolute, file)
    this.changed.fire()
    this.paint()
  }

  /** The review state for a document, if the turn touched it. */
  lookup(absolute: string): FileReview | undefined {
    return this.files.get(absolute)
  }

  /** Absolute paths of every file this turn touched. */
  absolutePaths(): string[] {
    return [...this.files.keys()]
  }

  /** Forget one document's review state and repaint. */
  forget(absolute: string): void {
    if (!this.files.delete(absolute)) return
    this.changed.fire()
    this.paint()
  }

  clear(): void {
    if (this.files.size === 0) return
    this.files.clear()
    this.changed.fire()
    this.paint()
  }

  /** Total blocks still awaiting a decision. */
  get pendingCount(): number {
    let total = 0
    for (const file of this.files.values()) {
      total += file.hunks.filter((hunk) => hunk.state === 'pending').length
    }
    return total
  }

  /**
   * CodeLens for one document: one entry per block, anchored at its first line.
   */
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const file = this.files.get(document.uri.fsPath)
    if (!file) return []

    const lenses: vscode.CodeLens[] = []
    for (const hunk of file.hunks) {
      const line = Math.min(hunk.startLine, Math.max(0, document.lineCount - 1))
      const range = new vscode.Range(line, 0, line, 0)
      const counts = `+${hunk.added} −${hunk.removed}`

      if (hunk.state !== 'pending') {
        lenses.push(
          new vscode.CodeLens(range, {
            title: `⎇ Stirrup ${counts} · ${hunk.state === 'kept' ? '✓ 已保留' : '↺ 已还原'}`,
            command: 'stirrup.noop',
            tooltip: hunk.state === 'kept' ? 'This block was kept' : 'This block was reverted',
          }),
        )
        continue
      }

      lenses.push(
        new vscode.CodeLens(range, {
          title: `⎇ Stirrup ${counts}　✓ 保留`,
          command: 'stirrup.keepHunk',
          arguments: [file.absolute, hunk.index, file.turn],
          tooltip: 'Keep this block (no file write needed — the change is already applied)',
        }),
        new vscode.CodeLens(range, {
          title: `↺ 还原`,
          command: 'stirrup.revertHunk',
          arguments: [file.absolute, hunk.index, file.turn],
          tooltip: 'Restore this block to its turn-start content',
        }),
        new vscode.CodeLens(range, {
          title: `⇄ diff`,
          command: 'stirrup.openFileDiff',
          arguments: [file.absolute, file.turn],
          tooltip: 'Open the side-by-side comparison for this file',
        }),
      )
    }
    return lenses
  }

  /** Paint decorations for every visible editor we know about. */
  private paint(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const file = this.files.get(editor.document.uri.fsPath)
      if (!file) {
        editor.setDecorations(this.addedLine, [])
        editor.setDecorations(this.removedLine, [])
        continue
      }
      const added: vscode.DecorationOptions[] = []
      const removed: vscode.DecorationOptions[] = []
      for (const hunk of file.hunks) {
        // Highlighting is the "needs a decision" signal: once a block is kept
        // or reverted it stops being painted, and only its CodeLens records the
        // outcome. A reverted block's lines are gone from the buffer anyway.
        if (hunk.state !== 'pending') continue
        const start = Math.max(0, Math.min(hunk.startLine, editor.document.lineCount - 1))
        const end = Math.max(start, Math.min(hunk.endLine, editor.document.lineCount - 1))
        const range = new vscode.Range(start, 0, end, 0)
        // A block that adds lines shows the inserted tint; only a pure deletion
        // (nothing added) gets the removed tint, since its lines are gone.
        const target = hunk.added > 0 ? added : removed
        target.push({ range, hoverMessage: new vscode.MarkdownString(`**Stirrup** +${hunk.added} −${hunk.removed}`) })
      }
      editor.setDecorations(this.addedLine, added)
      editor.setDecorations(this.removedLine, removed)
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose()
    this.addedLine.dispose()
    this.removedLine.dispose()
    this.changed.dispose()
    this.documentChanged.dispose()
  }
}
