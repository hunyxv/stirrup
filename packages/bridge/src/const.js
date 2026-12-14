import fs from 'node:fs'

// @ts-check

/**
 * Keep in sync with `package.json` and `packages/protocol/src/index.ts`.
 * The DSH-side bridge is build-free, so these are the single source of truth here.
 */
export const PROTOCOL_VERSION = 1
export const SERVER_NAME = 'stirrup'
/**
 * Read from package.json so the advertised version cannot drift from the
 * published one. Falls back to a neutral value if the file is unreachable
 * (a bundler may not ship it).
 */
function readBridgeVersion() {
  try {
    const url = new URL('../package.json', import.meta.url)
    return JSON.parse(fs.readFileSync(url, 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const BRIDGE_VERSION = readBridgeVersion()

/** A single NDJSON frame may not exceed this. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024
