// @ts-check
/**
 * Review service: turns DSH's per-turn change records into material an editor
 * can diff.
 *
 * DSH serves comparisons as **hunks only** (`workspaceChanges.diff`), while a
 * native diff editor needs two complete texts. So we read the current file
 * from disk and reconstruct the turn-start text by reverse-applying the hunks.
 *
 * That reconstruction is verified line by line: a hunk's context and `+` lines
 * must match the on-disk text exactly, otherwise we return `exact: false`
 * rather than present a plausible-but-wrong baseline.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Refuse to diff anything larger than this; the recorder caps at 2 MiB too. */
const MAX_FILE_BYTES = 4 * 1024 * 1024

/**
 * Rebuild the turn-start text from the turn-end text and its hunks.
 *
 * @param {string} afterText
 * @param {Array<{ newStart: number, lines: string[] }>} hunks
 * @returns {{ text: string | null, exact: boolean }}
 */
export function reconstructBaseline(afterText, hunks) {
  const after = afterText.split('\n')
  /** @type {string[]} */
  const before = []
  let cursor = 0

  for (const hunk of hunks ?? []) {
    const start = Math.max(0, Number(hunk.newStart ?? 1) - 1)
    if (start < cursor) return { text: null, exact: false }

    while (cursor < start) {
      const line = after[cursor]
      if (line === undefined) return { text: null, exact: false }
      before.push(line)
      cursor += 1
    }

    for (const raw of hunk.lines ?? []) {
      const kind = raw.charAt(0)
      const body = raw.slice(1)
      if (kind === '+') {
        if (after[cursor] !== body) return { text: null, exact: false }
        cursor += 1
        continue
      }
      if (kind === '-') {
        before.push(body)
        continue
      }
      if (kind !== ' ' && kind !== '') return { text: null, exact: false }
      if (after[cursor] !== body) return { text: null, exact: false }
      before.push(body)
      cursor += 1
    }
  }

  while (cursor < after.length) {
    const line = after[cursor]
    if (line === undefined) break
    before.push(line)
    cursor += 1
  }

  return { text: before.join('\n'), exact: true }
}

/**
 * Rebuild a file from its turn-end text, undoing the reverted hunks.
 *
 * Reverting one hunk invalidates diff-based reconstruction for the rest, so the
 * bridge keeps the turn-end text and re-derives the whole file from a set of
 * decisions instead of patching line by line. Walking hunks backwards keeps
 * earlier offsets valid.
 *
 * @param {string} turnEndText
 * @param {Array<{ newStart: number, newLines: number, lines: string[] }>} hunks
 * @param {Set<number>} reverted
 * @returns {string}
 */
export function applyReverts(turnEndText, hunks, reverted) {
  const lines = turnEndText.split('\n')
  for (const index of [...reverted].sort((a, b) => b - a)) {
    const hunk = hunks?.[index]
    if (!hunk) continue
    const newSide = (hunk.lines ?? [])
      .filter((line) => line.startsWith(' ') || line.startsWith('+'))
      .map((line) => line.slice(1))
    const oldSide = (hunk.lines ?? [])
      .filter((line) => line.startsWith(' ') || line.startsWith('-'))
      .map((line) => line.slice(1))
    lines.splice(Math.max(0, hunk.newStart - 1), Number(hunk.newLines ?? newSide.length), ...oldSide)
  }
  return lines.join('\n')
}

/**
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 * @param {(message: unknown) => void} [deps.broadcast] Notifies every surface that a decision changed.
 * @param {{ readTurns: (id: string) => Record<string, number>, writeTurn: (id: string, turn: number, seq: number) => void, readEntry: (id: string, turn: number, key: string) => any, writeEntry: (id: string, turn: number, key: string, entry: any) => void }} [deps.store] Durable review state.
 */
export function createReviewService({ ctx, log, broadcast, store }) {
  /** @type {Map<string, Map<number, number>>} sessionId -> turn -> event seq */
  const turns = new Map()
  /**
   * Per-file decisions captured the first time a hunk is touched. The turn-end
   * text is the reference `applyReverts` rebuilds from, and `lastHash` is the
   * write guard against edits made while reviewing.
   *
   * @type {Map<string, { turnEndText: string, baselineText: string, hunks: any[], decisions: Map<number, 'kept'|'reverted'>, lastHash: string }>}
   */
  const working = new Map()

  /**
   * The announcement event's seq is the key every review lookup needs.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {unknown} data
   */
  function remember(sessionId, seq, data) {
    const turn = Number(/** @type {any} */ (data)?.turn)
    if (!Number.isFinite(turn)) return
    let byTurn = turns.get(sessionId)
    if (!byTurn) {
      byTurn = new Map()
      turns.set(sessionId, byTurn)
    }
    byTurn.set(turn, Number(seq))
    store?.writeTurn(sessionId, turn, Number(seq))
  }

  /**
   * Load persisted turns into memory on first use after a reload.
   *
   * @param {any} sessionId
   * @returns {Map<number, number> | undefined}
   */
  function hydratedTurns(sessionId) {
    const existing = turns.get(sessionId)
    if (existing && existing.size > 0) return existing
    const persisted = store?.readTurns(sessionId) ?? {}
    const entries = Object.entries(persisted)
    if (entries.length === 0) return existing
    const map = new Map(entries.map(([key, value]) => [Number(key), Number(value)]))
    turns.set(sessionId, map)
    return map
  }

  /** @param {any} sessionId */
  function forget(sessionId) {
    turns.delete(String(sessionId))
  }

  function reset() {
    turns.clear()
    working.clear()
  }

  /**
   * @param {any} sessionId
   * @param {number | undefined} turn
   * @returns {number}
   */
  function resolveSeq(sessionId, turn) {
    const byTurn = hydratedTurns(sessionId)
    if (!byTurn || byTurn.size === 0) {
      throw Object.assign(
        new Error('No recorded workspace/changes for this session yet. Ask the agent to modify a file first.'),
        { code: 'NO_CHANGES' },
      )
    }
    if (turn === undefined || turn === null) {
      const latest = [...byTurn.keys()].sort((a, b) => a - b).at(-1)
      return /** @type {number} */ (byTurn.get(/** @type {number} */ (latest)))
    }
    const seq = byTurn.get(Number(turn))
    if (seq === undefined) {
      throw Object.assign(new Error(`Turn ${turn} recorded no workspace changes`), { code: 'UNKNOWN_TURN' })
    }
    return seq
  }

  /**
   * The effective turn for a session. Omitted turns mean "the latest one", and
   * that must be resolved to a number before it is used as a cache key —
   * otherwise an omitted turn and an explicit turn address two separate states.
   *
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @returns {number | undefined}
   */
  function resolveTurn(sessionId, turn) {
    const byTurn = hydratedTurns(sessionId)
    if (!byTurn || byTurn.size === 0) return undefined
    if (turn !== undefined && turn !== null && byTurn.has(Number(turn))) return Number(turn)
    return [...byTurn.keys()].sort((a, b) => a - b).at(-1)
  }

  /** @returns {any} */
  function requireRecorder() {
    const service = typeof ctx?.get === 'function' ? ctx.get('workspaceChanges') : undefined
    if (!service || typeof service.summary !== 'function' || typeof service.diff !== 'function') {
      throw Object.assign(
        new Error('This composition mounts no @deepseek-ai/dsh-workspace-changes plugin, so reviews are unavailable.'),
        { code: 'NO_RECORDER' },
      )
    }
    return service
  }

  /**
   * Resolve one changed file to its record and absolute path.
   *
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @param {string} target
   */
  function resolveFile(sessionId, turn, target) {
    const recorder = requireRecorder()
    const seq = resolveSeq(sessionId, turn)
    const raw = recorder.summary(sessionId, seq)
    if (!raw) throw Object.assign(new Error('The change summary is no longer held by the Host'), { code: 'GONE' })

    const index = (raw.files ?? []).findIndex(
      (/** @type {any} */ file) => file.path === target || file.display === target,
    )
    if (index < 0) throw Object.assign(new Error(`No changed file matches ${target}`), { code: 'UNKNOWN_FILE' })

    const file = raw.files[index]
    const absolute = path.isAbsolute(file.path) ? file.path : path.resolve(String(raw.cwd ?? ''), file.path)
    return { recorder, seq, raw, file, index, absolute }
  }

  /**
   * Restore the turn-start text of the listed files.
   *
   * Each write is guarded: the caller echoes the `currentHash` it was shown, so
   * a file edited after the comparison refuses the restore instead of silently
   * discarding the user's work.
   *
   * @param {{ sessionId: string, turn?: number, paths: string[], expected?: Record<string, string>, content?: Record<string, string> }} params
   */
  async function reject({ sessionId, turn, paths, expected, content }) {
    /** @type {Array<{ path: string, restored: boolean, reason?: string }>} */
    const results = []

    for (const target of paths ?? []) {
      try {
        const resolved = resolveFile(sessionId, turn, target)
        const supplied = content?.[target] ?? content?.[resolved.file.path] ?? content?.[resolved.file.display]

        // The client already holds the baseline it displayed (the only thing
        // that survives once the file diverged from its hunks). Writing it is
        // an explicit, user-confirmed force — no hunk reconstruction involved.
        if (supplied !== undefined) {
          fs.writeFileSync(resolved.absolute, supplied, 'utf8')
          results.push({ path: target, restored: true })
          continue
        }

        const onDisk = readText(resolved.absolute)
        const guard = expected?.[target] ?? expected?.[resolved.file.path] ?? expected?.[resolved.file.display]

        // The guard runs BEFORE any reconstruction: a file edited after the
        // comparison must report that fact, not a confusing follow-on error
        // from hunks that no longer line up with the new content.
        if (guard !== undefined && guard !== contentHash(onDisk)) {
          results.push({
            path: target,
            restored: false,
            reason: 'the file changed after this comparison was taken; refusing to overwrite it',
          })
          continue
        }

        const diff = await service.diff({ sessionId, turn, path: target })
        if (diff.kind !== 'text') {
          results.push({ path: target, restored: false, reason: `no line comparison (${diff.kind})` })
          continue
        }
        if (diff.before === false) {
          // A file created in this turn: rejecting means removing it.
          if (fs.existsSync(diff.absolute)) fs.unlinkSync(diff.absolute)
          results.push({ path: target, restored: true })
          continue
        }
        if (!diff.after) {
          results.push({ path: target, restored: false, reason: 'the file no longer exists on disk' })
          continue
        }
        if (diff.baseline === null) {
          results.push({
            path: target,
            restored: false,
            reason: 'the turn-start text could not be verified against the file on disk',
          })
          continue
        }

        fs.writeFileSync(diff.absolute, diff.baseline, 'utf8')
        results.push({ path: target, restored: true })
      } catch (error) {
        results.push({ path: target, restored: false, reason: String(error) })
      }
    }

    return { results }
  }

  /**
   * Capture a file's working state the first time it is touched.
   *
   * This is the only moment the whole-file picture can be derived from hunks:
   * once a block is reverted the file diverges from its turn-end text and
   * diff-based reconstruction stops applying.
   *
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @param {string} target
   */
  async function seed(sessionId, turn, target) {
    const resolved = resolveFile(sessionId, turn, target)
    const key = `${sessionId}::${resolveTurn(sessionId, turn) ?? 'unknown'}::${resolved.file.path}`
    const existing = working.get(key)
    if (existing) return { state: existing, resolved, key, created: false }

    // After a reload the recorder may be gone while the decisions survive.
    const persisted = store?.readEntry(sessionId, resolveTurn(sessionId, turn) ?? 0, resolved.file.path)
    if (persisted && Array.isArray(persisted.hunks)) {
      const state = {
        turnEndText: String(persisted.turnEndText ?? ''),
        baselineText: String(persisted.baselineText ?? ''),
        hunks: persisted.hunks,
        // JSON keys are strings; the lookups use numeric hunk indexes.
        decisions: /** @type {any} */ (
          new Map(Object.entries(persisted.decisions ?? {}).map(([key, value]) => [Number(key), value]))
        ),
        lastHash: String(persisted.lastHash ?? ''),
      }
      working.set(key, state)
      return { state, resolved, key, created: false, restored: true }
    }

    const diff = await service.diff({ sessionId, turn, path: target })
    if (diff.kind !== 'text') return { state: null, resolved, key, created: false, reason: `no line comparison (${diff.kind})` }
    if (diff.baseline === null) {
      return {
        state: null,
        resolved,
        key,
        created: false,
        reason: 'the turn-start text could not be verified against the file on disk',
      }
    }

    const state = {
      turnEndText: readText(resolved.absolute) ?? '',
      baselineText: diff.baseline,
      hunks: diff.hunks ?? [],
      decisions: new Map(),
      lastHash: diff.currentHash,
    }
    working.set(key, state)
    return { state, resolved, key, created: true, diff }
  }

  /**
   * Tell every surface that this turn's decisions changed, so the panel and the
   * editor never show different facts.
   *
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @param {string} [path]
   */
  /**
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @param {string} path
   * @param {any} state
   */
  function persist(sessionId, turn, path, state) {
    store?.writeEntry(sessionId, resolveTurn(sessionId, turn) ?? 0, path, {
      turnEndText: state.turnEndText,
      baselineText: state.baselineText,
      hunks: state.hunks,
      decisions: Object.fromEntries(state.decisions),
      lastHash: state.lastHash,
    })
  }

  /**
   * Tell every surface that this turn's decisions changed.
   *
   * @param {string} sessionId
   * @param {number | undefined} turn
   * @param {string} [path]
   */
  function announce(sessionId, turn, path) {
    try {
      const byTurn = turns.get(sessionId)
      const latest = byTurn && byTurn.size > 0 ? [...byTurn.keys()].sort((a, b) => a - b).at(-1) : 0
      broadcast?.({
        jsonrpc: '2.0',
        method: 'review/updated',
        params: { sessionId, turn: Number(turn ?? latest ?? 0), ...(path ? { path } : {}) },
      })
    } catch (error) {
      log('warn', `could not announce review change: ${String(error)}`)
    }
  }

  /** @param {any} state */
  function counts(state) {
    const kept = [...state.decisions.values()].filter((value) => value === 'kept').length
    const reverted = [...state.decisions.values()].filter((value) => value === 'reverted').length
    return { pending: Math.max(0, state.hunks.length - kept - reverted), kept, reverted }
  }

  /**
   * Mark one block as kept. No disk write: the change is already applied.
   *
   * @param {{ sessionId: string, turn?: number, path: string, index: number }} params
   */
  async function keepHunk({ sessionId, turn, path: target, index }) {
    const seeded = await seed(sessionId, turn, target)
    if (!seeded.state) return { reverted: false, reason: seeded.reason }
    if (!seeded.state.hunks[index]) return { reverted: false, reason: `no hunk at index ${index}` }

    seeded.state.decisions.set(Number(index), 'kept')
    const { pending, kept, reverted } = counts(seeded.state)
    persist(sessionId, turn, seeded.resolved.file.path, seeded.state)
    announce(sessionId, turn, seeded.resolved.file.path)
    return { reverted: true, remaining: pending, counts: { pending, kept, reverted } }
  }

  /**
   * Revert exactly one block, leaving the file's other changes untouched.
   *
   * @param {{ sessionId: string, turn?: number, path: string, index: number, expected?: string }} params
   */
  async function revertHunk({ sessionId, turn, path: target, index, expected }) {
    const seeded = await seed(sessionId, turn, target)
    const state = seeded.state
    if (!state) return { reverted: false, reason: seeded.reason }
    if (!state.hunks[index]) return { reverted: false, reason: `no hunk at index ${index}` }

    if (seeded.created) {
      if (expected !== undefined && expected !== state.lastHash) {
        return { reverted: false, reason: 'the file changed since this comparison was taken; refusing to overwrite it' }
      }
    } else if (contentHash(readText(seeded.resolved.absolute)) !== state.lastHash) {
      // Somebody edited the file after we last wrote it; never overwrite that.
      return { reverted: false, reason: 'the file changed since this block was reverted; refusing to overwrite it' }
    }

    state.decisions.set(Number(index), 'reverted')
    const revertedIndexes = new Set(
      [...state.decisions.entries()].filter(([, value]) => value === 'reverted').map(([key]) => key),
    )
    const next = applyReverts(state.turnEndText, state.hunks, revertedIndexes)
    fs.writeFileSync(seeded.resolved.absolute, next, 'utf8')
    state.lastHash = contentHash(next)

    const { pending, kept, reverted } = counts(state)
    persist(sessionId, turn, seeded.resolved.file.path, seeded.state)
    announce(sessionId, turn, seeded.resolved.file.path)
    return { reverted: true, remaining: pending, counts: { pending, kept, reverted } }
  }

  /**
   * Turn-level aggregate: only *pending* blocks are affected, so an explicit
   * editor decision is never overturned by a later card click.
   *
   * @param {{ sessionId: string, turn?: number, action: 'keep-all' | 'revert-all' }} params
   */
  async function resolve({ sessionId, turn, action }) {
    const resolved = resolveSeq(sessionId, turn)
    const summary = service.summary({ sessionId, turn })
    /** @type {Array<{ path: string, pending: number, kept: number, reverted: number }>} */
    const results = []

    for (const file of summary.files ?? []) {
      const seeded = await seed(sessionId, turn, file.path)
      if (!seeded.state) {
        results.push({ path: file.path, pending: 0, kept: 0, reverted: 0 })
        continue
      }
      const state = seeded.state

      if (action === 'keep-all') {
        for (let index = 0; index < state.hunks.length; index += 1) {
          if (!state.decisions.has(index)) state.decisions.set(index, 'kept')
        }
        results.push({ path: file.path, ...counts(state) })
        continue
      }

      // revert-all: undo every still-pending block in one write.
      const revertedIndexes = new Set(
        [...state.decisions.entries()].filter(([, value]) => value === 'reverted').map(([key]) => key),
      )
      let changed = false
      for (let index = 0; index < state.hunks.length; index += 1) {
        if (state.decisions.has(index)) continue
        state.decisions.set(index, 'reverted')
        revertedIndexes.add(index)
        changed = true
      }
      if (changed) {
        const next = applyReverts(state.turnEndText, state.hunks, revertedIndexes)
        fs.writeFileSync(seeded.resolved.absolute, next, 'utf8')
        state.lastHash = contentHash(next)
      }
      results.push({ path: file.path, ...counts(state) })
      persist(sessionId, turn, file.path, state)
    }

    announce(sessionId, turn)
    return { results }
  }

  /**
   * Per-file decision counts for one turn, seeding files that have no decisions
   * yet so the panel can show real numbers.
   *
   * @param {{ sessionId: string, turn?: number }} params
   */
  async function state({ sessionId, turn }) {
    const summary = service.summary({ sessionId, turn })
    /** @type {Array<{ path: string, display: string, pending: number, kept: number, reverted: number }>} */
    const files = []
    for (const file of summary.files ?? []) {
      const seeded = await seed(sessionId, turn, file.path)
      files.push({
        path: file.path,
        display: String(file.display ?? file.path),
        ...(seeded.state ? counts(seeded.state) : { pending: 0, kept: 0, reverted: 0 }),
      })
    }
    return { sessionId, turn: Number(summary.turn), files }
  }

  /** @type {{ remember: any, forget: any, reset: any, summary: any, diff: any, reject: any, revertHunk: any, keepHunk: any, resolve: any, state: any }} */
  const service = {
    remember,
    forget,
    reset,
    revertHunk,
    keepHunk,
    resolve,
    state,
    reject,

    /**
     * @param {{ sessionId: string, turn?: number }} params
     */
    summary({ sessionId, turn }) {
      const recorder = requireRecorder()
      const seq = resolveSeq(sessionId, turn)
      const raw = recorder.summary(sessionId, seq)
      if (!raw) throw Object.assign(new Error('The change summary is no longer held by the Host'), { code: 'GONE' })

      return {
        sessionId,
        turn: Number(raw.turn),
        cwd: String(raw.cwd ?? ''),
        total: Number(raw.total ?? raw.files?.length ?? 0),
        added: Number(raw.added ?? 0),
        deleted: Number(raw.deleted ?? 0),
        files: (raw.files ?? []).map(mapFile),
      }
    },

    /**
     * @param {{ sessionId: string, turn?: number, path: string }} params
     */
    async diff({ sessionId, turn, path: target }) {
      // Once a file has decisions, hunks no longer describe it: serve the state
      // we own so the editor sees the current truth instead of "unverifiable".
      const key = `${sessionId}::${resolveTurn(sessionId, turn) ?? 'unknown'}::${target}`
      const known = working.get(key)
      if (known) {
        const resolved = resolveFile(sessionId, turn, target)
        const absolute = resolved.absolute
        const current = readText(absolute)
        // What the disk *should* hold given the decisions so far. Comparing
        // against it is how an outside edit (a `git checkout .`, another tool)
        // becomes visible — the cache alone would happily keep decorating.
        const revertedIndexes = new Set(
          [...known.decisions.entries()].filter(([, value]) => value === 'reverted').map(([key]) => key),
        )
        const expectedText =
          revertedIndexes.size === 0 ? known.turnEndText : applyReverts(known.turnEndText, known.hunks, revertedIndexes)
        const exact = contentHash(expectedText) === contentHash(current)
        return {
          path: String(resolved.file.path),
          display: String(resolved.file.display ?? resolved.file.path),
          absolute,
          before: true,
          after: true,
          kind: 'text',
          baseline: known.baselineText,
          current,
          currentHash: contentHash(current),
          hunks: known.hunks.map((hunk, index) => ({
            ...hunk,
            index,
            state: known.decisions.get(index) ?? 'pending',
          })),
          coarse: false,
          exact,
        }
      }

      const recorder = requireRecorder()
      const seq = resolveSeq(sessionId, turn)
      const raw = recorder.summary(sessionId, seq)
      if (!raw) throw Object.assign(new Error('The change summary is no longer held by the Host'), { code: 'GONE' })

      const index = (raw.files ?? []).findIndex(
        (/** @type {any} */ file) => file.path === target || file.display === target,
      )
      if (index < 0) throw Object.assign(new Error(`No changed file matches ${target}`), { code: 'UNKNOWN_FILE' })

      const comparison = await recorder.diff(sessionId, seq, index, new AbortController().signal)
      if (!comparison) throw Object.assign(new Error('The comparison is no longer available'), { code: 'GONE' })

      const file = raw.files[index]
      const display = String(comparison.display ?? file.display ?? file.path)
      const absolute = path.isAbsolute(file.path) ? file.path : path.resolve(String(raw.cwd ?? ''), file.path)

      if (comparison.kind !== 'text') {
        return {
          path: String(file.path),
          display,
          absolute,
          kind: /** @type {'binary' | 'oversized'} */ (comparison.kind),
          baseline: null,
          current: null,
          currentHash: '',
          hunks: [],
          coarse: false,
          exact: false,
        }
      }

      const current = readText(absolute)
      const before = Boolean(comparison.before)
      const after = Boolean(comparison.after)

      // A file that no longer exists has no on-disk side to reconstruct from.
      if (current === null) {
        return {
          path: String(file.path),
          display,
          absolute,
          before,
          after,
          kind: 'text',
          baseline: null,
          current: null,
          currentHash: '',
          hunks: (comparison.hunks ?? []).map((/** @type {any} */ hunk, /** @type {number} */ index) => ({
            ...hunk,
            index,
            state: 'pending',
          })),
          coarse: Boolean(comparison.coarse),
          exact: false,
        }
      }

      // Newly added: the baseline is the empty file, and that is exact.
      if (!before) {
        return {
          path: String(file.path),
          display,
          absolute,
          before,
          after,
          kind: 'text',
          baseline: '',
          current,
          currentHash: contentHash(current),
          hunks: (comparison.hunks ?? []).map((/** @type {any} */ hunk, /** @type {number} */ index) => ({
            ...hunk,
            index,
            state: 'pending',
          })),
          coarse: Boolean(comparison.coarse),
          exact: true,
        }
      }

      const rebuilt = reconstructBaseline(current, comparison.hunks ?? [])
      if (!rebuilt.exact) {
        log('warn', `baseline reconstruction failed for ${display}; reporting it as unverified`)
      }

      return {
        path: String(file.path),
        display,
        absolute,
        before,
        after,
        kind: 'text',
        baseline: rebuilt.text,
        current,
        currentHash: contentHash(current),
        hunks: comparison.hunks ?? [],
        coarse: Boolean(comparison.coarse),
        exact: rebuilt.exact,
      }
    },
  }

  return service
}

/** @param {any} file */
function mapFile(file) {
  return {
    path: String(file.path),
    display: String(file.display ?? file.path),
    insertions: Number(file.added ?? 0),
    deletions: Number(file.deleted ?? 0),
    ...(file.binary ? { binary: true } : {}),
    ...(file.oversized ? { oversized: true } : {}),
  }
}

/**
 * @param {string | null} text
 * @returns {string}
 */
export function contentHash(text) {
  return text === null ? '' : crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * @param {string} absolute
 * @returns {string | null}
 */
function readText(absolute) {
  try {
    const stat = fs.statSync(absolute)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    return fs.readFileSync(absolute, 'utf8')
  } catch {
    return null
  }
}
