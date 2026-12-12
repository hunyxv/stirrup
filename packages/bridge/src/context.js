// @ts-check
/**
 * Editor-context store: the extension pushes a debounced snapshot, the bridge
 * keeps the latest one and renders it into a single model-facing section.
 *
 * Why store-then-render instead of forwarding every event: the model must see
 * *one* coherent snapshot at step time, not a stream of cursor movements.
 */

/** Hard bounds — the snapshot crosses a socket and lands in a prompt. */
export const MAX_DIAGNOSTICS = 50
export const MAX_OPEN_EDITORS = 30
export const MAX_SECTION_CHARS = 1200

/**
 * @typedef {object} EditorDiagnostic
 * @property {string} path
 * @property {number} line
 * @property {'error'|'warning'|'info'|'hint'} severity
 * @property {string} message
 */

/**
 * @typedef {object} EditorContext
 * @property {{ path: string, languageId?: string, selection?: Array<[number, number]> }} [activeFile]
 * @property {string[]} [openEditors]
 * @property {EditorDiagnostic[]} [diagnostics]
 * @property {string[]} [workspaceFolders]
 * @property {number} updatedAt
 */

/**
 * @param {{ log?: (level: 'info'|'warn'|'error', message: string) => void }} [options]
 */
export function createContextStore({ log = () => {} } = {}) {
  /** @type {EditorContext | null} */
  let current = null
  let updates = 0

  return {
    /**
     * Accepts unvalidated wire input: keeps known fields, drops the rest,
     * and clamps everything to a bound.
     *
     * @param {unknown} input
     * @returns {boolean} whether the snapshot was accepted
     */
    update(input) {
      /** @type {EditorContext | null} */
      const next = normalize(input)
      if (!next) {
        log('warn', 'context/update ignored: not a usable snapshot')
        return false
      }
      current = next
      updates += 1
      return true
    },

    /** @returns {EditorContext | null} */
    get() {
      return current
    },

    stats() {
      return {
        updates,
        hasContext: current !== null,
        diagnostics: current?.diagnostics?.length ?? 0,
        updatedAt: current?.updatedAt ?? null,
      }
    },
  }
}

/**
 * @param {unknown} input
 * @returns {EditorContext | null}
 */
export function normalize(input) {
  if (!input || typeof input !== 'object') return null
  const raw = /** @type {any} */ (input)

  const activeFile =
    raw.activeFile && typeof raw.activeFile === 'object' && typeof raw.activeFile.path === 'string'
      ? {
          path: raw.activeFile.path,
          languageId: typeof raw.activeFile.languageId === 'string' ? raw.activeFile.languageId : undefined,
          selection: normalizeSelection(raw.activeFile.selection),
        }
      : undefined

  const openEditors = normalizePaths(raw.openEditors, MAX_OPEN_EDITORS)
  const diagnostics = normalizeDiagnostics(raw.diagnostics)
  const workspaceFolders = normalizePaths(raw.workspaceFolders, 10)

  if (!activeFile && openEditors.length === 0 && diagnostics.length === 0) return null

  return {
    ...(activeFile ? { activeFile } : {}),
    ...(openEditors.length ? { openEditors } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(workspaceFolders.length ? { workspaceFolders } : {}),
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : Date.now(),
  }
}

/**
 * @param {unknown} input
 * @returns {Array<[number, number]> | undefined}
 */
function normalizeSelection(input) {
  if (!Array.isArray(input)) return undefined
  const ranges = []
  for (const pair of input.slice(0, 8)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue
    const [start, end] = pair
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    ranges.push([Number(start), Number(end)])
  }
  return ranges.length ? /** @type {Array<[number, number]>} */ (ranges) : undefined
}

/**
 * @param {unknown} input
 * @param {number} limit
 * @returns {string[]}
 */
function normalizePaths(input, limit) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const value of input) {
    if (typeof value !== 'string' || !value) continue
    out.push(value)
    if (out.length >= limit) break
  }
  return out
}

/**
 * @param {unknown} input
 * @returns {EditorDiagnostic[]}
 */
function normalizeDiagnostics(input) {
  if (!Array.isArray(input)) return []
  /** @type {EditorDiagnostic[]} */
  const out = []
  for (const value of input) {
    if (!value || typeof value !== 'object') continue
    const item = /** @type {any} */ (value)
    if (typeof item.path !== 'string' || typeof item.message !== 'string') continue
    const severity = ['error', 'warning', 'info', 'hint'].includes(item.severity) ? item.severity : 'info'
    out.push({
      path: item.path,
      line: Number.isFinite(item.line) ? Number(item.line) : 0,
      severity,
      message: item.message.slice(0, 300),
    })
    if (out.length >= MAX_DIAGNOSTICS) break
  }
  return out
}

/**
 * Renders the snapshot as the body of one model-facing section.
 * Deterministic and bounded, so it is safe to diff and cheap to re-send.
 *
 * @param {EditorContext | null} context
 * @param {{ maxChars?: number }} [options]
 * @returns {string | null}
 */
export function renderEditorContext(context, options = {}) {
  if (!context) return null
  const maxChars = options.maxChars ?? MAX_SECTION_CHARS
  const lines = []

  if (context.activeFile) {
    const { path, languageId, selection } = context.activeFile
    const parts = [path]
    if (languageId) parts.push(`(${languageId})`)
    if (selection?.length) {
      const ranges = selection.map(([start, end]) => `${start + 1}-${end + 1}`).join(', ')
      parts.push(`selection: lines ${ranges}`)
    }
    lines.push(`active file: ${parts.join(' ')}`)
  }

  if (context.openEditors?.length) {
    lines.push(`open editors: ${context.openEditors.length}`)
    for (const path of context.openEditors.slice(0, 10)) lines.push(`  - ${path}`)
    if (context.openEditors.length > 10) lines.push(`  … ${context.openEditors.length - 10} more`)
  }

  if (context.diagnostics?.length) {
    const counts = { error: 0, warning: 0, info: 0, hint: 0 }
    for (const diagnostic of context.diagnostics) counts[diagnostic.severity] += 1
    lines.push(
      `diagnostics: ${counts.error} error(s), ${counts.warning} warning(s), ${counts.info + counts.hint} other`,
    )
    for (const diagnostic of context.diagnostics.slice(0, 10)) {
      lines.push(`  ${diagnostic.severity} ${diagnostic.path}:${diagnostic.line + 1} ${diagnostic.message}`)
    }
    if (context.diagnostics.length > 10) lines.push(`  … ${context.diagnostics.length - 10} more`)
  }

  if (lines.length === 0) return null

  let text = lines.join('\n')
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n… (truncated)`
  }
  return text
}

/**
 * Stable hash of a snapshot, so the injector can skip unchanged context.
 *
 * @param {EditorContext | null} context
 * @returns {string}
 */
export function contextFingerprint(context) {
  return JSON.stringify(context ?? null)
}
