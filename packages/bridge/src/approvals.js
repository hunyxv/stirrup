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
/** @typedef {'allowed-once' | 'rejected' | 'cancelled' | 'allow-session'} ClientApprovalOutcome */

const DEFAULT_TIMEOUT_MS = 300_000

/**
 * @param {object} deps
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {(message: unknown) => void} deps.broadcast
 * @param {() => number} deps.clientCount
 * @param {number} [deps.timeoutMs]
 * @param {(stats: { answerers: number, seen: number, pending: number, last?: string }) => void} [deps.onChange]
 */
export function createApprovalBroker({ log, broadcast, clientCount, timeoutMs = DEFAULT_TIMEOUT_MS, onChange }) {
  /** @type {Map<string, { settle: (outcome: ApprovalOutcome | null) => void, toolName: string, sessionId: string }>} */
  const pending = new Map()
  /** Tools allowed for the rest of a session ("always allow this tool here"). @type {Map<string, Set<string>>} */
  const sessionAllowed = new Map()
  let sequence = 0
  /** Observability: written to `state.json` so a shell can tell what happened. */
  /** @type {{ answerers: number, seen: number, pending: number, last?: string }} */
  const stats = { answerers: 0, seen: 0, pending: 0 }
  const publish = () => {
    stats.pending = pending.size
    try {
      onChange?.({ ...stats })
    } catch {
      /* observability must never break approvals */
    }
  }

  /**
   * Builds the answerer for one session. Register it on that agent's scoped
   * context (inside `agents.create`/`resume` `setup`), never on the root ctx.
   *
   * @param {string} sessionId
   * @param {AbortSignal | undefined} [lifetime]
   * @returns {(req: any, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>}
   */
  function createAnswerer(sessionId, lifetime) {
    stats.answerers += 1
    publish()

    return async function answerer(req, next) {
      stats.seen += 1
      stats.last = `${req?.toolName ?? 'tool'}:${sessionId.slice(0, 8)}`
      publish()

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
        const toolName = String(req?.toolName ?? 'tool')
        if (sessionAllowed.get(sessionId)?.has(toolName)) {
          stats.last = `${toolName}:allowed-session`
          publish()
          return 'allowed-once'
        }

        sequence += 1
        const requestId = `apr-${Date.now()}-${sequence}`

        const decision = new Promise((resolve) => {
          const timer = setTimeout(() => {
            pending.delete(requestId)
            log('warn', `approval ${requestId} (${req?.toolName ?? 'tool'}) timed out; delegating`)
            resolve(null)
          }, timeoutMs)

          pending.set(requestId, {
            settle: (outcome) => {
              clearTimeout(timer)
              pending.delete(requestId)
              resolve(outcome)
            },
            toolName,
            sessionId,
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
            const entry = pending.get(requestId)
            if (entry) entry.settle('cancelled')
          },
          { once: true },
        )

        const outcome = /** @type {ApprovalOutcome | null} */ (await decision)
        stats.last = `${req?.toolName ?? 'tool'}:${outcome ?? 'delegated'}`
        publish()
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
     * @param {ClientApprovalOutcome} outcome
     * @returns {boolean} whether a pending request matched
     */
    respond(requestId, outcome) {
      const entry = pending.get(requestId)
      if (!entry) return false
      if (outcome === 'allow-session') {
        let allowed = sessionAllowed.get(entry.sessionId)
        if (!allowed) {
          allowed = new Set()
          sessionAllowed.set(entry.sessionId, allowed)
        }
        allowed.add(entry.toolName)
        entry.settle('allowed-once')
      } else {
        entry.settle(outcome)
      }
      return true
    },

    /** Called when the editor goes away: hand every open question back to Desktop. */
    releaseAll() {
      for (const entry of [...pending.values()]) entry.settle(null)
      pending.clear()
    },

    get pendingCount() {
      return pending.size
    },

    get stats() {
      return { ...stats, pending: pending.size }
    },
  }
}
