// @ts-check

/**
 * Keep in sync with `package.json` and `packages/protocol/src/index.ts`.
 * The DSH-side bridge is build-free, so these are the single source of truth here.
 */
export const PROTOCOL_VERSION = 1
export const SERVER_NAME = 'stirrup'
export const BRIDGE_VERSION = '0.0.1'

/** A single NDJSON frame may not exceed this. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024
