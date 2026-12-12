import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { MAX_DIAGNOSTICS, renderEditorContext } from '../src/context.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function startBridge() {
  const socketPath = path.join(os.tmpdir(), `stirrup-ctx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`)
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
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !fs.existsSync(socketPath)) await wait(20)
  return { socketPath, dispose: () => cleanups.forEach((fn) => fn()) }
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

  handshake(id = 1) {
    this.send({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        clientInfo: { name: 'context-test', version: '0.0.0' },
        protocolVersion: 1,
        workspace: { rootUri: 'file:///tmp/ctx' },
      },
    })
    return this.waitFor((message) => message.id === id)
  }

  close() {
    this.socket.destroy()
  }
}

test('context/update is a notification: it streams before the handshake and is queryable after', async () => {
  const bridge = await startBridge()
  try {
    const client = new Client(bridge.socketPath)
    try {
      // No id => notification => must be accepted without initialize.
      client.send({
        jsonrpc: '2.0',
        method: 'context/update',
        params: {
          activeFile: { path: '/proj/src/a.ts', languageId: 'typescript', selection: [[3, 9]] },
          openEditors: ['/proj/src/a.ts', '/proj/src/b.ts'],
          diagnostics: [{ path: '/proj/src/a.ts', line: 3, severity: 'error', message: 'TS2322: bad type' }],
          updatedAt: 1_700_000_000_000,
        },
      })
      await wait(60)

      const init = await client.handshake()
      assert.equal(init.result.protocolVersion, 1)
      assert.equal(init.result.adapter, 'dsh-0.2')
      assert.equal(init.result.capabilities.editorContext, true)
      assert.equal(init.result.capabilities.sessions, true)

      client.send({ jsonrpc: '2.0', id: 2, method: 'context/snapshot', params: {} })
      const snapshot = await client.waitFor((message) => message.id === 2)
      assert.equal(snapshot.result.context.activeFile.path, '/proj/src/a.ts')
      assert.equal(snapshot.result.context.diagnostics.length, 1)
      assert.equal(snapshot.result.context.updatedAt, 1_700_000_000_000)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('context/snapshot returns null before any update and requires the handshake', async () => {
  const bridge = await startBridge()
  try {
    const client = new Client(bridge.socketPath)
    try {
      client.send({ jsonrpc: '2.0', id: 1, method: 'context/snapshot', params: {} })
      const refused = await client.waitFor((message) => message.id === 1)
      assert.equal(refused.error.code, -32000)

      await client.handshake()
      client.send({ jsonrpc: '2.0', id: 2, method: 'context/snapshot', params: {} })
      const empty = await client.waitFor((message) => message.id === 2)
      assert.equal(empty.result.context, null)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('hostile or oversized context payloads are clamped, not trusted', async () => {
  const bridge = await startBridge()
  try {
    const client = new Client(bridge.socketPath)
    try {
      const diagnostics = Array.from({ length: MAX_DIAGNOSTICS + 20 }, (_, index) => ({
        path: `/proj/f${index}.ts`,
        line: index,
        severity: 'error',
        message: 'x'.repeat(1000),
      }))
      client.send({
        jsonrpc: '2.0',
        method: 'context/update',
        params: { diagnostics, openEditors: Array.from({ length: 100 }, (_, i) => `/proj/e${i}.ts`), evil: 'ignored' },
      })
      await wait(60)

      await client.handshake()
      client.send({ jsonrpc: '2.0', id: 2, method: 'context/snapshot', params: {} })
      const snapshot = await client.waitFor((message) => message.id === 2)
      assert.equal(snapshot.result.context.diagnostics.length, MAX_DIAGNOSTICS)
      assert.ok(snapshot.result.context.diagnostics[0].message.length <= 300)
      assert.ok(snapshot.result.context.openEditors.length <= 30)
      assert.equal(snapshot.result.context.evil, undefined)
    } finally {
      client.close()
    }
  } finally {
    bridge.dispose()
  }
})

test('renderEditorContext is deterministic, bounded, and null-safe', () => {
  assert.equal(renderEditorContext(null), null)

  const context = {
    activeFile: { path: '/proj/a.ts', languageId: 'typescript', selection: [[0, 4]] },
    openEditors: ['/proj/a.ts'],
    diagnostics: [
      { path: '/proj/a.ts', line: 0, severity: 'error', message: 'boom' },
      { path: '/proj/a.ts', line: 1, severity: 'warning', message: 'meh' },
    ],
    updatedAt: 1,
  }

  const first = renderEditorContext(context)
  assert.equal(first, renderEditorContext(context), 'must be deterministic')
  assert.match(first, /active file: \/proj\/a\.ts \(typescript\) selection: lines 1-5/)
  assert.match(first, /diagnostics: 1 error\(s\), 1 warning\(s\)/)

  const tiny = renderEditorContext(context, { maxChars: 20 })
  assert.ok(tiny.length <= 40 && tiny.endsWith('(truncated)'), 'must respect the char budget')

  assert.equal(renderEditorContext({ updatedAt: 1 }), null, 'empty context renders nothing')
})
