import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

/** @param {number} ms */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @param {() => boolean} predicate */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await wait(20)
  }
  throw new Error('timed out waiting for condition')
}

/** Starts a bridge on a throwaway socket and returns a disposer. */
async function startBridge() {
  const socketPath = path.join(os.tmpdir(), `stirrup-smoke-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`)
  /** @type {Array<() => void>} */
  const cleanups = []

  apply(
    {
      effect: (execute) => {
        const disposer = execute()
        if (typeof disposer === 'function') cleanups.push(disposer)
      },
    },
    { socketPath, logLevel: 'error' },
  )

  await waitFor(() => fs.existsSync(socketPath))
  return {
    socketPath,
    dispose: () => {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

/** Minimal NDJSON client used by the tests. */
class TestClient {
  /** @param {string} socketPath */
  constructor(socketPath) {
    this.socket = net.connect(socketPath)
    this.socket.setEncoding('utf8')
    this.buffer = ''
    /** @type {Array<any>} */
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

  /** @param {() => any} predicate */
  async waitForMessage(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = this.messages.find(predicate)
      if (found) return found
      await wait(10)
    }
    throw new Error(`no matching message; got ${JSON.stringify(this.messages)}`)
  }

  /** @param {any} frame */
  send(frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`)
  }

  close() {
    this.socket.destroy()
  }
}

const initializeFrame = (id) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    clientInfo: { name: 'smoke', version: '0.0.0' },
    protocolVersion: 1,
    workspace: { rootUri: 'file:///tmp/smoke' },
  },
})

test('bridge listens on a 0600 socket and completes the handshake', async () => {
  const bridge = await startBridge()
  try {
    const mode = fs.statSync(bridge.socketPath).mode & 0o777
    assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`)

    const client = new TestClient(bridge.socketPath)
    try {
      client.send(initializeFrame(1))
      const reply = await client.waitForMessage((message) => message.id === 1)

      assert.equal(reply.result.serverInfo.name, 'stirrup')
      assert.equal(reply.result.protocolVersion, 1)
      assert.equal(typeof reply.result.capabilities, 'object')
      // Capabilities must describe what is implemented, not what the contract allows.
      assert.equal(reply.result.capabilities.sessions, true, 'sessions are implemented as of M1')
      assert.equal(reply.result.capabilities.fork, false, 'fork is still M3')
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('ping echoes and unimplemented methods report METHOD_NOT_FOUND', async () => {
  const bridge = await startBridge()
  try {
    const client = new TestClient(bridge.socketPath)
    try {
      client.send(initializeFrame(1))
      await client.waitForMessage((message) => message.id === 1)

      client.send({ jsonrpc: '2.0', id: 2, method: 'ping', params: { echo: 'hello' } })
      const pong = await client.waitForMessage((message) => message.id === 2)
      assert.equal(pong.result.echo, 'hello')
      assert.equal(typeof pong.result.time, 'number')

      // Every declared method is implemented now; an undeclared one is still
      // refused rather than silently accepted.
      client.send({ jsonrpc: '2.0', id: 3, method: 'model/list', params: {} })
      const listed = await client.waitForMessage((message) => message.id === 3)
      assert.ok(Array.isArray(listed.result.models), 'model/list answers with a list')

      client.send({ jsonrpc: '2.0', id: 4, method: 'nope/nothing' })
      const unknown = await client.waitForMessage((message) => message.id === 4)
      assert.equal(unknown.error.code, -32601)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('requests before initialize are refused with STATE error', async () => {
  const bridge = await startBridge()
  try {
    const client = new TestClient(bridge.socketPath)
    try {
      client.send({ jsonrpc: '2.0', id: 1, method: 'session/list', params: {} })
      const refused = await client.waitForMessage((message) => message.id === 1)
      assert.equal(refused.error.code, -32000)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('malformed frames are answered with PARSE error instead of dropping the connection', async () => {
  const bridge = await startBridge()
  try {
    const client = new TestClient(bridge.socketPath)
    try {
      client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      const invalid = await client.waitForMessage((message) => message.id === 1)
      assert.equal(invalid.error.code, -32602)

      client.socket.write('{not json}\n')
      const parseError = await client.waitForMessage((message) => message.error?.code === -32700)
      assert.equal(parseError.error.code, -32700)

      // Connection must still be usable afterwards.
      client.send(initializeFrame(9))
      const recovered = await client.waitForMessage((message) => message.id === 9)
      assert.equal(recovered.result.protocolVersion, 1)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})
