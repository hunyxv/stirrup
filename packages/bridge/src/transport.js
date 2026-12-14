// @ts-check
/**
 * Unix Domain Socket transport for the Stirrup bridge.
 *
 * Security model: the socket directory is `0700` and the socket file is `0600`,
 * so only the owning user can connect. There is deliberately no token layer —
 * filesystem permissions are the authentication.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { BRIDGE_VERSION, MAX_FRAME_BYTES, PROTOCOL_VERSION } from './const.js'

/** @returns {string} */
export function resolveHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/**
 * @param {{ socketPath?: string }} options
 */
export function resolvePaths(options) {
  if (options.socketPath) {
    // A custom socket path keeps its discovery file beside it, so tests and
    // throwaway instances never touch the real `$DSH_HOME/stirrup` directory.
    const dir = path.dirname(options.socketPath)
    return { dir, socketPath: options.socketPath, discoveryPath: path.join(dir, 'bridge.json') }
  }

  const dir = path.join(resolveHome(), 'stirrup')
  const socketPath =
    process.platform === 'win32'
      ? // TODO(windows): named pipes are not wired up yet; UDS is the only tested carrier.
        `\\\\.\\pipe\\stirrup-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`
      : path.join(dir, 'bridge.sock')

  return {
    dir,
    socketPath,
    discoveryPath: path.join(dir, 'bridge.json'),
  }
}

/**
 * @typedef {object} Paths
 * @property {string} dir
 * @property {string} socketPath
 * @property {string} discoveryPath
 */

/**
 * @typedef {object} ServerOptions
 * @property {Paths} paths
 * @property {(line: string, reply: (message: unknown) => void, conn: { initialized: boolean }) => void} dispatch
 * @property {(level: 'info'|'warn'|'error', message: string) => void} log
 * @property {(count: number) => void} [onClients] Called whenever the attached-client count changes.
 */

/**
 * Starts listening and returns the handle immediately; the bind itself is async.
 *
 * @param {ServerOptions} options
 * @returns {{ dispose: () => void, broadcast: (message: unknown) => void, clientCount: () => number }}
 */
export function startServer(options) {
  const { paths, log } = options

  /** @type {import('node:net').Server | null} */
  let server = null
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  /** Last frame time per connection; a WeakMap keeps it off the Socket type. */
  const lastSeen = new WeakMap()
  /** A client pings every 15s; anything silent for 45s is a dead peer. */
  const IDLE_MS = 45_000
  const REAP_MS = 15_000
  let disposed = false

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    if (server) {
      try {
        server.close()
      } catch {
        /* ignore */
      }
      server = null
    }
    cleanupFiles(paths)
  }

  bootstrap().catch((error) => {
    log('error', `failed to start: ${String(error)}`)
    dispose()
  })

  async function bootstrap() {
    fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 })

    if (process.platform !== 'win32') {
      const inUse = await probeInUse(paths.socketPath)
      if (inUse) {
        throw new Error(`another stirrup bridge already owns ${paths.socketPath}`)
      }
    }

    const instance = net.createServer((socket) => {
      sockets.add(socket)
      options.onClients?.(sockets.size)
      socket.setEncoding('utf8')

      /** @type {{ initialized: boolean }} */
      const conn = { initialized: false }
      let buffer = ''

      /** @param {unknown} message */
      const reply = (message) => {
        if (socket.destroyed) return
        socket.write(`${JSON.stringify(message)}\n`)
      }

      socket.on('data', (chunk) => {
        lastSeen.set(socket, Date.now())
        buffer += chunk
        if (buffer.length > MAX_FRAME_BYTES) {
          log('warn', 'frame exceeded the size limit; closing connection')
          socket.destroy()
          return
        }
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (line.trim()) options.dispatch(line, reply, conn)
          index = buffer.indexOf('\n')
        }
      })

      lastSeen.set(socket, Date.now())
      socket.on('error', (error) => log('warn', `socket error: ${String(error)}`))
      socket.on('close', () => {
        if (sockets.delete(socket)) options.onClients?.(sockets.size)
      })
    })

    server = instance
    instance.on('error', (error) => log('error', `server error: ${String(error)}`))

    await new Promise((resolve, reject) => {
      instance.once('error', reject)
      instance.listen(paths.socketPath, () => {
        instance.removeListener('error', reject)
        resolve(undefined)
      })
    })

    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(paths.socketPath, 0o600)
      } catch (error) {
        log('warn', `could not tighten socket permissions: ${String(error)}`)
      }
    }

    try {
      fs.writeFileSync(
        paths.discoveryPath,
        `${JSON.stringify(
          {
            pid: process.pid,
            version: BRIDGE_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            socketPath: paths.socketPath,
            startedAt: Date.now(),
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      )
    } catch (error) {
      log('warn', `could not write discovery file: ${String(error)}`)
    }

    log('info', `listening on ${paths.socketPath}`)
  }

  /**
   * Server-initiated notifications (session events, approvals) go to every
   * connected editor. One bridge, one user, no fan-out policy needed yet.
   *
   * @param {unknown} message
   */
  const broadcast = (message) => {
    const frame = `${JSON.stringify(message)}\n`
    for (const socket of sockets) {
      if (!socket.destroyed) socket.write(frame)
    }
  }

  /** How many editors are attached right now (approval delegation depends on it). */
  const clientCount = () => sockets.size

  const reaper = setInterval(() => {
    const now = Date.now()
    for (const socket of [...sockets]) {
      if (socket.destroyed) {
        sockets.delete(socket)
        continue
      }
      if (now - (lastSeen.get(socket) ?? now) > IDLE_MS) {
        log('warn', 'dropping an idle bridge client (no heartbeat)')
        sockets.delete(socket)
        socket.destroy()
      }
    }
  }, REAP_MS)
  reaper.unref?.()

  return { dispose, broadcast, clientCount }
}

/**
 * Connects once to see whether a live bridge already owns the path.
 * A stale socket file (owner gone) is removed so we can rebind.
 *
 * @param {string} socketPath
 * @returns {Promise<boolean>} true when something is already listening
 */
function probeInUse(socketPath) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) return resolve(false)

    const socket = net.connect(socketPath)
    /** @type {NodeJS.Timeout} */
    let timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, 300)

    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })

    socket.once('error', () => {
      clearTimeout(timer)
      try {
        fs.unlinkSync(socketPath)
      } catch {
        /* already gone */
      }
      resolve(false)
    })
  })
}

/**
 * @param {Paths} paths
 */
function cleanupFiles(paths) {
  if (process.platform !== 'win32') {
    try {
      fs.unlinkSync(paths.socketPath)
    } catch {
      /* ignore */
    }
  }
  try {
    fs.unlinkSync(paths.discoveryPath)
  } catch {
    /* ignore */
  }
}
