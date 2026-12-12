// @ts-check
/**
 * Approval broker.
 *
 * The seam (`@deepseek-ai/dsh-user-approval`) declares `approval/request` as a
 * waterfall with **agent-scoped dispatch**: a listener registered on one agent's
 * scoped context only ever sees that agent's requests. We therefore install one
 * answerer per session we create — this bridge can never swallow a Desktop
 * session's approval, by construction rather than by filtering.
 *
 * Delegation rules (all fail *toward* Desktop, never toward silence):
 *   - no editor connected            → `next()` (Desktop answers)
 *   - request belongs to another agent → `next()`
 *   - user never answers (timeout)   → `next()`
 *   - anything throws                → `next()`
 */

/** @typedef {'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'} ApprovalOutcome */

const DEFAULT_TIMEOUT_MS = 300_000

/**
 * @param {object} deps
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {(message: unknown) => void} deps.broadcast
 * @param {() => number} deps.clientCount
 * @param {number} [deps.timeoutMs]
 */
export function createApprovalBroker({ log, broadcast, clientCount, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  /** @type {Map<string, (outcome: ApprovalOutcome | null) => void>} */
  const pending = new Map()
  let sequence = 0

  /**
   * Builds the answerer for one session. Register it on that agent's scoped
   * context (inside `agents.create`/`resume` `setup`), never on the root ctx.
   *
   * @param {string} sessionId
   * @param {AbortSignal | undefined} [lifetime]
   * @returns {(req: any, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>}
   */
  function createAnswerer(sessionId, lifetime) {
    return async function answerer(req, next) {
      /** @type {ApprovalOutcome} */
      let fallback
      try {
        // Scoped dispatch already filters; verify again because a wrong answer
        // here would grant a Desktop session's permission.
        const owning = req?.agent?.session?.id
        if (owning !== undefined && String(owning) !== sessionId) return next()
        if (lifetime?.aborted) return 'cancelled'
        if (clientCount() === 0) return next()
        if (req?.signal?.aborted) return 'cancelled'

        sequence += 1
        const requestId = `apr-${Date.now()}-${sequence}`

        const decision = new Promise((resolve) => {
          const timer = setTimeout(() => {
            pending.delete(requestId)
            log('warn', `approval ${requestId} (${req?.toolName ?? 'tool'}) timed out; delegating`)
            resolve(null)
          }, timeoutMs)

          pending.set(requestId, (outcome) => {
            clearTimeout(timer)
            pending.delete(requestId)
            resolve(outcome)
          })
        })

        broadcast({
          jsonrpc: '2.0',
          method: 'approval/request',
          params: {
            requestId,
            sessionId,
            toolName: String(req?.toolName ?? 'tool'),
            ...(req?.callId === undefined ? {} : { callId: String(req.callId) }),
            ...(req?.reason === undefined ? {} : { reason: String(req.reason) }),
            ...(req?.displayReason?.en === undefined ? {} : { displayReason: String(req.displayReason.en) }),
          },
        })

        // A withdrawal by the asker must not leave the panel showing a live card.
        req?.signal?.addEventListener?.(
          'abort',
          () => {
            const settle = pending.get(requestId)
            if (settle) settle('cancelled')
          },
          { once: true },
        )

        const outcome = /** @type {ApprovalOutcome | null} */ (await decision)
        if (outcome === null) return next()
        return outcome
      } catch (error) {
        log('warn', `approval answerer failed, delegating: ${String(error)}`)
        fallback = 'unavailable'
        void fallback
        return next()
      }
    }
  }

  return {
    createAnswerer,

    /**
     * @param {string} requestId
     * @param {ApprovalOutcome} outcome
     * @returns {boolean} whether a pending request matched
     */
    respond(requestId, outcome) {
      const settle = pending.get(requestId)
      if (!settle) return false
      settle(outcome)
      return true
    },

    /** Called when the editor goes away: hand every open question back to Desktop. */
    releaseAll() {
      for (const settle of [...pending.values()]) settle(null)
      pending.clear()
    },

    get pendingCount() {
      return pending.size
    },
  }
}
