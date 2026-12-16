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
 * @param {ReturnType<typeof import('./message-checkpoints.js').createMessageCheckpointer>} [deps.messages]
 * @param {{ adopt: (sessionId: string, handle: any) => void }} deps.sessions
 * @param {() => any} deps.resolveModel
 * @param {(childSessionId: string) => Promise<(agentCtx: any) => Promise<void>>} deps.setupFor Builds the forked session's scoped setup.
 */
export function createCheckpointService({ ctx, log, snapshots, messages, sessions, resolveModel, setupFor }) {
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

  /**
   * Files of one message checkpoint: its own captured content where present,
   * the turn's turn-start content for files the turn changed but the message
   * tracker did not see (e.g. a shell command edited them).
   *
   * @param {string} sessionId
   * @param {number} turn
   * @param {any} message
   * @returns {Array<{ path: string, absolute: string, content: string | null, existed: boolean, skip?: string }>}
   */
  function messageRestorePlan(sessionId, turn, message) {
    /** @type {Map<string, any>} */
    const plan = new Map()
    const turnBefore = snapshots.readBefore(sessionId, turn)
    for (const file of turnBefore?.files ?? []) {
      if (file.absolute && file.content !== null) {
        plan.set(file.path, { path: file.path, absolute: file.absolute, content: file.content, existed: file.exists })
      }
    }
    for (const file of message.files ?? []) {
      if (!file.absolute) continue
      // An exists=false entry is a deletion: restore it by removing the file.
      if (file.content === null && file.existed !== false) continue
      plan.set(file.path, {
        path: file.path,
        absolute: file.absolute,
        content: file.content,
        existed: file.existed === true,
      })
    }
    return [...plan.values()]
  }

  /**
   * Roll files back so they match the given message checkpoint, and all later
   * turns to their turn-start state.
   *
   * @param {string} sessionId
   * @param {number} targetTurn
   * @param {any} message
   */
  function restoreFilesToMessage(sessionId, targetTurn, message) {
    /** @type {Array<{ path: string, action: 'written' | 'deleted' | 'failed', reason?: string }>} */
    const results = []

    // Later turns: same rule as a turn rollback, newest first.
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

    // The target turn: the message's captured content is authoritative; the
    // rest of that turn's files fall back to their turn-start content.
    for (const entry of messageRestorePlan(sessionId, targetTurn, message)) {
      try {
        if (!entry.existed) {
          if (fs.existsSync(entry.absolute)) fs.unlinkSync(entry.absolute)
          results.push({ path: entry.path, action: 'deleted' })
          continue
        }
        if (entry.content === null) {
          results.push({ path: entry.path, action: 'failed', reason: 'no snapshot content' })
          continue
        }
        fs.writeFileSync(entry.absolute, entry.content, 'utf8')
        results.push({ path: entry.path, action: 'written' })
      } catch (error) {
        results.push({ path: entry.path, action: 'failed', reason: String(error) })
      }
    }
    return results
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
      return {
        sessionId: String(sessionId),
        turns: turns(String(sessionId)),
        messages: messages?.list(String(sessionId)) ?? [],
      }
    },

    /**
     * @param {{ sessionId: string, turn: number, seq?: number }} params
     */
    async restore({ sessionId, turn: targetTurn, seq }) {
      const id = String(sessionId)
      let turn = Number(targetTurn)
      const messageSeq = seq === undefined || seq === null ? undefined : Number(seq)
      /** @type {any} */
      let message
      /** @type {number | undefined} */
      let boundary

      if (messageSeq !== undefined) {
        if (!Number.isFinite(messageSeq)) {
          throw Object.assign(new Error('checkpoint/restore seq must be a number'), { code: 'INVALID_PARAMS' })
        }
        message = messages?.read(id, messageSeq)
        if (!message) {
          throw Object.assign(new Error(`message ${messageSeq} has no checkpoint`), { code: 'NO_CHECKPOINT' })
        }
        turn = Number(message.turn) || turn
        boundary = messageSeq
      } else {
        if (!Number.isFinite(turn) || turn < 1) {
          throw Object.assign(new Error('checkpoint/restore requires a positive turn'), { code: 'INVALID_PARAMS' })
        }
        const snapshot = snapshots.readManifest(id, turn)
        if (!snapshot) {
          throw Object.assign(new Error(`turn ${turn} has no checkpoint`), { code: 'NO_CHECKPOINT' })
        }
        boundary = Number(snapshot.turnEndSeq)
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
      const files = message ? restoreFilesToMessage(id, turn, message) : restoreFiles(id, turn)
      log('info', `restored ${id} to ${message ? `message ${messageSeq}` : `the end of turn ${turn}`} as ${childId}`)
      return {
        sessionId: childId,
        inheritedEventCount: inherited,
        files,
        forked: true,
        ...(messageSeq === undefined ? {} : { messageSeq }),
      }
    },
  }
}
