import net from 'node:net'

import type { Capabilities, ClientNotifications, ClientRequests, InitializeResult } from '@stirrup/protocol'
import { PROTOCOL_VERSION } from '@stirrup/protocol'

type Method = keyof ClientRequests
type ParamsOf<M extends Method> = ClientRequests[M]['params']
type ResultOf<M extends Method> = ClientRequests[M]['result']

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export type NotificationHandler = (method: string, params: unknown) => void

/**
 * Thin NDJSON JSON-RPC client over a Unix domain socket.
 * Deliberately dumb: it does not interpret notifications, it forwards them.
 */
export class BridgeClient {
  private socket: net.Socket | undefined
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private heartbeat: ReturnType<typeof setInterval> | undefined

  capabilities: Capabilities | undefined
  serverVersion: string | undefined

  constructor(private readonly onNotification: NotificationHandler) {}

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed
  }

  connect(socketPath: string, clientInfo: { name: string; version: string }, rootUri: string): Promise<InitializeResult> {
    this.dispose()

    return new Promise<InitializeResult>((resolve, reject) => {
      const socket = net.connect(socketPath)
      this.socket = socket
      socket.setEncoding('utf8')

      const failFast = setTimeout(() => {
        socket.destroy()
        reject(new Error(`Timed out connecting to ${socketPath}`))
      }, 3000)

      socket.once('connect', () => {
        clearTimeout(failFast)
        socket.on('data', (chunk: string) => this.onData(chunk))
        socket.on('error', (error) => this.rejectAll(error))
        socket.on('close', () => {
          this.socket = undefined
          this.rejectAll(new Error('Bridge connection closed'))
        })

        this.request('initialize', {
          clientInfo,
          protocolVersion: PROTOCOL_VERSION,
          workspace: { rootUri },
        })
          .then((result) => {
            this.capabilities = result.capabilities
            this.serverVersion = result.serverInfo.version
            // The bridge drops clients that stop talking; one ping per 15s
            // keeps this connection (and only this one) counted as alive.
            this.heartbeat = setInterval(() => {
              if (!this.connected) return
              void this.request('ping', {}).catch(() => {})
            }, 15_000)
            resolve(result)
          })
          .catch(reject)
      })

      socket.once('error', (error) => {
        clearTimeout(failFast)
        this.socket = undefined
        reject(error)
      })
    })
  }

  request<M extends Method>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error('Not connected to the Stirrup bridge'))
    }

    const id = this.nextId++
    const frame = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

    return new Promise<ResultOf<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out after 30s`))
      }, 30_000)

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })

      socket.write(frame)
    })
  }

  /** Fire-and-forget notification: no id, no reply. */
  notify<M extends keyof ClientNotifications>(method: M, params: ClientNotifications[M]): void {
    const socket = this.socket
    if (!socket || socket.destroyed) return
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  dispose(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
    this.socket?.destroy()
    this.socket = undefined
    this.buffer = ''
    this.rejectAll(new Error('Client disposed'))
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return

    const frame = message as { id?: unknown; method?: string; result?: unknown; error?: { message?: string }; params?: unknown }

    if (typeof frame.method === 'string') {
      this.onNotification(frame.method, frame.params)
      return
    }

    if (typeof frame.id !== 'number') return
    const pending = this.pending.get(frame.id)
    if (!pending) return

    this.pending.delete(frame.id)
    clearTimeout(pending.timer)

    if (frame.error) {
      pending.reject(new Error(frame.error.message ?? 'Bridge returned an error'))
    } else {
      pending.resolve(frame.result)
    }
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}
