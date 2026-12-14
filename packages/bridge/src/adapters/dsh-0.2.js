// @ts-check
/**
 * DSH 0.2.x adapter.
 *
 * One adapter = one row of knowledge about a DSH generation: how to tell it
 * apart and what this bridge can actually do on it. The capability flags here
 * are the ONLY place that may claim a feature — `rpc.js` never hardcodes them.
 *
 * Keep every version-specific guess inside this file; that is what makes the
 * bridge survivable across DSH releases.
 */

import { PROTOCOL_VERSION } from '../const.js'

/**
 * What this bridge implements *on this DSH generation*.
 * Flipping a flag to `true` requires the matching method to exist in `rpc.js`.
 */
const CAPABILITIES = {
  sessions: true,
  cancel: true,
  approvals: true,
  questions: true,
  workspaceChanges: false,
  stagedFs: false,
  modelSelection: false,
  dshVersion: true,
  editorContext: true,
}

/**
 * @param {string | null} version
 * @returns {boolean}
 */
export function matches(version) {
  // Unknown version: assume 0.2.x optimistically and let handshake expose the
  // truth. Failing closed here would make the bridge unusable on a fresh build.
  if (!version) return true
  const parsed = /^(\d+)\.(\d+)/.exec(version)
  if (!parsed) return true
  return Number(parsed[1]) === 0 && Number(parsed[2]) === 2
}

/**
 * @param {{ version: string | null, hasWorkspaceChanges?: () => boolean, hasFork?: () => boolean }} context
 * @returns {import('@stirrup/protocol').Capabilities}
 */
function capabilitiesFor({ version, hasWorkspaceChanges, hasFork }) {
  return {
    ...CAPABILITIES,
    // `dshVersion` is true only when we could actually read it.
    dshVersion: version !== null,
    // Review methods exist in this build, but they can only answer when the
    // composition actually mounts the recorder.
    // Evaluated per read: the recorder may be provided after we were applied.
    workspaceChanges: Boolean(hasWorkspaceChanges?.()),
    // Forking needs both the history query and the agent factory.
    fork: Boolean(hasFork?.()),
  }
}

/**
 * @param {{ version: string | null, hasWorkspaceChanges?: () => boolean, hasFork?: () => boolean }} context
 */
export function createDsh02Adapter(context) {
  return {
    id: 'dsh-0.2',
    /** @type {string | null} */
    version: context.version,
    protocolVersion: PROTOCOL_VERSION,
    matches,
    /** @returns {import('@stirrup/protocol').Capabilities} */
    capabilities: () => capabilitiesFor(context),
    /**
     * How the next milestone must inject editor context into a step.
     * Verified against `@deepseek-ai/dsh-time-context`: it prepends an
     * `agent/pre-step` listener and appends one sourced UserMessage with
     * `source: { kind, form: 'snapshot', sections: [{ name, text }] }`.
     */
    contextInjection: {
      /** @type {'none' | 'pre-step'} */
      mode: 'pre-step',
      reason: 'src/context-inject.js appends one sourced UserMessage per changed snapshot',
    },
  }
}
