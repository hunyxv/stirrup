import * as vscode from 'vscode'

import type { FileDiff } from '@stirrup/protocol'

import type { BridgeClient } from './client'

export const BASELINE_SCHEME = 'stirrup-baseline'

interface BaselineTarget {
  sessionId: string
  turn: number
  path: string
}

/**
 * Serves the turn-start text of a changed file to the built-in diff editor.
 *
 * The bridge reconstructs that text from the turn's hunks (verified line by
 * line); this provider just fetches it on demand and caches per target, so
 * reopening the same comparison does not hit the socket again.
 */
export class BaselineProvider implements vscode.TextDocumentContentProvider {
  private readonly cache = new Map<string, string>()
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>()

  readonly onDidChange = this.emitter.event

  constructor(
    private readonly getClient: () => BridgeClient | undefined,
    private readonly log: (line: string) => void,
  ) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const key = uri.query
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached

    const target = parseTarget(uri)
    const client = this.getClient()
    if (!client?.connected) throw new Error('Stirrup bridge is not connected')

    const diff = await client.request('review/diff', target)
    const text = diff.baseline ?? ''
    this.cache.set(key, text)
    this.log(`baseline served for ${diff.display} (exact=${diff.exact}, ${text.length}B)`)
    return text
  }

  /** Call when a new turn lands: old baselines must not leak into new diffs. */
  invalidate(): void {
    const uris = [...this.cache.keys()]
    this.cache.clear()
    for (const query of uris) this.emitter.fire(uriForQuery(query))
  }
}

export function baselineUri(target: BaselineTarget): vscode.Uri {
  return vscode.Uri.from({
    scheme: BASELINE_SCHEME,
    path: `/turn-${target.turn}`,
    query: JSON.stringify(target),
  })
}

function uriForQuery(query: string): vscode.Uri {
  return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: '/baseline', query })
}

/** The already-open comparison for this target, if any. */
function findOpenDiff(target: BaselineTarget): vscode.Tab | undefined {
  const wanted = JSON.stringify(target)
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input
      if (input instanceof vscode.TabInputTextDiff && input.original.scheme === BASELINE_SCHEME) {
        if (input.original.query === wanted) return tab
      }
    }
  }
  return undefined
}

function parseTarget(uri: vscode.Uri): BaselineTarget {
  const parsed = JSON.parse(uri.query) as Partial<BaselineTarget>
  if (!parsed.sessionId || typeof parsed.turn !== 'number' || !parsed.path) {
    throw new Error(`Malformed baseline URI: ${uri.toString()}`)
  }
  return { sessionId: parsed.sessionId, turn: parsed.turn, path: parsed.path }
}

/**
 * Opens the native diff for one changed file.
 *
 * Refuses to fabricate a comparison: a binary/oversized file, a file deleted at
 * turn end, or a baseline that failed verification all produce an explanation
 * instead of a misleading diff.
 */
export async function openReviewDiff(
  client: BridgeClient,
  target: BaselineTarget,
): Promise<{ opened: boolean; reason?: string; currentHash?: string; baseline?: string }> {
  const diff: FileDiff = await client.request('review/diff', target)

  if (diff.kind !== 'text') {
    return { opened: false, reason: `${diff.display} is ${diff.kind}; no line comparison is available.` }
  }
  if (diff.baseline === null) {
    return {
      opened: false,
      reason: diff.after
        ? `The turn-start text for ${diff.display} could not be verified, so no diff is shown.`
        : `${diff.display} was deleted in this turn; its turn-start text is no longer on disk.`,
    }
  }

  const right = diff.after
    ? vscode.Uri.file(diff.absolute)
    : // The file is gone: compare the baseline against itself so the editor
      // still shows the content that was removed, with a clear title.
      baselineUri(target)

  const title = `${diff.display} (turn ${target.turn}${diff.coarse ? ', whole file' : ''}${diff.exact ? '' : ', unverified'})`

  // Deterministic presentation: a preview tab would let VS Code reuse different
  // editor groups between clicks, which flips the rendering between inline and
  // side-by-side. Close any previous comparison of this target first, then open
  // a permanent tab in the active group.
  const existing = findOpenDiff(target)
  if (existing) {
    await vscode.window.tabGroups.close(existing, true)
  }

  await vscode.commands.executeCommand('vscode.diff', baselineUri(target), right, title, {
    viewColumn: vscode.ViewColumn.Active,
    preview: false,
    preserveFocus: false,
  })
  return { opened: true, currentHash: diff.currentHash, baseline: diff.baseline }
}
