// @ts-check
/**
 * Per-turn file snapshots.
 *
 * DSH forks a *conversation*, not a workspace: rolling the code back to turn N
 * is our own problem. The recorder only offers comparisons for a live session
 * and forgets them when the process ends, so each turn's changed files are
 * captured while the turn is still fresh:
 *
 *   ~/.dsh/stirrup/sessions/<session>/turns/<turn>/manifest.json
 *   ~/.dsh/stirrup/sessions/<session>/turns/<turn>/files/<n>.before
 *   ~/.dsh/stirrup/sessions/<session>/turns/<turn>/files/<n>.after
 *
 * Only text files within the size cap are captured; a binary or oversized file
 * is recorded in the manifest as uncapturable so a restore can refuse instead
 * of silently skipping it.
 */

import fs from 'node:fs'
import path from 'node:path'

/** Same ceiling the recorder uses; bigger files are not snapshotted. */
const MAX_FILE_BYTES = 2 * 1024 * 1024
/** A turn touching more files than this is captured only up to the cap. */
const MAX_FILES = 60

/**
 * @param {object} deps
 * @param {string} deps.dir The bridge's private directory (`~/.dsh/stirrup`).
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {{ summary: (args: any) => any, diff: (args: any) => Promise<any> }} deps.review
 */
export function createSnapshotStore({ dir, log, review }) {
  /** @param {string} sessionId @param {number} turn */
  const turnDir = (sessionId, turn) => path.join(dir, 'sessions', sessionId, 'turns', String(turn))

  return {
    /**
     * Capture one turn's changed files. Safe to call more than once: a turn that
     * was already captured is left alone.
     *
     * @param {string} sessionId
     * @param {number} turn
     * @param {number} [turnEndSeq] The `turn/end` event seq, used as the fork boundary.
     * @returns {Promise<{ captured: number, skipped: number }>}
     */
    async capture(sessionId, turn, turnEndSeq) {
      const manifestPath = path.join(turnDir(sessionId, turn), 'manifest.json')
      if (fs.existsSync(manifestPath)) return { captured: 0, skipped: 0 }

      let summary
      try {
        summary = review.summary({ sessionId, turn })
      } catch (error) {
        log('warn', `no snapshot for turn ${turn}: ${String(error)}`)
        return { captured: 0, skipped: 0 }
      }

      const entries = []
      let skipped = 0
      let index = 0

      for (const file of summary.files ?? []) {
        if (index >= MAX_FILES) {
          skipped += 1
          continue
        }
        let diff
        try {
          diff = await review.diff({ sessionId, turn, path: file.path })
        } catch (error) {
          entries.push({ path: file.path, display: file.display, error: String(error) })
          skipped += 1
          continue
        }

        if (diff.kind !== 'text' || diff.exact !== true) {
          entries.push({ path: file.path, display: file.display, skip: diff.kind ?? 'unverified' })
          skipped += 1
          continue
        }

        const before = diff.baseline
        const after = diff.current
        if ((before?.length ?? 0) > MAX_FILE_BYTES || (after?.length ?? 0) > MAX_FILE_BYTES) {
          entries.push({ path: file.path, display: file.display, skip: 'oversized' })
          skipped += 1
          continue
        }

        try {
          fs.mkdirSync(path.join(turnDir(sessionId, turn), 'files'), { recursive: true, mode: 0o700 })
          const beforeName = `files/${index}.before`
          const afterName = `files/${index}.after`
          fs.writeFileSync(path.join(turnDir(sessionId, turn), beforeName), before ?? '', { mode: 0o600 })
          fs.writeFileSync(path.join(turnDir(sessionId, turn), afterName), after ?? '', { mode: 0o600 })
          entries.push({
            path: file.path,
            display: file.display,
            absolute: diff.absolute,
            before: diff.before === true,
            after: diff.after === true,
            beforeFile: beforeName,
            afterFile: afterName,
          })
          index += 1
        } catch (error) {
          entries.push({ path: file.path, display: file.display, error: String(error) })
          skipped += 1
        }
      }

      try {
        fs.mkdirSync(turnDir(sessionId, turn), { recursive: true, mode: 0o700 })
        fs.writeFileSync(
          manifestPath,
          `${JSON.stringify(
            { sessionId, turn, turnEndSeq, capturedAt: Date.now(), cwd: summary.cwd, files: entries },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        )
      } catch (error) {
        log('warn', `could not write snapshot manifest: ${String(error)}`)
        return { captured: 0, skipped }
      }

      return { captured: index, skipped }
    },

    /**
     * The raw manifest of one turn, or null when it was never captured.
     *
     * @param {string} sessionId
     * @param {number} turn
     */
    readManifest(sessionId, turn) {
      try {
        return JSON.parse(fs.readFileSync(path.join(turnDir(sessionId, turn), 'manifest.json'), 'utf8'))
      } catch {
        return null
      }
    },

    /**
     * Turns that have a snapshot, newest first.
     *
     * @param {string} sessionId
     */
    list(sessionId) {
      try {
        return fs
          .readdirSync(path.join(dir, 'sessions', sessionId, 'turns'))
          .map(Number)
          .filter((turn) => Number.isFinite(turn))
          .sort((a, b) => b - a)
      } catch {
        return []
      }
    },

    /**
     * The turn-start content of every captured file in one turn.
     *
     * @param {string} sessionId
     * @param {number} turn
     * @returns {{ turn: number, files: Array<{ path: string, absolute?: string, exists: boolean, content: string | null, skip?: string }> } | null}
     */
    readBefore(sessionId, turn) {
      let manifest
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(turnDir(sessionId, turn), 'manifest.json'), 'utf8'))
      } catch {
        return null
      }

      const files = (manifest.files ?? []).map((/** @type {any} */ entry) => {
        if (entry.skip || entry.error || !entry.beforeFile) {
          return { path: entry.path, exists: entry.before === true, content: null, skip: entry.skip ?? 'uncaptured' }
        }
        try {
          return {
            path: entry.path,
            absolute: entry.absolute,
            exists: entry.before === true,
            content: fs.readFileSync(path.join(turnDir(sessionId, turn), entry.beforeFile), 'utf8'),
          }
        } catch {
          return { path: entry.path, exists: entry.before === true, content: null, skip: 'missing-snapshot' }
        }
      })

      return { turn: Number(manifest.turn ?? turn), files }
    },
  }
}
