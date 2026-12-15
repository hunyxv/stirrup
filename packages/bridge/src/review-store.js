// @ts-check
/**
 * Durable review state.
 *
 * Two things used to live only in memory: the `turn → event seq` map (without
 * which a turn cannot be reviewed at all after a reload) and the per-file
 * decisions. Both are now written under the session's own directory, and read
 * back lazily when a lookup misses.
 *
 *   sessions/<id>/review/turns.json            { "1": 41, ... }
 *   sessions/<id>/review/<turn>/<sha1>.json    one file's working entry
 *
 * The entries hold the turn-end and baseline texts because the recorder that
 * produced the hunks is gone after a restart; that duplicates what the snapshot
 * already stores, but the snapshot is keyed for rollback, not for rendering a
 * diff, and keeping the two independent means a corrupt one cannot break both.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * @param {object} deps
 * @param {string} deps.dir The bridge's private directory (`~/.dsh/stirrup`).
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 */
export function createReviewStore({ dir, log }) {
  /** @param {string} sessionId */
  const root = (sessionId) => path.join(dir, 'sessions', String(sessionId), 'review')
  /** @param {string} sessionId */
  const turnsPath = (sessionId) => path.join(root(sessionId), 'turns.json')

  /**
   * @param {string} sessionId
   * @param {number} turn
   * @param {string} pathKey
   */
  const entryPath = (sessionId, turn, pathKey) =>
    path.join(root(sessionId), String(turn), `${crypto.createHash('sha1').update(pathKey).digest('hex')}.json`)

  return {
    /** @param {string} sessionId @returns {Record<string, number>} */
    readTurns(sessionId) {
      try {
        const parsed = JSON.parse(fs.readFileSync(turnsPath(sessionId), 'utf8'))
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    },

    /** @param {string} sessionId @param {number} turn @param {number} seq */
    writeTurn(sessionId, turn, seq) {
      try {
        fs.mkdirSync(root(sessionId), { recursive: true, mode: 0o700 })
        const turns = this.readTurns(sessionId)
        turns[String(turn)] = Number(seq)
        fs.writeFileSync(turnsPath(sessionId), `${JSON.stringify(turns)}\n`, { mode: 0o600 })
      } catch (error) {
        log('warn', `could not persist review turns for ${sessionId}: ${String(error)}`)
      }
    },

    /** @param {string} sessionId @param {number} turn @param {string} pathKey */
    readEntry(sessionId, turn, pathKey) {
      try {
        return JSON.parse(fs.readFileSync(entryPath(sessionId, turn, pathKey), 'utf8'))
      } catch {
        return null
      }
    },

    /**
     * @param {string} sessionId
     * @param {number} turn
     * @param {string} pathKey
     * @param {any} entry Serializable working entry.
     */
    writeEntry(sessionId, turn, pathKey, entry) {
      try {
        const file = entryPath(sessionId, turn, pathKey)
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fs.writeFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      } catch (error) {
        log('warn', `could not persist review state for ${pathKey}: ${String(error)}`)
      }
    },

    /** @param {string} sessionId */
    forget(sessionId) {
      try {
        fs.rmSync(root(sessionId), { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    },
  }
}
