// @ts-check
/**
 * Adapter registry: decides which DSH generation this process is talking to and
 * what the bridge may therefore claim.
 *
 * Adding support for a new DSH generation means adding one file here — never
 * sprinkling `if (version === ...)` through the transport or RPC layer.
 */

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { createDsh02Adapter } from './dsh-0.2.js'

/**
 * Reads the running DSH version from its installation manifest.
 * `DSH_INSTALL_DIR` is set by the harness shell environment; on Desktop it sits
 * inside `app.asar`, which plain `fs.readFileSync` still reads.
 *
 * @returns {string | null}
 */
export function readDshVersion() {
  const require = createRequire(import.meta.url)
  /** @type {string[]} */
  const candidates = []

  // 1. Agent shells get DSH_INSTALL_DIR injected; the Desktop main process does not.
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))

  // 2. Resolvable from this plugin's own module graph (npm / web installs).
  try {
    candidates.push(require.resolve('@deepseek-ai/dsh/package.json'))
  } catch {
    /* not resolvable from here */
  }

  // 3. Packaged Desktop: <resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh.
  const resources = /** @type {{ resourcesPath?: string }} */ (process).resourcesPath
  if (typeof resources === 'string' && resources) {
    candidates.push(path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }

  for (const file of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (typeof manifest.version === 'string') return manifest.version
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

/**
 * @param {object} options
 * @param {(level: 'info'|'warn'|'error', message: string) => void} options.log
 * @param {() => boolean} [options.hasWorkspaceChanges] Live probe: is the change recorder mounted now?
 * @param {() => boolean} [options.hasFork] Live probe: can a session be forked here?
 */
export function createAdapterRegistry({ log, hasWorkspaceChanges = () => false, hasFork = () => false }) {
  const version = readDshVersion()

  const defaultAdapter = createDsh02Adapter({ version, hasWorkspaceChanges, hasFork })

  /** @type {ReturnType<typeof createDsh02Adapter>[]} */
  const adapters = [defaultAdapter]

  /** @type {ReturnType<typeof createDsh02Adapter> | null} */
  let cached = null

  return {
    /** Running DSH version, or null when it could not be read. */
    version,

    /** @returns {string[]} */
    list() {
      return adapters.map((adapter) => adapter.id)
    },

    /**
     * The adapter that matches this installation.
     * Falls back to the first registered adapter so an unknown future version
     * still produces a working handshake with honest capabilities.
     *
     * @returns {ReturnType<typeof createDsh02Adapter>}
     */
    current() {
      if (cached) return cached
      const matched = adapters.find((adapter) => adapter.matches(version))
      if (matched) {
        cached = matched
      } else {
        log('warn', `no adapter matched DSH ${version ?? 'unknown'}; falling back to ${defaultAdapter.id}`)
        cached = defaultAdapter
      }
      return cached
    },
  }
}
