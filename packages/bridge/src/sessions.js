// @ts-check
/**
 * Session service: owns the DSH agents this bridge created and forwards their
 * facts to connected editors.
 *
 * The subscription shapes mirror the shipped SDK server
 * (`@deepseek-ai/dsh-sdk-jsonrpc-server/src/server.ts`), which is the reference
 * implementation for driving agents out-of-process:
 *
 *   ctx.on('session/event', (session, event) => …)
 *   ctx.on('agent/status', ({ agent, status }) => …)
 *   ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })
 *   handle.agent.followup({ content, source })
 */

import crypto from 'node:crypto'

/**
 * @typedef {object} SessionParams
 * @property {string} sessionId
 */

/**
 * @typedef {object} ModelChoice
 * @property {string} provider
 * @property {string} model
 * @property {string} [reasoningEffort]
 */

/**
 * @typedef {object} SessionDeps
 * @property {any} ctx
 * @property {(level: 'info'|'warn'|'error', message: string) => void} log
 * @property {(message: unknown) => void} broadcast
 * @property {ModelChoice | null} defaultModel
 * @property {ReturnType<typeof import('./approvals.js').createApprovalBroker>} [broker]
 * @property {ReturnType<typeof import('./questions.js').createQuestionBroker>} [questions]
 * @property {ReturnType<typeof import('./history.js').createHistoryStore>} [history]
 * @property {string | null} [agentPreset]
 * @property {(sessionId: string, seq: number, data: unknown) => void} [onWorkspaceChanges]
 * @property {(sessionId: string, turn: number, seq: number) => void} [onTurnEnd]
 * @property {(sessionId: string, name: string, argumentsRaw: unknown) => void} [onToolCall]
 * @property {(sessionId: string, seq: number, turn: number, data: unknown) => void} [onAssistantMessage]
 */

/**
 * @param {SessionDeps} deps
 */
export function createSessionService({
  ctx,
  log,
  broadcast,
  defaultModel,
  broker,
  questions,
  history,
  agentPreset = 'standard',
  onWorkspaceChanges,
  onTurnEnd,
  onToolCall,
  onAssistantMessage,
}) {
  /** @type {Map<string, any>} sessionId -> AgentHandle */
  const owned = new Map()
  /** Sessions whose turn is live, so a prompt becomes a steer instead of a queue. */
  const running = new Set()
  /**
   * Accumulated live stream per session, so a client joining (or reconnecting)
   * mid-attempt gets the text so far plus the index to continue from.
   *
   * @type {Map<string, { attemptId: string, turn: number, step: number, nextIndex: number, text: string }>}
   */
  const live = new Map()
  /** @type {Array<() => void>} */
  let disposers = []

  /**
   * @param {string} sessionId
   * @returns {any}
   */
  function requireHandle(sessionId) {
    const handle = owned.get(sessionId)
    if (!handle) throw new Error(`Unknown session: ${sessionId} (create it through session/create first)`)
    return handle
  }

  /**
   * @param {SessionParams & { model?: ModelChoice }} params
   * @returns {any}
   */
  function resolveModel(params) {
    const chosen = params.model ?? defaultModel ?? readHostDefaultModel(ctx)
    if (!chosen || !chosen.provider || !chosen.model) {
      throw new Error(
        'No model route configured. Pass model:{provider,model} to session/create, ' +
          'set provider/model on the stirrup-bridge plugin row, ' +
          'or enable @deepseek-ai/dsh-agent-default-model in the profile.',
      )
    }
    return chosen
  }

  /** @param {string} sessionId */
  function streamState(sessionId) {
    const state = live.get(String(sessionId))
    return state
      ? { attemptId: state.attemptId, turn: state.turn, step: state.step, nextIndex: state.nextIndex, text: state.text }
      : null
  }

  /**
   * Relay one process-local assistant frame as protocol notifications.
   *
   * Only deltas that carry displayable text are forwarded; block markers and
   * tool-call deltas are structural noise for the panel.
   *
   * @param {string} sessionId
   * @param {any} frame
   */
  function forwardStream(sessionId, frame) {
    if (!frame || typeof frame !== 'object') return
    const attemptId = String(frame.attemptId ?? '')
    if (frame.type === 'start') {
      live.set(sessionId, {
        attemptId,
        turn: Number(frame.turn ?? 0),
        step: Number(frame.step ?? 0),
        nextIndex: 0,
        text: '',
      })
      return
    }
    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (!chunk || (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta')) {
        // Structural chunks still advance the index the client must continue from.
        const state = live.get(sessionId)
        if (state && state.attemptId === attemptId) state.nextIndex = Number(frame.index ?? state.nextIndex) + 1
        return
      }
      const text = String(chunk.text ?? '')
      if (!text) return
      let state = live.get(sessionId)
      if (!state || state.attemptId !== attemptId) {
        state = { attemptId, turn: 0, step: 0, nextIndex: 0, text: '' }
        live.set(sessionId, state)
      }
      state.nextIndex = Number(frame.index ?? state.nextIndex) + 1
      if (chunk.type === 'text-delta') state.text += text
      broadcast({
        jsonrpc: '2.0',
        method: 'assistant/delta',
        params: {
          sessionId,
          messageId: String(frame.attemptId),
          index: Number(frame.index ?? 0),
          kind: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
          text,
        },
      })
      return
    }
    if (frame.type === 'end') {
      const state = live.get(sessionId)
      if (state && state.attemptId === attemptId) live.delete(sessionId)
      broadcast({
        jsonrpc: '2.0',
        method: 'assistant/stream-end',
        params: {
          sessionId,
          messageId: String(frame.attemptId),
          outcome: frame.outcome?.kind === 'committed' ? 'committed' : 'abandoned',
        },
      })
    }
  }

  return {
    /** Subscribe to the harness event vocabulary. Call once, before serving. */
    start() {
      if (typeof ctx?.on !== 'function') {
        log('warn', 'host exposes no ctx.on: session events will not be forwarded')
        return () => this.dispose()
      }
      disposers = [
        ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
          const sessionId = String(session?.id)
          if (!owned.has(sessionId)) return
          const seq = Number(event?.seq ?? 0)
          try {
            history?.record(sessionId, seq, String(event?.type ?? ''), event?.data)
          } catch (error) {
            log('warn', `could not record transcript: ${String(error)}`)
          }
          if (event?.type === 'workspace/changes') {
            // The announcement's seq is the key every review lookup needs.
            try {
              onWorkspaceChanges?.(sessionId, seq, event?.data)
            } catch (error) {
              log('warn', `could not record workspace changes: ${String(error)}`)
            }
          }
          if (event?.type === 'turn/end') {
            try {
              onTurnEnd?.(sessionId, Number(/** @type {any} */ (event.data)?.turn ?? 0), seq)
            } catch (error) {
              log('warn', `could not snapshot turn: ${String(error)}`)
            }
          }
          if (event?.type === 'tool/call') {
            try {
              const data = /** @type {any} */ (event.data)
              onToolCall?.(sessionId, String(data?.name ?? ''), data?.arguments)
            } catch (error) {
              log('warn', `could not record tool call: ${String(error)}`)
            }
          }
          if (event?.type === 'assistant/message') {
            try {
              const data = /** @type {any} */ (event.data)
              onAssistantMessage?.(sessionId, seq, Number(data?.turn ?? 0), data)
            } catch (error) {
              log('warn', `could not checkpoint message: ${String(error)}`)
            }
          }
          broadcast({
            jsonrpc: '2.0',
            method: 'session/event',
            params: { sessionId, seq, type: String(event?.type ?? 'unknown'), data: event?.data ?? null },
          })
        }),

        ctx.on('agent/status', (/** @type {any} */ payload) => {
          const sessionId = String(payload?.agent?.session?.id)
          if (!owned.has(sessionId)) return
          if (payload?.status === 'running') running.add(sessionId)
          else running.delete(sessionId)
          broadcast({
            jsonrpc: '2.0',
            method: 'agent/status',
            params: { sessionId, status: payload?.status === 'running' ? 'running' : 'idle' },
          })
        }),

        ctx.on('agent/error', (/** @type {any} */ payload) => {
          const sessionId = String(payload?.agent?.session?.id)
          if (!owned.has(sessionId)) return
          log('error', `session ${sessionId} agent error: ${String(payload?.error ?? 'unknown')}`)
        }),

        ...(typeof ctx.on === 'function'
          ? [
              ctx.on(
                'agent/assistant-stream',
                (/** @type {any} */ payload) => {
                  const sessionId = String(payload?.agent?.session?.id)
                  if (!owned.has(sessionId)) return
                  try {
                    forwardStream(sessionId, payload?.frame)
                  } catch (error) {
                    log('warn', `could not forward stream frame: ${String(error)}`)
                  }
                },
                // Scope-filtered event: without `global` a root listener sees none.
                { global: true },
              ),
            ]
          : []),
      ]
      return () => this.dispose()
    },

    /**
     * @param {any} params
     * @returns {Promise<{ sessionId: string }>}
     */
    async create(params) {
      if (typeof params?.cwd !== 'string' || !params.cwd) {
        throw Object.assign(new Error('session/create requires an absolute cwd'), { code: 'INVALID_PARAMS' })
      }
      const agentOptions = resolveModel(params)
      const sessionId = String(params.sessionId ?? crypto.randomUUID())

      if (owned.has(sessionId)) return { sessionId }

      const handle = await ctx.agents.create({
        sessionId,
        // The Desktop composition keeps model-facing rows (tools, prompt
        // sections) in *presets*, unlike the SDK composition's global layer.
        // Without joining one, a programmatic agent gets no coding tools.
        meta: { cwd: params.cwd, ...(agentPreset ? { agentPreset } : {}) },
        agentOptions,
        setup: createScopedSetup({ broker, questions, sessionId, presetId: agentPreset, presets: readPresets(ctx), log }),
      })

      owned.set(sessionId, handle)
      history?.remember(sessionId, { cwd: params.cwd, createdAt: Date.now() })
      log('info', `session ${sessionId} created at ${params.cwd} (${agentOptions.provider}/${agentOptions.model})`)
      return { sessionId }
    },

    /**
     * @param {any} params
     * @returns {Promise<{ sessionId: string, stream: any }>}
     */
    async resume(params) {
      const sessionId = String(params?.sessionId ?? '')
      if (!sessionId) throw Object.assign(new Error('session/resume requires sessionId'), { code: 'INVALID_PARAMS' })
      if (owned.has(sessionId)) return { sessionId, stream: streamState(sessionId) }

      const handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        ...(defaultModel ? { agentOptions: defaultModel } : {}),
        setup: createScopedSetup({ broker, questions, sessionId, presetId: null, presets: readPresets(ctx), log }),
      })

      owned.set(sessionId, handle)
      // Keep an existing cwd/title; only touch the timestamp of a resumed entry.
      history?.remember(sessionId, {})
      log('info', `session ${sessionId} resumed`)
      return { sessionId, stream: streamState(sessionId) }
    },

    /**
     * The live attempt of a session, or null. Exposed for reconnecting clients.
     *
     * @param {string} sessionId
     */
    streamState(sessionId) {
      return streamState(sessionId)
    },

    /**
     * @param {any} params
     * @returns {Promise<{ messageId: string }>}
     */
    async prompt(params) {
      const sessionId = String(params?.sessionId ?? '')
      const handle = requireHandle(sessionId)

      const content = normalizeContent(params?.content)
      if (content.length === 0) {
        throw Object.assign(new Error('session/prompt requires at least one content block'), { code: 'INVALID_PARAMS' })
      }

      // Images are promoted to durable attachments before any message exists,
      // so a wire caller can never cite a reference it did not upload.
      let messageContent = content
      if (content.some((part) => part.type === 'image')) {
        const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : ctx?.attachments
        if (!attachments || typeof attachments.admitPromptContent !== 'function') {
          throw Object.assign(new Error('this composition cannot admit image attachments'), { code: 'UNSUPPORTED' })
        }
        messageContent = await attachments.admitPromptContent(content)
      }

      const messageId = crypto.randomUUID()
      // A UserMessage needs its identity and role: `followup` takes the finished
      // message (the SDK helper would normally set both), and `session-data`
      // refuses to fork a prefix containing an anonymous user message.
      const message = {
        id: messageId,
        role: 'user',
        content: messageContent,
        source: { kind: 'user' },
      }
      // While a turn is live the prompt joins the next step (steer) — the step
      // boundary is where the agent can still adjust; an idle agent starts a turn.
      if (running.has(sessionId) && typeof handle.agent.steer === 'function') {
        handle.agent.steer(message)
      } else {
        handle.agent.followup(message)
      }
      return { messageId }
    },

    /**
     * @param {any} params
     * @returns {Promise<Record<string, never>>}
     */
    async cancel(params) {
      const sessionId = String(params?.sessionId ?? '')
      const handle = requireHandle(sessionId)
      handle.agent.cancel({ kind: 'user' })
      return {}
    },

    /**
     * @param {string} sessionId
     * @returns {boolean}
     */
    isOwned(sessionId) {
      return owned.has(sessionId)
    },

    listOwned() {
      return [...owned.keys()]
    },

    /**
     * Take ownership of a session that is already attached to an agent (a
     * fork): its events start flowing and the bridge answers its approvals.
     *
     * @param {string} sessionId
     * @param {any} handle
     */
    adopt(sessionId, handle) {
      owned.set(String(sessionId), handle)
      log('info', `session ${sessionId} adopted (fork)`)
      return { sessionId }
    },

    /**
     * The route the live agent is actually using.
     *
     * @param {string} sessionId
     * @returns {any}
     */
    modelOf(sessionId) {
      const handle = owned.get(String(sessionId))
      try {
        return handle?.agent?.model?.current?.()
      } catch {
        return undefined
      }
    },

    /**
     * Switch the live agent's route for future steps.
     *
     * @param {string} sessionId
     * @param {{ provider: string, model: string, reasoningEffort?: string }} selection
     */
    selectModel(sessionId, selection) {
      const handle = owned.get(String(sessionId))
      if (!handle?.agent?.model?.select) {
        throw Object.assign(new Error('this session cannot change its model'), { code: 'NO_MODEL_SELECT' })
      }
      handle.agent.model.select({
        provider: String(selection.provider),
        model: String(selection.model),
        ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      })
      log('info', `session ${sessionId} model → ${selection.provider}/${selection.model}`)
      return {}
    },

    /** The model route a new agent would use right now. @returns {any} */
    modelRoute() {
      return resolveModel(/** @type {any} */ ({}))
    },

    /**
     * Stop owning a session (it was deleted). Cancels a live turn first.
     *
     * @param {string} sessionId
     */
    drop(sessionId) {
      const id = String(sessionId)
      const handle = owned.get(id)
      if (handle) {
        try {
          if (running.has(id)) handle.agent?.cancel?.({ kind: 'user' })
          handle.dispose?.()
        } catch {
          /* best effort */
        }
      }
      owned.delete(id)
      running.delete(id)
      live.delete(id)
    },

    dispose() {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* ignore */
        }
      }
      disposers = []
      owned.clear()
      running.clear()
      live.clear()
    },
  }
}

/**
 * Composes the unpublished agent's scoped world before publication:
 *   1. join the deployment's preset roster, which is where the Desktop keeps
 *      model-facing rows (tools, prompt sections) — recording `meta.agentPreset`
 *      alone only labels the session, it does not compose them;
 *   2. install this session's approval and question answerers on the same
 *      scoped context.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('./approvals.js').createApprovalBroker> | undefined} deps.broker
 * @param {ReturnType<typeof import('./questions.js').createQuestionBroker> | undefined} deps.questions
 * @param {string} deps.sessionId
 * @param {string | null} deps.presetId
 * @param {{ mount: (ctx: any, id?: string) => Promise<unknown> } | undefined} deps.presets
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 */
export function createScopedSetup({ broker, questions, sessionId, presetId, presets, log }) {
  return async (/** @type {any} */ agentCtx) => {
    if (presetId && presets && typeof presets.mount === 'function') {
      try {
        await presets.mount(agentCtx, presetId)
      } catch (error) {
        log('error', `could not join agent preset "${presetId}": ${String(error)}`)
      }
    }
    if (questions && typeof agentCtx?.on === 'function') {
      const answerer = questions.createAnswerer(sessionId)
      // Same ordering rule as approvals: the Desktop answerer registers first,
      // so we must sit ahead of it to answer for our own agent.
      try {
        agentCtx.on('user-questions/request', answerer, { prepend: true })
      } catch {
        agentCtx.on('user-questions/request', answerer)
      }
    }

    if (broker && typeof agentCtx?.on === 'function') {
      const answerer = broker.createAnswerer(sessionId)
      // `prepend` puts this ahead of the Desktop UI answerer, which is registered
      // long before us; without it the app answers first and the editor never
      // sees the question. Delegation is still guaranteed: every path we cannot
      // serve calls next(), so the Desktop answerer keeps working.
      try {
        agentCtx.on('approval/request', answerer, { prepend: true })
      } catch {
        agentCtx.on('approval/request', answerer)
      }
    }
  }
}

/**
 * `ctx.agentPresets` is a Cordis service; soft-look it up so a composition
 * without a roster still works (the SDK/headless profiles have none).
 *
 * @param {any} ctx
 */
export function readPresets(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
    if (service && typeof service.mount === 'function') return service
  } catch {
    /* optional */
  }
  return undefined
}

/**
 * The host's own default route — the same one the Desktop GUI uses for new
 * sessions. Consulted through `ctx.get()` (the documented soft-lookup pattern)
 * so the bridge still works in compositions that do not mount it.
 *
 * @param {any} ctx
 * @returns {ModelChoice | null}
 */
function readHostDefaultModel(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection = typeof service?.currentSelection === 'function' ? service.currentSelection() : undefined
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return selection
    }
  } catch {
    /* optional service: absence is not an error */
  }
  return null
}

/**
 * @param {unknown} input
 * @returns {Array<{ type: string, text?: string, uri?: string, name?: string }>}
 */
function normalizeContent(input) {
  if (!Array.isArray(input)) return []
  /** @type {Array<any>} */
  const out = []
  for (const block of input) {
    if (!block || typeof block !== 'object') continue
    const item = /** @type {any} */ (block)
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      out.push({ type: 'text', text: item.text })
      continue
    }
    if (
      item.type === 'image' &&
      ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mediaType) &&
      typeof item.data === 'string' &&
      item.data.length > 0 &&
      item.data.length <= 16 * 1024 * 1024
    ) {
      out.push({
        type: 'image',
        mediaType: item.mediaType,
        data: item.data,
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
      })
      continue
    }
    if (item.type === 'resource_link' && typeof item.uri === 'string') {
      out.push({ type: 'resource_link', uri: item.uri, ...(typeof item.name === 'string' ? { name: item.name } : {}) })
    }
  }
  return out
}
