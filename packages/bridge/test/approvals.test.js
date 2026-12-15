import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fake host that also honours the `setup` callback, so the agent-scoped
 * approval answerer can be exercised exactly as DSH would dispatch it.
 */
function createFakeHost() {
  /** @type {Map<string, Array<(...args: any[]) => any>>} */
  const rootListeners = new Map()
  /** Agent-scoped listeners, keyed `${sessionId}:${event}` like a real waterfall. */
  /** @type {Map<string, Array<(...args: any[]) => any>>} */
  const scopedListeners = new Map()
  const cleanups = []

  function makeAgent(sessionId) {
    return {
      session: { id: sessionId },
      followup() {},
      cancel() {},
      whenIdle: async () => {},
      model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
    }
  }

  const ctx = {
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    on(event, listener) {
      const list = rootListeners.get(event) ?? []
      list.push(listener)
      rootListeners.set(event, list)
      return () => {}
    },
    agents: {
      async create(options) {
        const sessionId = String(options.sessionId)
        const agent = makeAgent(sessionId)
        if (typeof options.setup === 'function') {
          options.setup(
            {
              on(event, listener, _options) {
                const key = `${sessionId}:${event}`
                const list = scopedListeners.get(key) ?? []
                list.push(listener)
                scopedListeners.set(key, list)
                return () => {}
              },
            },
            agent,
          )
        }
        return { agent }
      },
      async resume(options) {
        const sessionId = String(options.resumeSessionId)
        const agent = makeAgent(sessionId)
        if (typeof options.setup === 'function') {
          options.setup({ on(event, listener, _options) {
            const key = `${sessionId}:${event}`
            const list = scopedListeners.get(key) ?? []
            list.push(listener)
            scopedListeners.set(key, list)
            return () => {}
          } }, agent)
        }
        return { agent }
      },
    },
  }

  return {
    ctx,
    disposers: cleanups,
    /**
     * Dispatch through the agent-scoped waterfall, like DSH does: each listener
     * either claims the request or calls next() to hand it to the following one.
     */
    async ask(sessionId, req, nextOutcome = 'unavailable', event = 'approval/request') {
      const listeners = scopedListeners.get(`${sessionId}:${event}`) ?? []
      assert.ok(listeners.length > 0, `no scoped ${event} answerer for ${sessionId}`)
      let delegated = false

      const run = async (/** @type {number} */ index) => {
        if (index >= listeners.length) {
          delegated = true
          return nextOutcome
        }
        return listeners[index](req, () => run(index + 1))
      }

      const outcome = await run(0)
      return { outcome, delegated }
    },
  }
}

async function startBridge(host) {
  const socketPath = path.join(
    os.tmpdir(),
    `stirrup-approval-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`,
  )
  apply(host.ctx, { socketPath, logLevel: 'error' })
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !fs.existsSync(socketPath)) await wait(20)
  return { socketPath, dispose: () => host.disposers.forEach((fn) => fn()) }
}

class Client {
  constructor(socketPath) {
    this.socket = net.connect(socketPath)
    this.socket.setEncoding('utf8')
    this.buffer = ''
    this.messages = []
    this.socket.on('data', (chunk) => {
      this.buffer += chunk
      let index = this.buffer.indexOf('\n')
      while (index >= 0) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (line) this.messages.push(JSON.parse(line))
        index = this.buffer.indexOf('\n')
      }
    })
  }

  async waitFor(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = this.messages.find(predicate)
      if (found) return found
      await wait(10)
    }
    throw new Error(`no matching message; got ${JSON.stringify(this.messages)}`)
  }

  request(id, method, params) {
    this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return this.waitFor((message) => message.id === id)
  }

  async handshake() {
    return this.request(1, 'initialize', {
      clientInfo: { name: 'approval-test', version: '0.0.0' },
      protocolVersion: 1,
      workspace: { rootUri: 'file:///tmp/proj' },
    })
  }

  close() {
    this.socket.destroy()
  }
}

async function createSession(client) {
  const created = await client.request(2, 'session/create', {
    cwd: '/tmp/proj',
    model: { provider: 'p', model: 'm' },
  })
  return created.result.sessionId
}

test('a connected editor receives the approval and its decision claims the request', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    const init = await client.handshake()
    assert.equal(init.result.capabilities.approvals, true)
    const sessionId = await createSession(client)

    // Start the ask, then answer it from the client side.
    const asked = host.ask(sessionId, {
      agent: { session: { id: sessionId } },
      toolName: 'bash',
      reason: 'run tests',
    })

    const notification = await client.waitFor((message) => message.method === 'approval/request')
    assert.equal(notification.params.toolName, 'bash')
    assert.equal(notification.params.reason, 'run tests')
    assert.equal(notification.params.sessionId, sessionId)

    const answered = await client.request(3, 'approval/respond', {
      requestId: notification.params.requestId,
      outcome: 'allowed-once',
    })
    assert.equal(answered.result.matched, true)

    const { outcome, delegated } = await asked
    assert.equal(outcome, 'allowed-once')
    assert.equal(delegated, false, 'a real decision must not delegate')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('with no editor attached the answerer delegates instead of blocking', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const sessionId = await createSession(client)
    client.close()
    await wait(80) // let the transport drop the socket

    const { outcome, delegated } = await host.ask(sessionId, {
      agent: { session: { id: sessionId } },
      toolName: 'bash',
    })
    assert.equal(delegated, true, 'no client means Desktop must answer')
    assert.equal(outcome, 'unavailable', 'downstream terminal outcome passes through')
  } finally {
    bridge.dispose()
  }
})

test('a request for another agent is delegated, never claimed', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const sessionId = await createSession(client)

    // Same listener, but the request names a different session (Desktop's).
    const { outcome, delegated } = await host.ask(sessionId, {
      agent: { session: { id: 'desktop-owned-session' } },
      toolName: 'bash',
    })
    assert.equal(delegated, true)
    assert.equal(outcome, 'unavailable')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('responding to an unknown request id reports matched=false instead of throwing', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const answered = await client.request(2, 'approval/respond', {
      requestId: 'nope',
      outcome: 'rejected',
    })
    assert.equal(answered.result.matched, false)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('an invalid outcome is refused before it can reach a waiting agent', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const answered = await client.request(2, 'approval/respond', {
      requestId: 'anything',
      outcome: 'sudo-yes',
    })
    assert.equal(answered.error.code, -32602)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('allow-session remembers the tool for this session only', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const sessionId = await createSession(client)

    const first = host.ask(sessionId, { agent: { session: { id: sessionId } }, toolName: 'bash', reason: 'run' })
    const notice = await client.waitFor((message) => message.method === 'approval/request')
    await client.request(3, 'approval/respond', { requestId: notice.params.requestId, outcome: 'allow-session' })
    assert.equal((await first).outcome, 'allowed-once')

    // Same session, same tool: answered without another round-trip.
    const second = host.ask(sessionId, { agent: { session: { id: sessionId } }, toolName: 'bash', reason: 'run again' })
    assert.equal((await second).outcome, 'allowed-once')

    // Same session, different tool: still asks.
    const other = host.ask(sessionId, { agent: { session: { id: sessionId } }, toolName: 'write', reason: 'edit' })
    const asked = await client.waitFor(
      (message) => message.method === 'approval/request' && message.params.toolName === 'write',
    )
    assert.equal(asked.params.toolName, 'write')
    await client.request(4, 'approval/respond', { requestId: asked.params.requestId, outcome: 'rejected' })
    assert.equal((await other).outcome, 'rejected')

    // Another session does not inherit the allowlist. (A fresh id: the helper
    // reuses request id 2, which would return the already-seen response.)
    const otherCreated = await client.request(6, 'session/create', { cwd: '/tmp/proj', model: { provider: 'p', model: 'm' } })
    const otherSession = otherCreated.result.sessionId
    const fresh = host.ask(otherSession, { agent: { session: { id: otherSession } }, toolName: 'bash', reason: 'new session' })
    const askFresh = await client.waitFor(
      (message) => message.method === 'approval/request' && message.params.sessionId === otherSession,
    )
    await client.request(5, 'approval/respond', { requestId: askFresh.params.requestId, outcome: 'allowed-once' })
    assert.equal((await fresh).outcome, 'allowed-once')
  } finally {
    client.close()
    bridge.dispose()
  }
})
