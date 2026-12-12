import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { reconstructBaseline } from '../src/review.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const BEFORE = 'alpha\nbeta\ngamma\ndelta\n'
const AFTER = 'alpha\nBETA\ngamma\ndelta\nepsilon\n'

/** One hunk describing BEFORE -> AFTER, with three context lines. */
const HUNKS = [
  {
    oldStart: 1,
    oldLines: 4,
    newStart: 1,
    newLines: 5,
    lines: [' alpha', '-beta', '+BETA', ' gamma', ' delta', '+epsilon'],
  },
]

test('reconstructBaseline rebuilds the turn-start text exactly', () => {
  const rebuilt = reconstructBaseline(AFTER, HUNKS)
  assert.equal(rebuilt.exact, true)
  assert.equal(rebuilt.text, BEFORE)
})

test('reconstructBaseline refuses to guess when the hunk disagrees with disk', () => {
  const stale = reconstructBaseline('alpha\nCHANGED\ngamma\ndelta\nepsilon\n', HUNKS)
  assert.equal(stale.exact, false)
  assert.equal(stale.text, null)
})

test('reconstructBaseline handles a pure append', () => {
  const hunks = [
    { oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' keep', '+added'] },
  ]
  const rebuilt = reconstructBaseline('keep\nadded\n', hunks)
  assert.equal(rebuilt.exact, true)
  assert.equal(rebuilt.text, 'keep\n')
})

function createFakeHost({ cwd, recorder }) {
  const listeners = new Map()
  const cleanups = []

  const ctx = {
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    get(name) {
      return name === 'workspaceChanges' ? recorder : undefined
    },
    agents: {
      async create(options) {
        return {
          agent: {
            session: { id: String(options.sessionId) },
            followup() {},
            cancel() {},
            whenIdle: async () => {},
            model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
          },
        }
      },
      async resume(options) {
        return this.create({ sessionId: options.resumeSessionId })
      },
    },
  }

  return {
    ctx,
    cwd,
    disposers: cleanups,
    async emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) await listener(...args)
    },
  }
}

async function startBridge(host) {
  const socketPath = path.join(
    os.tmpdir(),
    `stirrup-review-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`,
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
      clientInfo: { name: 'review-test', version: '0.0.0' },
      protocolVersion: 1,
      workspace: { rootUri: 'file:///tmp/proj' },
    })
  }

  close() {
    this.socket.destroy()
  }
}

function makeRecorder({ cwd, before, after, hunks }) {
  const state = { summary: undefined, diff: undefined }
  return {
    state,
    summary() {
      return {
        turn: 1,
        cwd,
        total: 1,
        added: 2,
        deleted: 1,
        files: [{ path: 'note.txt', display: 'note.txt', added: 2, deleted: 1 }],
      }
    },
    async diff() {
      return { kind: 'text', path: 'note.txt', display: 'note.txt', before: true, after: true, hunks, coarse: false }
    },
  }
}

test('review/summary maps DSH records onto the wire shape', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const recorder = makeRecorder({ cwd, hunks: HUNKS })
  const host = createFakeHost({ cwd, recorder })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    const init = await client.handshake()
    assert.equal(init.result.capabilities.workspaceChanges, true, 'recorder mounted → capability on')

    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    // The recorder only answers for a seq it announced.
    await host.emit('session/event', { id: sessionId }, { seq: 7, type: 'workspace/changes', data: { turn: 1 } })

    const summary = await client.request(3, 'review/summary', { sessionId, turn: 1 })
    assert.equal(summary.result.cwd, cwd)
    assert.equal(summary.result.total, 1)
    assert.equal(summary.result.files[0].display, 'note.txt')
    assert.equal(summary.result.files[0].insertions, 2)
    assert.equal(summary.result.files[0].status, undefined, 'upstream has no status field')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review/diff serves a verified baseline and the current file', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const recorder = makeRecorder({ cwd, hunks: HUNKS })
  const host = createFakeHost({ cwd, recorder })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const diff = await client.request(3, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(diff.result.kind, 'text')
    assert.equal(diff.result.exact, true)
    assert.equal(diff.result.baseline, BEFORE)
    assert.equal(diff.result.current, AFTER)
    assert.equal(diff.result.hunks.length, 1)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review before any recorded turn fails with a usable message', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const recorder = makeRecorder({ cwd, hunks: HUNKS })
  const host = createFakeHost({ cwd, recorder })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const summary = await client.request(3, 'review/summary', {
      sessionId: created.result.sessionId,
      turn: 1,
    })
    assert.ok(summary.error)
    assert.match(summary.error.message, /No recorded workspace\/changes/)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review refuses sessions this bridge does not own', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const recorder = makeRecorder({ cwd, hunks: HUNKS })
  const host = createFakeHost({ cwd, recorder })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const summary = await client.request(2, 'review/summary', { sessionId: 'desktop-session', turn: 1 })
    assert.equal(summary.error.code, -32602)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('without the recorder the capability is off and the method explains why', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: undefined })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    const init = await client.handshake()
    assert.equal(init.result.capabilities.workspaceChanges, false)

    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const summary = await client.request(3, 'review/summary', { sessionId: created.result.sessionId, turn: 1 })
    assert.ok(summary.error)
    assert.match(summary.error.message, /No recorded workspace\/changes|workspace-changes/)
  } finally {
    client.close()
    bridge.dispose()
  }
})
