// @ts-check
/**
 * Stirrup bridge — the DSH-side half of the protocol.
 *
 * Deliberately **zero-dependency and build-free**: it is installed straight from
 * this repository's subdirectory, so a build step or a runtime dependency would
 * only add install failure modes (and `approvedBuilds` prompts).
 *
 * Everything here uses Node built-ins only.
 */

import { createAdapterRegistry } from './src/adapters/index.js'
import { createApprovalBroker } from './src/approvals.js'
import { createContextStore } from './src/context.js'
import { installContextInjection } from './src/context-inject.js'
import { createDispatcher } from './src/rpc.js'
import { createHistoryStore } from './src/history.js'
import { createQuestionBroker } from './src/questions.js'
import { createCheckpointService } from './src/checkpoint.js'
import { createMessageCheckpointer } from './src/message-checkpoints.js'
import { createSnapshotStore } from './src/snapshots.js'
import { createScopedSetup, readPresets } from './src/sessions.js'
import { createReviewService } from './src/review.js'
import { createReviewStore } from './src/review-store.js'
import { createSessionService } from './src/sessions.js'
import fs from 'node:fs'
import path from 'node:path'

import { startServer, resolvePaths } from './src/transport.js'
import { BRIDGE_VERSION, PROTOCOL_VERSION, SERVER_NAME } from './src/const.js'

export const name = 'stirrup'

/**
 * Cordis requirement: a plugin may not read a service without declaring it.
 * (`cannot get property "agents" without inject` is the failure otherwise.)
 */
export const inject = ['agents']

/**
 * The slice of the Cordis `ctx` this plugin relies on.
 *
 * @typedef {object} HostContext
 * @property {(execute: () => (() => void) | void) => void} effect
 * @property {(event: string, listener: (...args: any[]) => any) => (() => void) | void} on
 * @property {{
 *   create: (options: any) => Promise<any>,
 *   resume: (options: any) => Promise<any>,
 *   createFromData?: (data: any, options: any) => Promise<any>,
 * }} agents
 * @property {(name: string) => any} [get] Optional-service soft lookup.
 */

/**
 * Host plugin entry point.
 *
 * @param {HostContext} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const options = normalizeOptions(config)

  ctx.effect(() => {
    const paths = resolvePaths(options)
    const contextStore = createContextStore({ log: options.log })
    const review = createReviewService({
      ctx,
      log: options.log,
      broadcast: (message) => hub.broadcast(message),
      store: createReviewStore({ dir: paths.dir, log: options.log }),
    })
    const adapters = createAdapterRegistry({
      log: options.log,
      // A probe, not a snapshot: 0.3.0 provides this service after we apply.
      hasWorkspaceChanges: () => Boolean(typeof ctx.get === 'function' ? ctx.get('workspaceChanges') : undefined),
      hasFork: () =>
        Boolean(
          typeof ctx.get === 'function' &&
            ctx.get('sessionQuery')?.observeSession &&
            ctx.agents?.createFromData,
        ),
    })

    // The transport needs the dispatcher; the dispatcher needs sessions; sessions
    // push notifications through the transport. One indirection breaks the cycle.
    /** @type {{ broadcast: (message: unknown) => void, clientCount: () => number }} */
    const hub = { broadcast: () => {}, clientCount: () => 0 }

    const history = createHistoryStore({ dir: paths.dir, log: options.log })
    const snapshots = createSnapshotStore({ dir: paths.dir, log: options.log, review })
    const messageCheckpoints = createMessageCheckpointer({
      dir: paths.dir,
      log: options.log,
      cwdOf: (sessionId) => history.meta(sessionId)?.cwd ?? null,
    })
    /** @param {Record<string, unknown>} state */
    const writeState = (state) => {
      try {
        fs.writeFileSync(path.join(paths.dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      } catch {
        /* diagnostics only */
      }
    }

    const questions = createQuestionBroker({
      log: options.log,
      broadcast: (message) => hub.broadcast(message),
      clientCount: () => hub.clientCount(),
      onChange: (stats) => writeState({ approvals: approvals.stats, questions: stats, sessions: sessions.listOwned(), clients: hub.clientCount() }),
    })

    const approvals = createApprovalBroker({
      log: options.log,
      broadcast: (message) => hub.broadcast(message),
      clientCount: () => hub.clientCount(),
      onChange: (stats) => writeState({ approvals: stats, sessions: sessions.listOwned(), clients: hub.clientCount() }),
    })

    const sessions = createSessionService({
      ctx,
      log: options.log,
      broadcast: (message) => hub.broadcast(message),
      defaultModel: options.defaultModel,
      broker: approvals,
      questions,
      history,
      agentPreset: options.agentPreset,
      onWorkspaceChanges: (sessionId, seq, data) => review.remember(sessionId, seq, data),
      onToolCall: (sessionId, name, argumentsRaw) => messageCheckpoints.noteToolCall(sessionId, name, argumentsRaw),
      onAssistantMessage: (sessionId, seq, turn, data) => {
        messageCheckpoints.capture(sessionId, seq, turn, data)
      },
      // Snapshot the turn's files while the recorder still has the comparison.
      onTurnEnd: (sessionId, turn, seq) => {
        messageCheckpoints.endTurn(sessionId)
        if (turn > 0) {
          void snapshots
            .capture(sessionId, turn, seq)
            .catch((error) => options.log('warn', `snapshot failed: ${String(error)}`))
        }
      },
    })

    const checkpoints = createCheckpointService({
      ctx,
      log: options.log,
      snapshots,
      messages: messageCheckpoints,
      sessions,
      resolveModel: () => sessions.modelRoute(),
      setupFor: async (childSessionId) =>
        createScopedSetup({
          broker: approvals,
          questions,
          sessionId: childSessionId,
          presetId: options.agentPreset,
          presets: readPresets(ctx),
          log: options.log,
        }),
    })

    const dispatcher = createDispatcher({
      log: options.log,
      getContext: () => ctx,
      contextStore,
      sessions,
      approvals,
      review,
      questions,
      history,
      snapshots,
      checkpoints,
      adapters,
    })

    const server = startServer({
      paths,
      dispatch: dispatcher.handleLine,
      log: options.log,
      // Keep the diagnostic file honest about how many editors are attached.
      onClients: (count) =>
        writeState({ approvals: approvals.stats, sessions: sessions.listOwned(), clients: count }),
    })

    hub.broadcast = server.broadcast
    hub.clientCount = server.clientCount
    sessions.start()

    // Publish the running instance immediately: a stale file is worse than none,
    // and `startedAt` proves which build is actually loaded.
    writeState({
      startedAt: new Date().toISOString(),
      approvals: approvals.stats,
      sessions: sessions.listOwned(),
      clients: server.clientCount(),
    })

    const stopInjection = installContextInjection({
      ctx,
      contextStore,
      isOwned: (sessionId) => sessions.isOwned(sessionId),
      log: options.log,
      enabled: options.injectContext,
    })

    const adapter = adapters.current()
    options.log(
      'info',
      `stirrup bridge ${BRIDGE_VERSION} (protocol v${PROTOCOL_VERSION}) ` +
        `adapter=${adapter.id} dsh=${adapters.version ?? 'unknown'} ` +
        `model=${options.defaultModel ? `${options.defaultModel.provider}/${options.defaultModel.model}` : 'unset'} ` +
        `preset=${options.agentPreset ?? 'none'}`,
    )

    return () => {
      stopInjection()
      approvals.releaseAll()
      questions.releaseAll()
      review.reset()
      sessions.dispose()
      server.dispose()
    }
  })
}

/**
 * @param {Record<string, unknown>} config
 */
function normalizeOptions(config) {
  const level = typeof config.logLevel === 'string' ? config.logLevel : 'warn'
  const socketPath = typeof config.socketPath === 'string' ? config.socketPath : undefined

  const provider = typeof config.provider === 'string' ? config.provider : undefined
  const model = typeof config.model === 'string' ? config.model : undefined
  const reasoningEffort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : undefined
  const agentPreset = typeof config.agentPreset === 'string' ? config.agentPreset : 'standard'
  const defaultModel =
    provider && model ? { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } : null

  /** @type {(level: 'info'|'warn'|'error', message: string) => void} */
  const log = (lvl, message) => {
    if (lvl === 'info' && level !== 'info') return
    const line = `[${SERVER_NAME}] ${message}`
    if (lvl === 'error') console.error(line)
    else if (lvl === 'warn') console.warn(line)
    else console.log(line)
  }

  return {
    socketPath,
    logLevel: level,
    defaultModel,
    agentPreset,
    injectContext: config.injectContext !== false,
    log,
  }
}
