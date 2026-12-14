// @ts-check
/**
 * Editor-context injection into the model's steps.
 *
 * Mechanism verified against `@deepseek-ai/dsh-time-context`: it prepends an
 * `agent/pre-step` listener, delegates to the downstream decision, and appends
 * one sourced UserMessage carrying `source: { kind, form: 'snapshot', sections }`.
 *
 * Two deliberate safety choices:
 *  1. never mutate the incoming decision (the message batch arrives frozen);
 *  2. fail closed when the session cannot be identified — this host is shared
 *     with the Desktop GUI, and its sessions must not receive our editor context.
 */

import crypto from 'node:crypto'
import { contextFingerprint, renderEditorContext } from './context.js'

/**
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {ReturnType<typeof import('./context.js').createContextStore>} deps.contextStore
 * @param {(sessionId: string) => boolean} deps.isOwned
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {boolean} [deps.enabled]
 * @returns {() => void}
 */
export function installContextInjection({ ctx, contextStore, isOwned, log, enabled = true }) {
  if (!enabled) return () => {}
  if (typeof ctx?.on !== 'function') return () => {}

  /** @type {string | null} */
  let lastFingerprint = null
  let warned = false

  const listener = async (/** @type {any} */ payload, /** @type {any} */ next) => {
    // Always delegate first: the downstream decision owns admission.
    const decision = typeof next === 'function' ? await next() : undefined

    try {
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

      const sessionId = String(payload?.agent?.session?.id ?? payload?.session?.id ?? '')
      if (!sessionId) {
        if (!warned) {
          warned = true
          log('warn', 'agent/pre-step payload exposes no session id; editor-context injection stays off')
        }
        return decision
      }
      if (!isOwned(sessionId)) return decision

      const snapshot = contextStore.get()
      const text = renderEditorContext(snapshot)
      if (!text) return decision

      // Same snapshot as the last injected one: do not pollute history again.
      const fingerprint = contextFingerprint(snapshot)
      if (fingerprint === lastFingerprint) return decision
      lastFingerprint = fingerprint

      const message = {
        // Every user message needs an identity: `session-data` refuses to fork a
        // prefix that contains an anonymous one ("lacks an identified message").
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: 'stirrup-editor-context',
          form: 'snapshot',
          sections: [{ name: 'editor-context', text }],
        },
      }

      return { ...decision, messages: [...decision.messages, message] }
    } catch (error) {
      if (!warned) {
        warned = true
        log('warn', `editor-context injection disabled after an error: ${String(error)}`)
      }
      return decision
    }
  }

  const disposer = ctx.on('agent/pre-step', listener)
  log('info', 'editor-context injection installed (agent/pre-step)')
  return typeof disposer === 'function' ? disposer : () => {}
}
