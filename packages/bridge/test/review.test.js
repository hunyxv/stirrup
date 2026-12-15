import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { applyReverts, reconstructBaseline } from '../src/review.js'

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

function makeRecorder({ cwd, hunks, before = true, after = true }) {
  return {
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
      return { kind: 'text', path: 'note.txt', display: 'note.txt', before, after, hunks, coarse: false }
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

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

test('review/diff reports a content hash for the guard', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const diff = await client.request(3, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(diff.result.currentHash, sha256(AFTER))
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review/reject restores the turn-start text exactly', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', {
      sessionId,
      turn: 1,
      paths: ['note.txt'],
      expected: { 'note.txt': sha256(AFTER) },
    })
    assert.equal(rejected.result.results[0].restored, true)
    assert.equal(fs.readFileSync(file, 'utf8'), BEFORE, 'file restored byte for byte')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review/reject refuses when the file changed after the comparison', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', {
      sessionId,
      turn: 1,
      paths: ['note.txt'],
      // The guard the user was shown no longer matches the file.
      expected: { 'note.txt': sha256('something else entirely') },
    })
    assert.equal(rejected.result.results[0].restored, false)
    assert.match(rejected.result.results[0].reason, /changed after this comparison/)
    assert.equal(fs.readFileSync(file, 'utf8'), AFTER, 'the user\'s edit is untouched')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('rejecting a file created in this turn removes it', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: [], before: false, after: true }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', { sessionId, turn: 1, paths: ['note.txt'] })
    assert.equal(rejected.result.results[0].restored, true)
    assert.equal(fs.existsSync(file), false, 'a newly created file is removed on reject')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review/accept is a no-op that reports success', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const accepted = await client.request(3, 'review/accept', {
      sessionId: created.result.sessionId,
      turn: 1,
      paths: ['note.txt'],
    })
    assert.deepEqual(accepted.result, {})
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('a matching guard but stale hunks reports an unverifiable baseline, not a guard failure', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  // The user edited the file after the comparison, and the client (wrongly or
  // after recomputing) sends the *current* hash, so the guard passes.
  const edited = 'alpha\nsomething else\ngamma\ndelta\nepsilon\n'
  fs.writeFileSync(file, edited)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', {
      sessionId,
      turn: 1,
      paths: ['note.txt'],
      expected: { 'note.txt': sha256(edited) },
    })
    assert.equal(rejected.result.results[0].restored, false)
    assert.match(rejected.result.results[0].reason, /could not be verified/)
    assert.equal(fs.readFileSync(file, 'utf8'), edited, 'nothing is written')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('explicit content restores a file whose hunks no longer match', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  // Diverged from the recorded turn-end content, so reconstruction is impossible.
  fs.writeFileSync(file, 'hand edited by the user\n')
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', {
      sessionId,
      turn: 1,
      paths: ['note.txt'],
      // The editor replays the baseline it displayed; no hunk maths involved.
      content: { 'note.txt': BEFORE },
    })
    assert.equal(rejected.result.results[0].restored, true)
    assert.equal(fs.readFileSync(file, 'utf8'), BEFORE)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('explicit content still cannot write outside the turn\'s changed files', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const rejected = await client.request(3, 'review/reject', {
      sessionId,
      turn: 1,
      paths: ['/etc/hosts'],
      content: { '/etc/hosts': 'pwned' },
    })
    assert.equal(rejected.result.results[0].restored, false)
    assert.match(rejected.result.results[0].reason, /No changed file matches/)
  } finally {
    client.close()
    bridge.dispose()
  }
})

const TWO_HUNK_AFTER = 'line1\nA2\nline3\nline4\nline5\nline6\nline7\nline8\nB9\nline10\n'
const TWO_HUNK_BASE = 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n'
const TWO_HUNKS = [
  { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-line2', '+A2', ' line3'] },
  { oldStart: 8, oldLines: 3, newStart: 8, newLines: 3, lines: [' line8', '-line9', '+B9', ' line10'] },
]

test('applyReverts undoes only the hunks it is told to', () => {
  assert.equal(applyReverts(TWO_HUNK_AFTER, TWO_HUNKS, new Set([0])), TWO_HUNK_BASE.replace('line9', 'B9'))
  assert.equal(applyReverts(TWO_HUNK_AFTER, TWO_HUNKS, new Set([1])), TWO_HUNK_BASE.replace('line2', 'A2'))
  assert.equal(applyReverts(TWO_HUNK_AFTER, TWO_HUNKS, new Set([0, 1])), TWO_HUNK_BASE)
})

test('review/revertHunk restores one block and leaves the other change intact', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, TWO_HUNK_AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: TWO_HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const first = await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    assert.equal(first.result.reverted, true)
    assert.equal(first.result.remaining, 1)
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_BASE.replace('line9', 'B9'))

    const second = await client.request(4, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 1 })
    assert.equal(second.result.reverted, true)
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_BASE, 'both blocks restored once each')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review/revertHunk refuses when the guard does not match', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, TWO_HUNK_AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: TWO_HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })

    const refused = await client.request(3, 'review/revertHunk', {
      sessionId,
      turn: 1,
      path: 'note.txt',
      index: 0,
      expected: 'deadbeef',
    })
    assert.equal(refused.result.reverted, false)
    assert.match(refused.result.reason, /changed since this comparison/)
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_AFTER, 'nothing written')
  } finally {
    client.close()
    bridge.dispose()
  }
})

async function withTwoHunkBridge(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, TWO_HUNK_AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: TWO_HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })
    await fn({ client, sessionId, file })
  } finally {
    client.close()
    bridge.dispose()
  }
}

test('a kept block survives a later "revert all"', async () => {
  await withTwoHunkBridge(async ({ client, sessionId, file }) => {
    const kept = await client.request(3, 'review/keepHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    assert.equal(kept.result.reverted, true)

    const resolved = await client.request(4, 'review/resolve', { sessionId, turn: 1, action: 'revert-all' })
    assert.equal(resolved.result.results[0].reverted, 1, 'only the pending block was reverted')

    // Block 0 was explicitly kept: its change must still be in the file.
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_BASE.replace('line2', 'A2'))
  })
})

test('a reverted block is not overturned by a later "keep all"', async () => {
  await withTwoHunkBridge(async ({ client, sessionId, file }) => {
    await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    const resolved = await client.request(4, 'review/resolve', { sessionId, turn: 1, action: 'keep-all' })

    assert.equal(resolved.result.results[0].kept, 1)
    assert.equal(resolved.result.results[0].reverted, 1)
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_BASE.replace('line9', 'B9'), 'the revert still stands')
  })
})

test('"revert all" after one revert restores the remaining block only', async () => {
  await withTwoHunkBridge(async ({ client, sessionId, file }) => {
    await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    await client.request(4, 'review/resolve', { sessionId, turn: 1, action: 'revert-all' })
    assert.equal(fs.readFileSync(file, 'utf8'), TWO_HUNK_BASE)
  })
})

test('review/state reports pending, kept, and reverted per file', async () => {
  await withTwoHunkBridge(async ({ client, sessionId }) => {
    await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    await client.request(4, 'review/keepHunk', { sessionId, turn: 1, path: 'note.txt', index: 1 })
    const state = await client.request(5, 'review/state', { sessionId, turn: 1 })
    const file = state.result.files[0]
    assert.deepEqual({ pending: file.pending, kept: file.kept, reverted: file.reverted }, { pending: 0, kept: 1, reverted: 1 })
  })
})

test('review/diff keeps working after a block was reverted', async () => {
  await withTwoHunkBridge(async ({ client, sessionId }) => {
    await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    const diff = await client.request(4, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(diff.result.exact, true, 'served from the decision state, not re-derived')
    assert.equal(diff.result.baseline, TWO_HUNK_BASE, 'the full turn-start text is still available')
    assert.deepEqual(diff.result.hunks.map((hunk) => hunk.state), ['reverted', 'pending'])
  })
})

test('omitting the turn addresses the same state as naming it', async () => {
  await withTwoHunkBridge(async ({ client, sessionId }) => {
    await client.request(3, 'review/keepHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })

    const named = await client.request(4, 'review/state', { sessionId, turn: 1 })
    const omitted = await client.request(5, 'review/state', { sessionId })
    assert.deepEqual(
      { pending: omitted.result.files[0].pending, kept: omitted.result.files[0].kept },
      { pending: named.result.files[0].pending, kept: named.result.files[0].kept },
      'a caller that omits the turn must not see a second, empty state',
    )

    const diff = await client.request(6, 'review/diff', { sessionId, path: 'note.txt' })
    assert.deepEqual(diff.result.hunks.map((hunk) => hunk.state), ['kept', 'pending'])
  })
})

test('an outside edit makes the cached comparison report exact=false', async () => {
  await withTwoHunkBridge(async ({ client, sessionId, file }) => {
    // Establish decisions, which puts the file under the working state.
    await client.request(3, 'review/keepHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    const clean = await client.request(4, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(clean.result.exact, true)

    // Someone reverts the file outside the agent, e.g. `git checkout .`
    fs.writeFileSync(file, TWO_HUNK_BASE)
    const drifted = await client.request(5, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(drifted.result.exact, false, 'the editor must be able to notice the drift')
  })
})

test('after a revert, an outside edit is still detected', async () => {
  await withTwoHunkBridge(async ({ client, sessionId, file }) => {
    await client.request(3, 'review/revertHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
    const consistent = await client.request(4, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(consistent.result.exact, true, 'our own write matches what the decisions imply')

    fs.writeFileSync(file, TWO_HUNK_AFTER)
    const drifted = await client.request(5, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.equal(drifted.result.exact, false)
  })
})

test('turn end captures a restorable snapshot of the changed file', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    await host.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })
    await host.emit('session/event', { id: sessionId }, { seq: 10, type: 'turn/end', data: { turn: 1 } })

    // Capture runs after the event is forwarded.
    const manifestPath = path.join(path.dirname(bridge.socketPath), 'sessions', sessionId, 'turns', '1', 'manifest.json')
    let manifest
    for (let attempt = 0; attempt < 50 && !manifest; attempt += 1) {
      await wait(20)
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      } catch {
        manifest = undefined
      }
    }
    assert.ok(manifest, 'the turn snapshot manifest was written')
    assert.equal(manifest.files.length, 1)

    const entry = manifest.files[0]
    assert.equal(entry.path, 'note.txt')
    assert.equal(entry.before, true)
    assert.equal(entry.after, true)
    const before = fs.readFileSync(path.join(path.dirname(manifestPath), entry.beforeFile), 'utf8')
    const after = fs.readFileSync(path.join(path.dirname(manifestPath), entry.afterFile), 'utf8')
    assert.equal(before, BEFORE, 'turn-start content is recoverable later')
    assert.equal(after, AFTER)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('review decisions and the turn mapping survive a bridge reload', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const file = path.join(cwd, 'note.txt')
  fs.writeFileSync(file, AFTER)
  const socketPath = path.join(
    os.tmpdir(),
    `stirrup-reload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sock`,
  )
  const recorder = makeRecorder({ cwd, hunks: HUNKS })

  const host1 = createFakeHost({ cwd, recorder })
  apply(host1.ctx, { socketPath, logLevel: 'error' })
  while (!fs.existsSync(socketPath)) await wait(20)
  const client1 = new Client(socketPath)
  const sessionId = (await (async () => {
    await client1.handshake()
    const created = await client1.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    return created.result.sessionId
  })())

  await host1.emit('session/event', { id: sessionId }, { seq: 9, type: 'workspace/changes', data: { turn: 1 } })
  await client1.request(3, 'review/keepHunk', { sessionId, turn: 1, path: 'note.txt', index: 0 })
  await wait(80)
  client1.close()
  host1.disposers.forEach((fn) => fn())
  await wait(120)

  // A second bridge over the same directory: fresh in-memory state, same disk.
  const host2 = createFakeHost({ cwd, recorder })
  apply(host2.ctx, { socketPath, logLevel: 'error' })
  while (!fs.existsSync(socketPath)) await wait(20)
  const client2 = new Client(socketPath)
  try {
    await client2.handshake()
    // Re-opening the session under the same id is what the editor does on reload.
    await client2.request(2, 'session/create', { sessionId, cwd, model: { provider: 'p', model: 'm' } })

    const state = await client2.request(3, 'review/state', { sessionId, turn: 1 })
    assert.equal(state.result.files[0].kept, 1, 'the decision was read back from disk')
    assert.equal(state.result.files[0].pending, 0)

    const diff = await client2.request(4, 'review/diff', { sessionId, turn: 1, path: 'note.txt' })
    assert.deepEqual(diff.result.hunks.map((hunk) => hunk.state), ['kept'])
    assert.equal(diff.result.baseline, BEFORE)
  } finally {
    client2.close()
    host2.disposers.forEach((fn) => fn())
  }
})

test('assistant stream frames reach clients as assistant/delta notifications', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    const agent = { session: { id: sessionId } }

    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 3, index: 1, time: 2, chunk: { type: 'text-delta', index: 0, text: 'Hel' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 4, index: 2, time: 3, chunk: { type: 'text-delta', index: 0, text: 'lo' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 5, index: 3, time: 4, chunk: { type: 'reasoning-delta', index: 1, text: 'hmm' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'end', attemptId: 'a1', revision: 6, index: 4, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 12 } },
    })

    const delta = await client.waitFor((message) => message.method === 'assistant/delta')
    assert.equal(delta.params.sessionId, sessionId)
    assert.equal(delta.params.messageId, 'a1')
    assert.equal(delta.params.kind, 'text')
    assert.equal(delta.params.text, 'Hel')

    const deltas = client.messages.filter((message) => message.method === 'assistant/delta')
    assert.equal(deltas.length, 3, 'two text deltas and one reasoning delta, block markers skipped')
    assert.equal(deltas[1].params.text, 'lo')
    assert.equal(deltas[2].params.kind, 'reasoning')

    const end = await client.waitFor((message) => message.method === 'assistant/stream-end')
    assert.equal(end.params.messageId, 'a1')
    assert.equal(end.params.outcome, 'committed')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('a prompt sent during a live turn steers instead of queueing a turn', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  /** @type {string[]} */
  const calls = []
  host.ctx.agents.create = async (options) => ({
    agent: {
      session: { id: String(options.sessionId) },
      followup() { calls.push('followup') },
      steer() { calls.push('steer') },
      cancel() {},
      whenIdle: async () => {},
      model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
    },
  })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    const agent = { session: { id: sessionId } }

    await host.emit('agent/status', { agent, status: 'running' })
    await client.request(3, 'session/prompt', { sessionId, content: [{ type: 'text', text: 'change course' }] })
    assert.deepEqual(calls, ['steer'])

    await host.emit('agent/status', { agent, status: 'idle' })
    await client.request(4, 'session/prompt', { sessionId, content: [{ type: 'text', text: 'new turn' }] })
    assert.deepEqual(calls, ['steer', 'followup'])
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('image parts are admitted through the attachment store before the message is queued', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const baseGet = host.ctx.get
  /** @type {any} */
  let queued
  host.ctx.get = (name) =>
    name === 'attachments'
      ? {
          admitPromptContent: async (parts) =>
            parts.map((part) =>
              part.type === 'image'
                ? { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: part.mediaType } }
                : part,
            ),
        }
      : baseGet.call(host.ctx, name)
  host.ctx.agents.create = async (options) => ({
    agent: {
      session: { id: String(options.sessionId) },
      followup(message) { queued = message },
      steer(message) { queued = message },
      cancel() {},
      whenIdle: async () => {},
      model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
    },
  })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    const response = await client.request(3, 'session/prompt', {
      sessionId,
      content: [
        { type: 'text', text: 'look at this' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' },
      ],
    })
    assert.ok(response.result?.messageId)
    assert.equal(queued.content[0].type, 'text')
    assert.deepEqual(queued.content[1], {
      type: 'image',
      attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png' },
    })
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('an image prompt is refused when the composition has no attachment store', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const baseGet = host.ctx.get
  host.ctx.get = (name) => (name === 'attachments' ? undefined : baseGet.call(host.ctx, name))
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const response = await client.request(3, 'session/prompt', {
      sessionId: created.result.sessionId,
      content: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
    })
    assert.ok(response.error, 'the prompt was rejected')
    assert.match(response.error.message, /image attachments/)
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('resuming mid-attempt returns the streamed text and its next index', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  fs.writeFileSync(path.join(cwd, 'note.txt'), AFTER)
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId
    const agent = { session: { id: sessionId } }

    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 2, step: 3 },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: 'Hel' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 3, index: 1, time: 2, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } },
    })
    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 4, index: 2, time: 3, chunk: { type: 'text-delta', index: 0, text: 'lo' } },
    })

    // A client joining now (resume of a session this bridge already owns) gets
    // the text accumulated so far and the chunk index to continue from.
    const resumed = await client.request(3, 'session/resume', { sessionId })
    assert.deepEqual(resumed.result.stream, {
      attemptId: 'a1',
      turn: 2,
      step: 3,
      nextIndex: 3,
      text: 'Hello',
    })

    await host.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'end', attemptId: 'a1', revision: 5, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 20 } },
    })
    const afterEnd = await client.request(4, 'session/resume', { sessionId })
    assert.equal(afterEnd.result.stream, null, 'a finished attempt leaves no live stream')
  } finally {
    client.close()
    bridge.dispose()
  }
})

test('sessions can be renamed and deleted over the bridge', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stirrup-review-'))
  const host = createFakeHost({ cwd, recorder: makeRecorder({ cwd, hunks: HUNKS }) })
  const bridge = await startBridge(host)
  const client = new Client(bridge.socketPath)
  try {
    await client.handshake()
    const created = await client.request(2, 'session/create', { cwd, model: { provider: 'p', model: 'm' } })
    const sessionId = created.result.sessionId

    const renamed = await client.request(3, 'session/rename', { sessionId, title: '重构 bridge' })
    assert.ok(renamed.result, 'rename succeeds')
    const listed = await client.request(4, 'session/list', {})
    assert.equal(listed.result.sessions.find((session) => session.sessionId === sessionId).title, '重构 bridge')

    const deleted = await client.request(5, 'session/delete', { sessionId })
    assert.ok(deleted.result, 'delete succeeds')
    const after = await client.request(6, 'session/list', {})
    assert.ok(!after.result.sessions.some((session) => session.sessionId === sessionId), 'deleted session is gone from the list')
    const prompt = await client.request(7, 'session/prompt', { sessionId, content: [{ type: 'text', text: 'hi' }] })
    assert.ok(prompt.error, 'a deleted session is no longer owned')
  } finally {
    client.close()
    bridge.dispose()
  }
})
