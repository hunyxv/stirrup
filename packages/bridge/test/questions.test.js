import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fake host that honours the `setup` callback so the agent-scoped question
 * answerer can be exercised exactly as DSH dispatches it.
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


const SESSION = 'q-session'
const QUESTIONS = [
  {
    id: 'approach',
    question: 'Which approach should I take?',
    header: 'Approach',
    options: [
      { label: 'Rewrite', description: 'Start over' },
      { label: 'Patch', description: 'Small change' },
    ],
  },
]

async function withBridge(fn) {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await fn({ host, client })
  } finally {
    client.close()
    bridge.dispose()
  }
}

test('a connected editor receives the question and its answer claims the request', async () => {
  await withBridge(async ({ host, client }) => {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    const pending = host.ask(sessionId, { questions: QUESTIONS }, undefined, 'user-questions/request')
    const ask = await client.waitFor((message) => message.method === 'question/ask')
    assert.equal(ask.params.sessionId, sessionId)
    assert.equal(ask.params.questions[0].id, 'approach')
    assert.equal(ask.params.questions[0].options[1].label, 'Patch')

    const responded = await client.request(7, 'question/respond', {
      requestId: ask.params.requestId,
      answers: [{ id: 'approach', selected: ['Patch'] }],
    })
    assert.equal(responded.result.matched, true)

    const answer = await pending
    assert.equal(answer.delegated, false, 'the editor claimed the question')
    assert.deepEqual(answer.outcome, { answers: [{ id: 'approach', selected: ['Patch'] }] })

    const resolved = await client.waitFor((message) => message.method === 'question/resolved')
    assert.equal(resolved.params.outcome, 'answered')
  })
})

test('with no editor attached the answerer delegates instead of blocking', async () => {
  await withBridge(async ({ host, client }) => {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    client.close()
    await wait(60)

    const answer = await host.ask(sessionId, { questions: QUESTIONS }, 'delegated', 'user-questions/request')
    assert.equal(answer.delegated, true)
    assert.equal(answer.outcome, 'delegated', 'the Desktop answerer would have handled it')
  })
})

test('dismissing the card answers with an empty batch instead of hanging', async () => {
  await withBridge(async ({ host, client }) => {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    const pending = host.ask(sessionId, { questions: QUESTIONS }, undefined, 'user-questions/request')
    const ask = await client.waitFor((message) => message.method === 'question/ask')
    const responded = await client.request(7, 'question/respond', {
      requestId: ask.params.requestId,
      cancelled: true,
    })
    assert.equal(responded.result.matched, true)

    const answer = await pending
    assert.equal(answer.delegated, false)
    // The upstream answer shape carries only `answers`; `cancelled` is internal.
    assert.deepEqual(answer.outcome, { answers: [] })

    const resolved = await client.waitFor((message) => message.method === 'question/resolved')
    assert.equal(resolved.params.outcome, 'cancelled')
  })
})

test('answers naming an unknown question or option are dropped, not forwarded', async () => {
  await withBridge(async ({ host, client }) => {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    const pending = host.ask(sessionId, { questions: QUESTIONS }, undefined, 'user-questions/request')
    const ask = await client.waitFor((message) => message.method === 'question/ask')
    await client.request(7, 'question/respond', {
      requestId: ask.params.requestId,
      answers: [
        { id: 'approach', selected: ['Not an option'] },
        { id: 'ghost', selected: ['Patch'] },
      ],
    })

    const answer = await pending
    assert.deepEqual(answer.outcome, { answers: [{ id: 'approach', selected: [] }] })
  })
})

test('a question for another agent is delegated, never claimed', async () => {
  await withBridge(async ({ host, client }) => {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    const answer = await host.ask(
      sessionId,
      { questions: QUESTIONS, agent: { session: { id: 'some-desktop-session' } } },
      'delegated',
      'user-questions/request',
    )
    assert.equal(answer.delegated, true)
    assert.equal(answer.outcome, 'delegated')
  })
})

test('responding to an unknown request id reports matched=false', async () => {
  await withBridge(async ({ client }) => {
    await client.handshake()
    await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const responded = await client.request(3, 'question/respond', { requestId: 'nope', answers: [] })
    assert.equal(responded.result.matched, false)
  })
})
