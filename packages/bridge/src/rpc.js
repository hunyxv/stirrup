// @ts-check
/**
 * JSON-RPC 2.0 dispatch for the Stirrup wire protocol.
 *
 * Handshake state is **per connection** (`conn.initialized`), owned by transport.js.
 * Capabilities and the DSH version come from the adapter, never from here.
 */

import { BRIDGE_VERSION, PROTOCOL_VERSION, SERVER_NAME } from './const.js'

export const ERROR_CODES = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  STATE: -32000,
  UNSUPPORTED: -32001,
}

/** Methods that exist in the contract but are not implemented in this milestone. */
/**
 * @typedef {object} ConnectionState
 * @property {boolean} initialized
 */

/**
 * @typedef {object} DispatcherDeps
 * @property {(level: 'info'|'warn'|'error', message: string) => void} log
 * @property {() => unknown} getContext
 * @property {ReturnType<typeof import('./context.js').createContextStore>} contextStore
 * @property {ReturnType<typeof import('./sessions.js').createSessionService>} sessions
 * @property {ReturnType<typeof import('./approvals.js').createApprovalBroker>} approvals
 * @property {ReturnType<typeof import('./review.js').createReviewService>} review
 * @property {ReturnType<typeof import('./questions.js').createQuestionBroker>} questions
 * @property {ReturnType<typeof import('./history.js').createHistoryStore>} history
 * @property {ReturnType<typeof import('./snapshots.js').createSnapshotStore>} snapshots
 * @property {ReturnType<typeof import('./checkpoint.js').createCheckpointService>} checkpoints
 * @property {ReturnType<typeof import('./adapters/index.js').createAdapterRegistry>} adapters
 */

/**
 * @param {DispatcherDeps} deps
 */
export function createDispatcher({
  log,
  getContext,
  contextStore,
  sessions,
  approvals,
  review,
  questions,
  history,
  snapshots,
  checkpoints,
  adapters,
}) {
  /**
   * @param {string} line
   * @param {(message: unknown) => void} reply
   * @param {ConnectionState} conn
   */
  function handleLine(line, reply, conn) {
    /** @type {any} */
    let message
    try {
      message = JSON.parse(line)
    } catch {
      reply(errorResponse(null, ERROR_CODES.PARSE, 'Invalid JSON'))
      return
    }

    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      reply(errorResponse(null, ERROR_CODES.INVALID_REQUEST, 'Expected a JSON object'))
      return
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null
    const method = message.method

    if (typeof method !== 'string') {
      if (hasId) reply(errorResponse(message.id, ERROR_CODES.INVALID_REQUEST, 'Missing method'))
      return
    }

    if (!hasId) {
      handleNotification(method, message.params)
      return
    }

    void handleRequest(message.id, method, message.params, reply, conn).catch((error) => {
      const code = error && typeof error.code === 'string' ? error.code : undefined
      reply(
        errorResponse(
          message.id,
          code === 'INVALID_PARAMS' ? ERROR_CODES.INVALID_PARAMS : ERROR_CODES.INTERNAL,
          error instanceof Error ? error.message : String(error),
          code,
        ),
      )
    })
  }

  /**
   * Notifications carry no reply and never require the handshake: the editor
   * may start streaming context the moment the socket opens.
   *
   * @param {string} method
   * @param {unknown} params
   */
  function handleNotification(method, params) {
    if (method === 'context/update') {
      const accepted = contextStore.update(params)
      if (accepted) {
        const stats = contextStore.stats()
        log('info', `context/update accepted (${stats.diagnostics} diagnostics, ${stats.updates} total)`)
      }
      return
    }
    log('info', `notification ignored: ${method}`)
  }

  /**
   * @param {any} id
   * @param {string} method
   * @param {any} params
   * @param {(message: unknown) => void} reply
   * @param {ConnectionState} conn
   * @returns {Promise<void>}
   */
  async function handleRequest(id, method, params, reply, conn) {
    if (method === 'initialize') {
      if (!params || typeof params !== 'object' || !params.clientInfo || typeof params.workspace?.rootUri !== 'string') {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'initialize requires clientInfo and workspace.rootUri'))
        return
      }
      conn.initialized = true
      const clientProtocol = Number(params.protocolVersion)
      const adapter = adapters.current()
      reply(
        resultResponse(id, {
          serverInfo: { name: SERVER_NAME, version: BRIDGE_VERSION },
          protocolVersion: PROTOCOL_VERSION,
          capabilities: adapter.capabilities(),
          dsh: { version: adapter.version },
          adapter: adapter.id,
          warnings:
            Number.isFinite(clientProtocol) && clientProtocol > PROTOCOL_VERSION
              ? ['client speaks a newer protocol than this bridge']
              : [],
        }),
      )
      return
    }

    if (method === 'ping') {
      reply(resultResponse(id, { echo: params?.echo, time: Date.now() }))
      return
    }

    if (!conn.initialized) {
      reply(errorResponse(id, ERROR_CODES.STATE, 'initialize must complete before other requests'))
      return
    }

    if (method === 'context/snapshot') {
      reply(resultResponse(id, { context: contextStore.get() }))
      return
    }

    if (method === 'session/create') {
      // A per-prompt context envelope is accepted as an incremental snapshot.
      if (params?.context) contextStore.update(params.context)
      reply(resultResponse(id, await sessions.create(params)))
      return
    }

    if (method === 'session/resume') {
      reply(resultResponse(id, await sessions.resume(params)))
      return
    }

    if (method === 'session/prompt') {
      if (params?.context) contextStore.update(params.context)
      reply(resultResponse(id, await sessions.prompt(params)))
      return
    }

    if (method === 'session/rename') {
      const sessionId = String(params?.sessionId ?? '')
      const title = String(params?.title ?? '').trim()
      if (!sessionId || !title) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'session/rename requires sessionId and a non-empty title'))
        return
      }
      history.rename(sessionId, title)
      reply(resultResponse(id, {}))
      return
    }

    if (method === 'session/delete') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessionId) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'session/delete requires a sessionId'))
        return
      }
      sessions.drop(sessionId)
      history.remove(sessionId)
      reply(resultResponse(id, {}))
      return
    }

    if (method === 'session/list') {
      const owned = new Set(sessions.listOwned())
      const list = history
        .list(30)
        .map((/** @type {any} */ meta) => ({
          sessionId: String(meta.sessionId),
          title: String(meta.title ?? meta.sessionId.slice(0, 8)),
          cwd: String(meta.cwd ?? ''),
          updatedAt: Number(meta.updatedAt ?? 0),
          turns: Number(meta.turns ?? 0),
          ...(owned.has(String(meta.sessionId)) ? { live: true } : {}),
        }))
      reply(resultResponse(id, { sessions: list }))
      return
    }

    if (method === 'session/history') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessionId) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'session/history requires a sessionId'))
        return
      }
      const from = Math.max(0, Number(params?.cursor ?? 0))
      const pageSize = 200
      const stored = history.read(sessionId, 10_000)
      const events = (stored.events ?? []).slice(from, from + pageSize).map((/** @type {any} */ event) => ({
        sessionId,
        seq: Number(event.seq ?? 0),
        type: String(event.type ?? 'unknown'),
        data: event.data ?? null,
      }))
      const next = from + pageSize
      reply(
        resultResponse(id, {
          events,
          ...(next < (stored.events?.length ?? 0) ? { nextCursor: next } : {}),
        }),
      )
      return
    }

    if (method === 'question/respond') {
      const requestId = String(params?.requestId ?? '')
      if (!requestId) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'question/respond requires a requestId'))
        return
      }
      const matched = params?.cancelled === true
        ? questions.cancel(requestId)
        : questions.respond(requestId, params?.answers ?? [])
      reply(resultResponse(id, { matched }))
      return
    }

    if (method === 'review/summary') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/summary requires a session this bridge owns'))
        return
      }
      reply(resultResponse(id, review.summary({ sessionId, turn: params?.turn })))
      return
    }

    if (method === 'review/diff') {
      const sessionId = String(params?.sessionId ?? '')
      const target = String(params?.path ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/diff requires a session this bridge owns'))
        return
      }
      if (!target) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/diff requires a path'))
        return
      }
      reply(resultResponse(id, await review.diff({ sessionId, turn: params?.turn, path: target })))
      return
    }

    if (method === 'model/list') {
      // The Host exposes no catalogue, and callers own validation (DSH's own
      // contract for `agent.model.select`). So this lists the routes we can
      // name — the session's current one and the deployment default — instead
      // of inventing options the adapter may not support.
      /** @type {Array<{ provider: string, model: string, reasoningEffort?: string, source: string }>} */
      const models = []
      /** @type {Set<string>} */
      const seen = new Set()
      const push = (/** @type {any} */ selection, /** @type {string} */ source) => {
        if (!selection?.provider || !selection?.model) return
        const key = `${selection.provider}/${selection.model}`
        if (seen.has(key)) return
        seen.add(key)
        models.push({
          provider: String(selection.provider),
          model: String(selection.model),
          ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
          source,
        })
      }
      const sessionId = String(params?.sessionId ?? '')
      if (sessionId && sessions.isOwned(sessionId)) {
        push(sessions.modelOf(sessionId), 'session')
      }
      try {
        push(sessions.modelRoute(), 'default')
      } catch {
        /* no default route configured */
      }
      reply(resultResponse(id, { models }))
      return
    }

    if (method === 'session/selectModel') {
      const sessionId = String(params?.sessionId ?? '')
      const model = params?.model
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'session/selectModel requires a session this bridge owns'))
        return
      }
      if (!model?.provider || !model?.model) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'session/selectModel requires provider and model'))
        return
      }
      reply(resultResponse(id, sessions.selectModel(sessionId, model)))
      return
    }

    if (method === 'checkpoint/list') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessionId) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'checkpoint/list requires a sessionId'))
        return
      }
      reply(resultResponse(id, checkpoints.list({ sessionId })))
      return
    }

    if (method === 'checkpoint/restore') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'checkpoint/restore requires a session this bridge owns'))
        return
      }
      reply(
        resultResponse(
          id,
          await checkpoints.restore({
            sessionId,
            turn: Number(params?.turn ?? 0),
            ...(params?.seq === undefined ? {} : { seq: Number(params.seq) }),
          }),
        ),
      )
      return
    }

    if (method === 'review/keepHunk') {
      const sessionId = String(params?.sessionId ?? '')
      const target = String(params?.path ?? '')
      const index = Number(params?.index ?? -1)
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/keepHunk requires a session this bridge owns'))
        return
      }
      if (!target || !Number.isInteger(index) || index < 0) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/keepHunk requires a path and a hunk index'))
        return
      }
      reply(resultResponse(id, await review.keepHunk({ sessionId, turn: params?.turn, path: target, index })))
      return
    }

    if (method === 'review/resolve') {
      const sessionId = String(params?.sessionId ?? '')
      const action = String(params?.action ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/resolve requires a session this bridge owns'))
        return
      }
      if (action !== 'keep-all' && action !== 'revert-all') {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, "review/resolve requires action 'keep-all' or 'revert-all'"))
        return
      }
      reply(resultResponse(id, await review.resolve({ sessionId, turn: params?.turn, action })))
      return
    }

    if (method === 'review/state') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/state requires a session this bridge owns'))
        return
      }
      reply(resultResponse(id, await review.state({ sessionId, turn: params?.turn })))
      return
    }

    if (method === 'review/revertHunk') {
      const sessionId = String(params?.sessionId ?? '')
      const target = String(params?.path ?? '')
      const index = Number(params?.index ?? -1)
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/revertHunk requires a session this bridge owns'))
        return
      }
      if (!target || !Number.isInteger(index) || index < 0) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/revertHunk requires a path and a hunk index'))
        return
      }
      reply(
        resultResponse(
          id,
          await review.revertHunk({
            sessionId,
            turn: params?.turn,
            path: target,
            index,
            expected: params?.expected,
          }),
        ),
      )
      return
    }

    if (method === 'review/reject') {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/reject requires a session this bridge owns'))
        return
      }
      const paths = Array.isArray(params?.paths) ? params.paths.map(String) : []
      if (paths.length === 0) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/reject requires at least one path'))
        return
      }
      reply(
        resultResponse(
          id,
          await review.reject({
            sessionId,
            turn: params?.turn,
            paths,
            expected: params?.expected,
            content: params?.content,
          }),
        ),
      )
      return
    }

    if (method === 'review/accept') {
      // Accepting changes nothing on disk: the edit is already applied. The
      // call exists so a client can record the decision symmetrically.
      const sessionId = String(params?.sessionId ?? '')
      if (!sessions.isOwned(sessionId)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'review/accept requires a session this bridge owns'))
        return
      }
      reply(resultResponse(id, {}))
      return
    }

    if (method === 'approval/respond') {
      const requestId = String(params?.requestId ?? '')
      const outcome = String(params?.outcome ?? '')
      if (!requestId || !['allowed-once', 'rejected', 'cancelled', 'allow-session'].includes(outcome)) {
        reply(errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'approval/respond requires requestId and a known outcome'))
        return
      }
      const matched = approvals.respond(requestId, /** @type {any} */ (outcome))
      reply(resultResponse(id, { matched }))
      return
    }

    if (method === 'session/cancel') {
      reply(resultResponse(id, await sessions.cancel(params)))
      return
    }

    reply(errorResponse(id, ERROR_CODES.METHOD_NOT_FOUND, `Unknown method: ${method}`))
  }

  return { handleLine }
}

/**
 * @param {unknown} id
 * @param {unknown} result
 */
function resultResponse(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

/**
 * @param {unknown} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 */
function errorResponse(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}
