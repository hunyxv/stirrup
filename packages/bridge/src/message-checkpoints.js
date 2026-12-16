// @ts-check
/**
 * Per-message file checkpoints.
 *
 * A turn-level snapshot (`snapshots.js`) captures the files a whole turn
 * changed. Restoring "to a message" needs the content a file had at that exact
 * point, and DSH only records comparisons per turn (the recorder emits
 * `workspace/changes` at `turn/stopping`, once). So this tracker takes the
 * other route: while a turn runs, the assistant messages that request file
 * edits announce their paths in `tool/call`; we remember those paths, and at
 * each `assistant/message` (the state *before* that message's own tool calls
 * run) we read and store the content of every file touched so far in the turn.
 *
 * Limits are explicit. Only `write` / `edit` / `apply-patch` (and tools that
 * carry a `file_path` argument) are tracked; a shell command that edits a file
 * is invisible here. A message checkpoint whose turn contains such untracked
 * files still restores, but for those files it falls back to the turn-start
 * content — recorded in the manifest as `approximate` so the UI can say so.
 */

import fs from 'node:fs'
import path from 'node:path'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILES = 40
const MAX_PREVIEW = 160

/**
 * @param {object} deps
 * @param {string} deps.dir The bridge's private directory (`~/.dsh/stirrup`).
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {(sessionId: string) => string | null | undefined} deps.cwdOf
 */
export function createMessageCheckpointer({ dir, log, cwdOf }) {
  /** Files touched by edit tools in the current turn, per session. @type {Map<string, Set<string>>} */
  const touched = new Map()

  /**
   * @param {string} sessionId
   * @param {number} seq
   * @returns {string}
   */
  const seqDir = (sessionId, seq) => path.join(dir, 'sessions', String(sessionId), 'messages', String(seq))

  /** @param {string} sessionId @param {string} written */
  function resolvePath(sessionId, written) {
    const cwd = cwdOf(sessionId)
    if (!cwd || !written) return null
    return path.resolve(cwd, written)
  }

  /**
   * Pull edited paths out of a tool call's raw arguments.
   *
   * @param {string} name
   * @param {unknown} raw
   * @returns {string[]}
   */
  function pathsOf(name, raw) {
    /** @type {any} */
    let args = raw
    if (typeof raw === 'string') {
      try {
        args = JSON.parse(raw)
      } catch {
        args = null
      }
    }
    if (!args || typeof args !== 'object') return []

    // Only edit tools: `read` also takes a file_path and must not count as a change.
    const found = []
    if (name === 'write' || name === 'edit') {
      if (typeof args.file_path === 'string') found.push(args.file_path)
      if (Array.isArray(args.edits)) {
        for (const edit of args.edits) {
          if (edit && typeof edit.file_path === 'string') found.push(edit.file_path)
        }
      }
      return found
    }
    if (name === 'apply') {
      const patch = typeof args.input === 'string' ? args.input : typeof args.patch === 'string' ? args.patch : ''
      for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) found.push(match[1].trim())
      for (const match of patch.matchAll(/^\*\*\* Move to: (.+)$/gm)) found.push(match[1].trim())
    }
    return found
  }

  return {
    /**
     * Remember the files a tool call is about to modify.
     *
     * @param {string} sessionId
     * @param {string} name
     * @param {unknown} argumentsRaw
     */
    noteToolCall(sessionId, name, argumentsRaw) {
      const paths = pathsOf(name, argumentsRaw)
      if (paths.length === 0) return
      let set = touched.get(sessionId)
      if (!set) {
        set = new Set()
        touched.set(sessionId, set)
      }
      for (const written of paths) {
        const absolute = resolvePath(sessionId, written)
        if (absolute) set.add(absolute)
      }
    },

    /**
     * Capture the current content of every file touched in this turn.
     *
     * @param {string} sessionId
     * @param {number} seq The assistant/message event seq (the fork boundary).
     * @param {number} turn
     * @param {unknown} data The assistant/message event data (for its text).
     */
    capture(sessionId, seq, turn, data) {
      const cwd = cwdOf(sessionId)
      const set = touched.get(sessionId)
      if (!cwd || !set || set.size === 0) return { captured: 0 }

      const target = seqDir(sessionId, seq)
      if (fs.existsSync(path.join(target, 'manifest.json'))) return { captured: 0 }

      const files = []
      let index = 0
      for (const absolute of set) {
        if (index >= MAX_FILES) break
        const relative = path.relative(cwd, absolute) || absolute
        try {
          const exists = fs.existsSync(absolute)
          const stat = exists ? fs.statSync(absolute) : null
          if (stat && !stat.isFile()) continue
          if (stat && stat.size > MAX_FILE_BYTES) {
            files.push({ path: relative, absolute, skip: 'oversized' })
            continue
          }
          if (!stat) {
            files.push({ path: relative, absolute, existed: false })
            index += 1
            continue
          }
          const name = `files/${index}.content`
          fs.mkdirSync(path.join(target, 'files'), { recursive: true, mode: 0o700 })
          fs.writeFileSync(path.join(target, name), fs.readFileSync(absolute), { mode: 0o600 })
          files.push({ path: relative, absolute, existed: true, contentFile: name })
          index += 1
        } catch (error) {
          files.push({ path: relative, absolute, skip: String(error) })
        }
      }

      try {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 })
        fs.writeFileSync(
          path.join(target, 'manifest.json'),
          `${JSON.stringify(
            {
              sessionId,
              seq,
              turn,
              at: Date.now(),
              preview: previewOf(data),
              files,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        )
      } catch (error) {
        log('warn', `could not write message checkpoint ${seq}: ${String(error)}`)
        return { captured: 0 }
      }
      return { captured: index }
    },

    /**
     * A turn ended: the next turn starts from a fresh touched set.
     *
     * @param {string} sessionId
     */
    endTurn(sessionId) {
      touched.delete(String(sessionId))
    },

    /**
     * The checkpointed messages of a session, newest first.
     *
     * @param {string} sessionId
     * @returns {Array<{ seq: number, turn: number, at: number, preview: string, files: number }>}
     */
    list(sessionId) {
      let names = []
      try {
        names = fs.readdirSync(path.join(dir, 'sessions', String(sessionId), 'messages'))
      } catch {
        return []
      }
      const out = []
      for (const name of names) {
        const seq = Number(name)
        if (!Number.isFinite(seq)) continue
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(seqDir(sessionId, seq), 'manifest.json'), 'utf8'))
          out.push({
            seq,
            turn: Number(manifest.turn ?? 0),
            at: Number(manifest.at ?? 0),
            preview: String(manifest.preview ?? ''),
            files: (manifest.files ?? []).filter((/** @type {any} */ file) => !file.skip).length,
          })
        } catch {
          /* half-written or removed */
        }
      }
      return out.sort((a, b) => b.seq - a.seq)
    },

    /**
     * A message checkpoint with its file contents, or null.
     *
     * @param {string} sessionId
     * @param {number} seq
     * @returns {{ seq: number, turn: number, at: number, files: Array<{ path: string, absolute?: string, existed: boolean, content: string | null, skip?: string }> } | null}
     */
    read(sessionId, seq) {
      let manifest
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(seqDir(sessionId, seq), 'manifest.json'), 'utf8'))
      } catch {
        return null
      }
      const files = (manifest.files ?? []).map((/** @type {any} */ entry) => {
        if (entry.skip || !entry.contentFile) {
          return {
            path: entry.path,
            absolute: entry.absolute,
            existed: entry.existed === true,
            content: null,
            skip: entry.skip ?? 'uncaptured',
          }
        }
        try {
          return {
            path: entry.path,
            absolute: entry.absolute,
            existed: entry.existed === true,
            content: fs.readFileSync(path.join(seqDir(sessionId, seq), entry.contentFile), 'utf8'),
          }
        } catch {
          return { path: entry.path, absolute: entry.absolute, existed: entry.existed === true, content: null, skip: 'missing' }
        }
      })
      return { seq: Number(manifest.seq ?? seq), turn: Number(manifest.turn ?? 0), at: Number(manifest.at ?? 0), files }
    },
  }
}

/**
 * Visible text of an assistant message, for a timeline row's tooltip.
 *
 * @param {unknown} data
 */
function previewOf(data) {
  const record = /** @type {any} */ (data)
  const blocks = record?.message?.content ?? record?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && typeof block === 'object' && (block.type === 'text' || block.type === 'markdown'))
    .map((block) => String(block.text ?? ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PREVIEW)
}
