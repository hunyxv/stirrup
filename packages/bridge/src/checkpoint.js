// @ts-check
/**
 * Checkpoints: roll a session — and its files — back to the end of an earlier turn.
 *
 * DSH forks a conversation, not a workspace, so a restore has two halves:
 *   1. fork the conversation at that turn's `turn/end` seq (a new session that
 *      inherits the prefix and drops everything after it);
 *   2. roll the files back, newest turn first, by rewriting each turn's
 *      turn-start content. A file recorded as not existing then is deleted.
 *
 * Step 2 walks backwards on purpose: each turn's `before` is the previous
 * turn's `after`, so replaying them newest-first converges on the target state
 * instead of stopping at the first snapshot that differs.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'

/**
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {ReturnType<typeof import('./snapshots.js').createSnapshotStore>} deps.snapshots
 * @param {{ adopt: (sessionId: string, handle: any) => void }} deps.sessions
 * @param {() => any} deps.resolveModel
 * @param {(childSessionId: string) => Promise<(agentCtx: any) => Promise<void>>} deps.setupFor Builds the forked session's scoped setup.
 */
export function createCheckpointService({ ctx, log, snapshots, sessions, resolveModel, setupFor }) {
  /**
   * Everything the fork path needs, or null when this composition cannot fork.
   *
   * @returns {{ query: any } | null}
   */
  function forkSupport() {
    const query = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (!query || typeof query.observeSession !== 'function') return null
    if (typeof ctx?.agents?.createFromData !== 'function') return null
    return { query }
  }

  /** @param {string} sessionId */
  function turns(sessionId) {
    return snapshots.list(sessionId).map((turn) => {
      const snapshot = snapshots.readManifest(sessionId, turn)
      return {
        turn,
        files: (snapshot?.files ?? []).filter((/** @type {any} */ file) => !file.skip && !file.error).length,
        capturedAt: Number(snapshot?.capturedAt ?? 0),
        ...(Number.isFinite(snapshot?.turnEndSeq) ? { turnEndSeq: Number(snapshot.turnEndSeq) } : {}),
      }
    })
  }

  /**
   * Roll the files back to the end of `targetTurn`.
   *
   * @param {string} sessionId
   * @param {number} targetTurn
   */
  function restoreFiles(sessionId, targetTurn) {
    /** @type {Array<{ path: string, action: 'written' | 'deleted' | 'failed', reason?: string }>} */
    const results = []

    for (const turn of snapshots.list(sessionId)) {
      if (turn <= targetTurn) continue
      const snapshot = snapshots.readBefore(sessionId, turn)
      if (!snapshot) continue

      for (const file of snapshot.files) {
        if (file.content === null) {
          results.push({ path: file.path, action: 'failed', reason: file.skip ?? 'no snapshot content' })
          continue
        }
        if (!file.absolute) {
          results.push({ path: file.path, action: 'failed', reason: 'no absolute path recorded' })
          continue
        }
        try {
          if (!file.exists) {
            // The turn created this file: rolling back removes it again.
            if (fs.existsSync(file.absolute)) fs.unlinkSync(file.absolute)
            results.push({ path: file.path, action: 'deleted' })
            continue
          }
          fs.writeFileSync(file.absolute, file.content, 'utf8')
          results.push({ path: file.path, action: 'written' })
        } catch (error) {
          results.push({ path: file.path, action: 'failed', reason: String(error) })
        }
      }
    }

    return results
  }

  return {
    /** @param {{ sessionId: string }} params */
    list({ sessionId }) {
      return { sessionId: String(sessionId), turns: turns(String(sessionId)) }
    },

    /**
     * @param {{ sessionId: string, turn: number }} params
     */
    async restore({ sessionId, turn: targetTurn }) {
      const id = String(sessionId)
      const turn = Number(targetTurn)
      if (!Number.isFinite(turn) || turn < 1) {
        throw Object.assign(new Error('checkpoint/restore requires a positive turn'), { code: 'INVALID_PARAMS' })
      }

      const snapshot = snapshots.readManifest(id, turn)
      if (!snapshot) {
        throw Object.assign(new Error(`turn ${turn} has no checkpoint`), { code: 'NO_CHECKPOINT' })
      }

      const support = forkSupport()
      if (!support) {
        throw Object.assign(
          new Error(
            'This composition cannot fork a session (no sessionQuery/agents.createFromData). ' +
              'Files were left untouched.',
          ),
          { code: 'NO_FORK' },
        )
      }

      const boundary = Number(snapshot.turnEndSeq)
      if (!Number.isFinite(boundary)) {
        throw Object.assign(new Error(`turn ${turn} recorded no fork boundary`), { code: 'NO_BOUNDARY' })
      }

      // 1. Fork first: if the conversation cannot continue from here, changing
      //    files underneath the current session would only confuse it.
      const observed = await support.query.observeSession(id)
      let childId
      let inherited = 0
      try {
        childId = `session-${crypto.randomUUID()}`
        const child = await observed.data.fork(childId, { at: boundary })
        inherited = child?.events?.length ?? 0
        // A missing route is not fatal here: let the composition supply its own
        // default, exactly as a resumed session would.
        let agentOptions
        try {
          agentOptions = resolveModel()
        } catch {
          agentOptions = undefined
        }
        const handle = await ctx.agents.createFromData(child, {
          mode: 'create',
          ...(agentOptions ? { agentOptions } : {}),
          setup: await setupFor(childId),
        })
        sessions.adopt(childId, handle)
      } finally {
        // `observeSession` may hold a projection handle; release it either way.
        try {
          const disposable = observed?.[Symbol.dispose]
          if (typeof disposable === 'function') disposable.call(observed)
          else observed?.dispose?.()
        } catch {
          /* best effort */
        }
      }

      // 2. Then roll the files back, newest turn first.
      const files = restoreFiles(id, turn)
      log('info', `restored ${id} to the end of turn ${turn} as ${childId}`)
      return { sessionId: childId, inheritedEventCount: inherited, files, forked: true }
    },
  }
}
