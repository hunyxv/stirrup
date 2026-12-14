// @ts-check
/**
 * Question broker: routes `user-questions/request` from an agent to the editor
 * panel, exactly the way the approval broker routes approvals.
 *
 * The seam is an Agent-scoped Cordis waterfall. Returning an answer claims the
 * request; calling `next()` delegates to the remaining answerers (the Desktop
 * UI). Every path we cannot serve delegates, so the Desktop flow keeps working.
 */

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * @param {object} deps
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {(message: unknown) => void} deps.broadcast
 * @param {() => number} deps.clientCount
 * @param {number} [deps.timeoutMs]
 * @param {(stats: { answerers: number, seen: number, pending: number }) => void} [deps.onChange]
 */
export function createQuestionBroker({ log, broadcast, clientCount, timeoutMs = DEFAULT_TIMEOUT_MS, onChange }) {
  /** @type {Map<string, { finish: (value: any) => void, timer: any, questions: any[] }>} */
  const pending = new Map()
  let sequence = 0

  /** @type {{ answerers: number, seen: number, pending: number }} */
  const stats = { answerers: 0, seen: 0, pending: 0 }
  const publish = () => {
    stats.pending = pending.size
    try {
      onChange?.({ ...stats })
    } catch {
      /* observability must never break questions */
    }
  }

  /**
   * @param {any[]} raw
   * @returns {Array<{ id: string, question: string, detail?: string, header?: string, multiSelect?: boolean, options?: Array<{ label: string, description?: string }> }>}
   */
  function normalizeQuestions(raw) {
    if (!Array.isArray(raw)) return []
    return raw
      .filter((item) => item && typeof item === 'object' && typeof item.question === 'string')
      .slice(0, 10)
      .map((item, index) => ({
        id: String(item.id ?? `q${index}`),
        question: String(item.question),
        ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
        ...(typeof item.header === 'string' ? { header: item.header } : {}),
        ...(item.multiSelect === true ? { multiSelect: true } : {}),
        ...(Array.isArray(item.options)
          ? {
              options: item.options
                .filter((/** @type {any} */ option) => option && typeof option.label === 'string')
                .slice(0, 20)
                .map((/** @type {any} */ option) => ({
                  label: String(option.label),
                  ...(typeof option.description === 'string' ? { description: option.description } : {}),
                })),
            }
          : {}),
      }))
  }

  /**
   * Keep only answers that match the questions we actually asked, so a careless
   * client cannot answer a question it never saw.
   *
   * @param {any[]} questions
   * @param {any} answers
   * @returns {Array<{ id: string, selected: string[], custom?: string }>}
   */
  function sanitizeAnswers(questions, answers) {
    const known = new Set(questions.map((question) => question.id))
    if (!Array.isArray(answers)) return []
    return answers
      .filter((/** @type {any} */ answer) => answer && known.has(String(answer.id)))
      .map((/** @type {any} */ answer) => {
        const question = questions.find((/** @type {any} */ item) => item.id === String(answer.id))
        const labels = new Set((question?.options ?? []).map((/** @type {any} */ option) => option.label))
        const selected = Array.isArray(answer.selected)
          ? answer.selected.map(String).filter((/** @type {string} */ label) => labels.size === 0 || labels.has(label))
          : []
        return {
          id: String(answer.id),
          selected,
          ...(typeof answer.custom === 'string' && answer.custom.trim() !== ''
            ? { custom: answer.custom }
            : {}),
        }
      })
  }

  return {
    /**
     * The Agent-scoped answerer. Call once per live session.
     *
     * @param {string} sessionId
     * @param {{ disposed?: boolean }} [lifetime]
     */
    createAnswerer(sessionId, lifetime) {
      stats.answerers += 1
      publish()

      /** @param {any} request @param {() => any} next */
      return async function answerer(request, next) {
        // Scope-filtered dispatch should already restrict this, but never rely on it.
        const owner = request?.agent?.session?.id
        if (owner !== undefined && String(owner) !== sessionId) return next()
        if (lifetime?.disposed) return next()
        if (clientCount() === 0) return next()

        const questions = normalizeQuestions(request?.questions)
        if (questions.length === 0) return next()

        stats.seen += 1
        publish()

        const requestId = `q${++sequence}-${Date.now().toString(36)}`

        /** @type {any} */
        const result = await new Promise((resolve) => {
          /**
           * Idempotent settlement. The first call resolves the waiting turn and
           * drops the entry, so a late answer can neither double-settle nor
           * re-enter itself through the stored handle.
           *
           * @param {any} value
           */
          const finish = (value) => {
            const entry = pending.get(requestId)
            if (!entry) return
            pending.delete(requestId)
            clearTimeout(entry.timer)
            publish()
            resolve(value)
          }

          const timer = setTimeout(() => {
            log('warn', `question ${requestId} timed out; delegating to the next answerer`)
            finish(null)
          }, timeoutMs)
          // A pending question must not keep the process alive on its own.
          timer.unref?.()

          pending.set(requestId, { finish, timer, questions })
          publish()

          request?.signal?.addEventListener?.('abort', () => finish(null), { once: true })

          broadcast({
            jsonrpc: '2.0',
            method: 'question/ask',
            params: {
              requestId,
              sessionId,
              ...(request?.wait?.callId ? { callId: String(request.wait.callId) } : {}),
              questions,
            },
          })
        })

        // Nobody in the panel answered: let the Desktop UI take it.
        if (result === null) return next()

        broadcast({
          jsonrpc: '2.0',
          method: 'question/resolved',
          params: { requestId, outcome: result.cancelled ? 'cancelled' : 'answered' },
        })

        return { answers: result.answers }
      }
    },

    /**
     * @param {string} requestId
     * @param {Array<{ id: string, selected: string[], custom?: string }>} answers
     * @returns {boolean} whether a pending question claimed the answer
     */
    respond(requestId, answers) {
      const entry = pending.get(requestId)
      if (!entry) return false
      entry.finish({ answers: sanitizeAnswers(entry.questions, answers) })
      return true
    },

    /**
     * The user dismissed the card: answer with an empty batch so the agent
     * continues instead of waiting for a Desktop prompt it will never show.
     *
     * @param {string} requestId
     * @returns {boolean}
     */
    cancel(requestId) {
      const entry = pending.get(requestId)
      if (!entry) return false
      entry.finish({ cancelled: true, answers: [] })
      return true
    },

    /** Fail every pending question so no agent turn hangs on us. */
    releaseAll() {
      for (const requestId of [...pending.keys()]) {
        const entry = pending.get(requestId)
        entry?.finish(null)
      }
      pending.clear()
      publish()
    },

    get pendingCount() {
      return pending.size
    },

    get stats() {
      return { ...stats, pending: pending.size }
    },
  }
}
