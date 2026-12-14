import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fake host with root-event emit, for exercising the transcript store through
 * the real `session/event` subscription.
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
    /** Fire a root-scoped event, the way the harness delivers session events. */
    async emit(event, ...args) {
      for (const listener of rootListeners.get(event) ?? []) await listener(...args)
    },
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



async function withBridge(fn) {
  const host = createFakeHost()
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    await fn({ host, client })
  } finally {
    client.close()
    bridge.dispose()
  }
}

const userEvent = (text) => ({
  seq: 5,
  type: 'user/message',
  data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
})

test('the transcript keeps conversation and drops injected context', async () => {
  await withBridge(async ({ host, client }) => {
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    await host.emit('session/event', { id: sessionId }, userEvent('hello there'))
    await host.emit('session/event', { id: sessionId }, {
      seq: 6,
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'runtime noise' }], source: { kind: 'runtime-context' } },
    })
    await host.emit('session/event', { id: sessionId }, {
      seq: 7,
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'text', text: 'sure thing' },
            { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"file_path":"a"}' },
          ],
        },
      },
    })
    await host.emit('session/event', { id: sessionId }, {
      seq: 8,
      type: 'tool/result',
      data: { message: { toolCallId: 'call_1', content: [{ type: 'text', text: 'contents' }], isError: false } },
    })
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'session/title', data: { title: 'Greeting' } })

    const history = await client.request(3, 'session/history', { sessionId })
    const types = history.result.events.map((event) => event.type)
    assert.deepEqual(types, ['user/message', 'assistant/message', 'tool/result', 'session/title'])
    assert.equal(history.result.events[0].data.text, 'hello there', 'injected context never reaches disk')
    assert.equal(history.result.events[1].data.toolCalls[0].name, 'read')
    assert.equal(history.result.events[2].data.text, 'contents')
  })
})

test('session/list surfaces recorded sessions newest first', async () => {
  await withBridge(async ({ host, client }) => {
    const first = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    await host.emit('session/event', { id: first.result.sessionId }, { seq: 4, type: 'session/title', data: { title: 'Older' } })
    await wait(10)
    const second = await client.request(3, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    await host.emit('session/event', { id: second.result.sessionId }, { seq: 4, type: 'session/title', data: { title: 'Newest' } })

    const listed = await client.request(4, 'session/list', {})
    const ids = listed.result.sessions.map((session) => session.sessionId)
    assert.ok(ids.includes(first.result.sessionId))
    assert.ok(ids.includes(second.result.sessionId))
    const newest = listed.result.sessions.find((session) => session.sessionId === second.result.sessionId)
    assert.equal(newest.title, 'Newest')
    assert.equal(newest.live, true)
  })
})

test('session/history paginates with a cursor', async () => {
  await withBridge(async ({ host, client }) => {
    const created = await client.request(2, 'session/create', { cwd: os.tmpdir(), model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    for (let index = 0; index < 3; index += 1) {
      await host.emit('session/event', { id: sessionId }, { ...userEvent(`message ${index}`), seq: 10 + index })
    }

    const page = await client.request(3, 'session/history', { sessionId })
    assert.equal(page.result.events.length, 3)
    const tail = await client.request(4, 'session/history', { sessionId, cursor: 2 })
    assert.equal(tail.result.events.length, 1)
    assert.equal(tail.result.events[0].data.text, 'message 2')
  })
})
