import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A fake Cordis host: enough surface to drive the bridge without a real DSH.
 * Deliberately structural — if the bridge starts depending on more of `ctx`,
 * these tests will fail loudly, which is the point.
 */
function createFakeHost() {
  /** @type {Map<string, Array<(...args: any[]) => any>>} */
  const listeners = new Map()
  const cleanups = []
  const calls = { create: [], resume: [], followup: [], cancel: [] }
  /** @type {Map<string, any>} */
  const agents = new Map()

  function makeAgent(sessionId) {
    const agent = {
      session: { id: sessionId },
      followup(message) {
        calls.followup.push({ sessionId, message })
      },
      cancel(cause, options) {
        calls.cancel.push({ sessionId, cause, options })
      },
      whenIdle: async () => {},
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }),
        select: () => {},
      },
    }
    agents.set(sessionId, agent)
    return agent
  }

  const ctx = {
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    agents: {
      async create(options) {
        calls.create.push(options)
        return { agent: makeAgent(String(options.sessionId)) }
      },
      async resume(options) {
        calls.resume.push(options)
        return { agent: makeAgent(String(options.resumeSessionId)) }
      },
    },
  }

  return {
    ctx,
    calls,
    agents,
    disposers: cleanups,
    async emit(event, ...args) {
      const results = []
      for (const listener of listeners.get(event) ?? []) results.push(await listener(...args))
      return results
    },
  }
}

async function startBridge(host, config = {}) {
  const socketPath = path.join(os.tmpdir(), `stirrup-session-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`)
  apply(host.ctx, { socketPath, logLevel: 'error', ...config })
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !fs.existsSync(socketPath)) await wait(20)
  return {
    socketPath,
    dispose: () => host.disposers.forEach((fn) => fn()),
  }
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

  send(frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`)
  }

  request(id, method, params) {
    this.send({ jsonrpc: '2.0', id, method, params })
    return this.waitFor((message) => message.id === id)
  }

  async handshake() {
    return this.request(1, 'initialize', {
      clientInfo: { name: 'session-test', version: '0.0.0' },
      protocolVersion: 1,
      workspace: { rootUri: 'file:///tmp/proj' },
    })
  }

  close() {
    this.socket.destroy()
  }
}

test('session/create builds an agent with cwd and the resolved model route', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    const init = await client.handshake()
    assert.equal(init.result.capabilities.sessions, true)
    assert.equal(init.result.capabilities.cancel, true)

    const created = await client.request(2, 'session/create', {
      cwd: '/tmp/proj',
      model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    })
    const sessionId = created.result.sessionId
    assert.equal(typeof sessionId, 'string')

    assert.equal(host.calls.create.length, 1)
    assert.equal(host.calls.create[0].meta.cwd, '/tmp/proj')
    assert.equal(host.calls.create[0].agentOptions.provider, 'deepseek-official')
    assert.equal(host.calls.create[0].agentOptions.model, 'deepseek-v4-pro')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('session/create fails with a useful message when no model route exists', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host) // no provider/model config
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: '/tmp/proj' })
    assert.ok(created.error, 'must fail without a model route')
    assert.match(created.error.message, /model route/i)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('session/prompt queues content and session/cancel stops the turn', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: '/tmp/proj' })
    const sessionId = created.result.sessionId

    const prompted = await client.request(3, 'session/prompt', {
      sessionId,
      content: [{ type: 'text', text: '为什么测试挂了？' }],
    })
    assert.equal(typeof prompted.result.messageId, 'string')
    assert.equal(host.calls.followup.length, 1)
    assert.deepEqual(host.calls.followup[0].message.content, [{ type: 'text', text: '为什么测试挂了？' }])
    assert.deepEqual(host.calls.followup[0].message.source, { kind: 'user' })

    const cancelled = await client.request(4, 'session/cancel', { sessionId })
    assert.deepEqual(cancelled.result, {})
    assert.deepEqual(host.calls.cancel[0].cause, { kind: 'user' })
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('session/prompt on an unknown session is refused instead of creating one', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const prompted = await client.request(2, 'session/prompt', {
      sessionId: 'not-a-session',
      content: [{ type: 'text', text: 'hi' }],
    })
    assert.ok(prompted.error)
    assert.match(prompted.error.message, /Unknown session/)
    assert.equal(host.calls.create.length, 0)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('owned sessions stream session/event and agent/status; foreign sessions do not leak', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', {
      cwd: '/tmp/proj',
      model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    })
    const sessionId = created.result.sessionId

    await host.emit('session/event', { id: sessionId }, { seq: 7, type: 'assistant/message', data: { text: 'hello' } })
    const event = await client.waitFor((message) => message.method === 'session/event')
    assert.deepEqual(event.params, {
      sessionId,
      seq: 7,
      type: 'assistant/message',
      data: { text: 'hello' },
    })

    await host.emit('agent/status', { agent: { session: { id: sessionId } }, status: 'running' })
    const status = await client.waitFor((message) => message.method === 'agent/status')
    assert.deepEqual(status.params, { sessionId, status: 'running' })

    const before = client.messages.length
    await host.emit('session/event', { id: 'desktop-owned-session' }, { seq: 1, type: 'assistant/message', data: {} })
    await wait(60)
    assert.equal(client.messages.length, before, 'foreign session events must not be forwarded')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('agent/pre-step appends one context message per changed snapshot, and only for owned sessions', async () => {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', {
      cwd: '/tmp/proj',
      model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    })
    const sessionId = created.result.sessionId

    // Editor pushes a snapshot as a notification.
    client.send({
      jsonrpc: '2.0',
      method: 'context/update',
      params: {
        activeFile: { path: '/tmp/proj/a.ts', languageId: 'typescript', selection: [[4, 6]] },
        diagnostics: [{ path: '/tmp/proj/a.ts', line: 4, severity: 'error', message: 'TS2322' }],
        updatedAt: 1,
      },
    })
    await wait(60)

    const next = async () => ({ kind: 'enter', messages: [{ id: 'u1' }] })
    const [first] = await host.emit('agent/pre-step', { agent: { session: { id: sessionId } } }, next)
    assert.equal(first.kind, 'enter')
    assert.equal(first.messages.length, 2, 'one message appended')
    const appended = first.messages[1]
    assert.equal(appended.source.kind, 'stirrup-editor-context')
    assert.equal(appended.source.form, 'snapshot')
    assert.match(appended.content[0].text, /active file: \/tmp\/proj\/a\.ts/)

    // Unchanged snapshot: no second injection.
    const [second] = await host.emit('agent/pre-step', { agent: { session: { id: sessionId } } }, next)
    assert.equal(second.messages.length, 1, 'unchanged snapshot must not be re-injected')

    // Foreign session: never injected.
    const [foreign] = await host.emit('agent/pre-step', { agent: { session: { id: 'desktop-session' } } }, next)
    assert.equal(foreign.messages.length, 1)

    // Unidentifiable session: fail closed.
    const [anonymous] = await host.emit('agent/pre-step', {}, next)
    assert.equal(anonymous.messages.length, 1)
  } finally {
    client.close()
    bridge.dispose()
  }
})
