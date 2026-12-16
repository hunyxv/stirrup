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
      async createFromData(/** @type {any} */ data) {
        return { agent: { session: { id: String(data.id) }, followup() {}, cancel() {}, whenIdle: async () => {}, model: { current: () => ({ provider: 'p', model: 'm' }), select() {} } } }
      },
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




const CHECK_BASE = 'a\nb\nc\nd\ne\nf\n'
const CHECK_T1 = 'a\nB1\nc\nd\ne\nf\n'
const CHECK_T2 = 'a\nB1\nc\nd\nE2\nf\n'
const HUNKS_T1 = [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' a', '-b', '+B1', ' c'] }]
const HUNKS_T2 = [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' d', '-e', '+E2', ' f'] }]

/** A recorder whose answers swap between turns, like a real session. */
function mutableRecorder(cwd, file) {
  let hunks = HUNKS_T1
  let turn = 1
  return {
    set(next) {
      hunks = next.hunks
      turn = next.turn
      fs.writeFileSync(file, next.content)
    },
    summary() {
      return { turn, cwd, total: 1, added: 1, deleted: 1, files: [{ path: 'note.txt', display: 'note.txt', added: 1, deleted: 1 }] }
    },
    async diff() {
      return { kind: 'text', path: 'note.txt', display: 'note.txt', before: true, after: true, hunks, coarse: false }
    },
  }
}

async function withCheckpointBridge(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-cp-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, CHECK_T1)
  const recorder = mutableRecorder(cwd, file)
  const host = createFakeHost()
  host.ctx.get = (name) => {
    if (name === 'workspaceChanges') return recorder
    if (name === 'sessionQuery') {
      return { observeSession: async () => ({ data: { fork: async (childId) => ({ id: childId, events: [{ seq: 1 }] }) } }) }
    }
    return undefined
  }
  host.ctx.agents.createFromData = async (data) => ({ agent: { session: { id: String(data.id) }, followup() {}, cancel() {}, whenIdle: async () => {}, model: { current: () => ({ provider: 'p', model: 'm' }), select() {} } } })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    await fn({ host, client, sessionId: created.result.sessionId, file, recorder })
  } finally {
    client.close()
    bridge.dispose()
  }
}

test('checkpoint/list reports captured turns and their fork boundary', async () => {
  await withCheckpointBridge(async ({ host, client, sessionId }) => {
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })
    await host.emit('session/event', { id: sessionId }, { seq: 10, type: 'turn/end', data: { turn: 1 } })
    await wait(200)

    const listed = await client.request(3, 'checkpoint/list', { sessionId })
    assert.equal(listed.result.turns.length, 1)
    assert.equal(listed.result.turns[0].files, 1)
    assert.equal(listed.result.turns[0].turnEndSeq, 10)
  })
})

test('checkpoint/restore forks the session and rolls back only later turns', async () => {
  await withCheckpointBridge(async ({ host, client, sessionId, file, recorder }) => {
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })
    await host.emit('session/event', { id: sessionId }, { seq: 10, type: 'turn/end', data: { turn: 1 } })
    await wait(200)

    recorder.set({ hunks: HUNKS_T2, turn: 2, content: CHECK_T2 })
    await host.emit('session/event', { id: sessionId }, { seq: 20, type: 'workspace/changes', data: { turn: 2 } })
    await host.emit('session/event', { id: sessionId }, { seq: 21, type: 'turn/end', data: { turn: 2 } })
    await wait(200)
    assert.equal(fs.readFileSync(file, 'utf8'), CHECK_T2)

    const restored = await client.request(3, 'checkpoint/restore', { sessionId, turn: 1 })
    assert.equal(restored.result.forked, true)
    assert.ok(restored.result.sessionId.startsWith('session-'))
    assert.equal(fs.readFileSync(file, 'utf8'), CHECK_T1)
    assert.deepEqual(restored.result.files.map((entry) => entry.action), ['written'])
  })
})

test('message checkpoints capture a file at the assistant message and restore to it', async () => {
  await withCheckpointBridge(async ({ host, client, sessionId, file }) => {
    fs.writeFileSync(file, 'A\n')
    const agent = { id: sessionId }

    // turn 1: the model asks to edit note.txt, the edit runs, then the message.
    await host.emit('session/event', agent, {
      seq: 5,
      type: 'tool/call',
      data: { turn: 1, step: 1, name: 'edit', arguments: JSON.stringify({ file_path: 'note.txt' }) },
    })
    fs.writeFileSync(file, 'B\n')
    await host.emit('session/event', agent, {
      seq: 6,
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'edited the note' }] } },
    })

    // The file changes again in a later message of the same turn.
    fs.writeFileSync(file, 'C\n')
    await host.emit('session/event', agent, {
      seq: 7,
      type: 'assistant/message',
      data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'changed it again' }] } },
    })

    const listed = await client.request(3, 'checkpoint/list', { sessionId })
    const messages = listed.result.messages
    assert.deepEqual(messages.map((message) => message.seq), [7, 6], 'newest message first')
    assert.equal(messages[1].preview, 'edited the note')
    assert.equal(messages[1].turn, 1)
    assert.equal(messages[1].files, 1)

    // Restoring to message 6 forks at that seq and puts B back.
    const restored = await client.request(4, 'checkpoint/restore', { sessionId, turn: 1, seq: 6 })
    assert.equal(restored.result.forked, true)
    assert.equal(restored.result.messageSeq, 6)
    assert.equal(fs.readFileSync(file, 'utf8'), 'B\n')

    // Restoring to message 7 gives C.
    const again = await client.request(5, 'checkpoint/restore', { sessionId, turn: 1, seq: 7 })
    assert.equal(again.result.messageSeq, 7)
    assert.equal(fs.readFileSync(file, 'utf8'), 'C\n')
  })
})

test('a deleted file is represented by an exists=false message snapshot entry', async () => {
  await withCheckpointBridge(async ({ host, client, sessionId, file }) => {
    const agent = { id: sessionId }
    await host.emit('session/event', agent, {
      seq: 5,
      type: 'tool/call',
      data: { turn: 1, step: 1, name: 'edit', arguments: JSON.stringify({ file_path: 'note.txt' }) },
    })
    fs.unlinkSync(file)
    await host.emit('session/event', agent, {
      seq: 6,
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'deleted it' }] } },
    })

    // Recreate it afterwards: restoring to the message must remove it again.
    fs.writeFileSync(file, 'back\n')
    const restored = await client.request(3, 'checkpoint/restore', { sessionId, turn: 1, seq: 6 })
    assert.equal(restored.result.forked, true)
    assert.equal(fs.existsSync(file), false)
  })
})
