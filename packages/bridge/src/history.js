// @ts-check
/**
 * Session transcript store.
 *
 * `ctx.sessions.get/list()` only expose sessions that are live in the current
 * process, so after a Desktop restart nothing is listable and the panel has no
 * way to offer "continue where we left off". This keeps a small, self-owned
 * index plus a pruned transcript per session, under the bridge's own directory.
 *
 * Only wire-relevant events are stored, and payloads are reduced: the raw event
 * stream carries the full tool catalogue and model replay state, which we
 * neither need nor want on disk twice.
 */

import fs from 'node:fs'
import path from 'node:path'

/** Keep transcripts bounded; the panel only replays the tail. */
const MAX_EVENTS = 400
const MAX_TEXT = 4000

/**
 * @param {object} deps
 * @param {string} deps.dir   the bridge's private directory (`~/.dsh/stirrup`)
 * @param {(level: 'info'|'warn'|'error', message: string) => void} deps.log
 */
export function createHistoryStore({ dir, log }) {
  const root = path.join(dir, 'sessions')

  /** @param {string} sessionId */
  const sessionDir = (sessionId) => path.join(root, sessionId)

  /** @param {string} sessionId */
  const metaPath = (sessionId) => path.join(sessionDir(sessionId), 'meta.json')
  /** @param {string} sessionId */
  const eventsPath = (sessionId) => path.join(sessionDir(sessionId), 'events.jsonl')

  /** @param {string} text */
  function clamp(text) {
    const value = String(text ?? '')
    return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value
  }

  /**
   * Reduce one session event to what a transcript actually needs.
   *
   * @param {string} type
   * @param {any} data
   * @returns {{ type: string, data: any } | null}
   */
  function project(type, data) {
    switch (type) {
      case 'user/message': {
        const source = data?.source?.kind ?? 'user'
        // Injected context (runtime, skills, editor snapshot) is noise in a transcript.
        if (source !== 'user') return null
        const text = (data?.content ?? [])
          .filter((/** @type {any} */ block) => block?.type === 'text')
          .map((/** @type {any} */ block) => clamp(block.text))
          .join('\n')
        return text ? { type, data: { text } } : null
      }
      case 'assistant/message': {
        const blocks = data?.message?.content ?? []
        const text = blocks
          .filter((/** @type {any} */ block) => block?.type === 'text')
          .map((/** @type {any} */ block) => clamp(block.text))
          .join('\n')
        const toolCalls = blocks
          .filter((/** @type {any} */ block) => block?.type === 'tool-call')
          .map((/** @type {any} */ block) => ({
            callId: String(block.id),
            name: String(block.name),
            arguments: clamp(block.arguments),
          }))
        return text || toolCalls.length ? { type, data: { text, toolCalls } } : null
      }
      case 'tool/result': {
        const message = data?.message ?? {}
        const text = (message.content ?? [])
          .filter((/** @type {any} */ block) => block?.type === 'text')
          .map((/** @type {any} */ block) => clamp(block.text))
          .join('\n')
        return {
          type,
          data: {
            callId: String(message.toolCallId ?? ''),
            isError: message.isError === true,
            text,
          },
        }
      }
      case 'turn/end':
        return { type, data: { turn: data?.turn, reason: data?.reason ?? null } }
      case 'session/title':
        return typeof data?.title === 'string' ? { type, data: { title: clamp(data.title) } } : null
      case 'workspace/changes':
        return { type, data: { turn: data?.turn } }
      default:
        return null
    }
  }

  return {
    /**
     * Append one event to the transcript and refresh the index.
     *
     * @param {string} sessionId
     * @param {number} seq
     * @param {string} type
     * @param {any} data
     */
    record(sessionId, seq, type, data) {
      let projected
      try {
        projected = project(type, data)
      } catch {
        return
      }
      if (!projected) return

      try {
        fs.mkdirSync(sessionDir(sessionId), { recursive: true, mode: 0o700 })
        fs.appendFileSync(eventsPath(sessionId), `${JSON.stringify({ seq, ...projected })}\n`)

        const meta = readMeta(sessionId) ?? { sessionId, title: null, cwd: null, createdAt: Date.now(), turns: 0 }
        meta.updatedAt = Date.now()
        if (projected.type === 'session/title') meta.title = projected.data.title
        if (projected.type === 'turn/end') meta.turns = Math.max(Number(meta.turns ?? 0), Number(projected.data.turn ?? 0))
        fs.writeFileSync(metaPath(sessionId), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
      } catch (error) {
        log('warn', `could not record transcript for ${sessionId}: ${String(error)}`)
      }
    },

    /**
     * Sessions the editor can resume, newest first.
     *
     * @param {number} [limit]
     */
    list(limit = 20) {
      /** @type {any[]} */
      const entries = []
      let names = []
      try {
        names = fs.readdirSync(root)
      } catch {
        return entries
      }
      for (const name of names) {
        const meta = readMeta(name)
        if (meta) entries.push(meta)
      }
      return entries.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0)).slice(0, limit)
    },

    /**
     * The stored tail of one session's transcript.
     *
     * @param {string} sessionId
     * @param {number} [limit]
     */
    read(sessionId, limit = MAX_EVENTS) {
      let raw = ''
      try {
        raw = fs.readFileSync(eventsPath(sessionId), 'utf8')
      } catch {
        return { sessionId, meta: readMeta(sessionId), events: [] }
      }
      const events = raw
        .split('\n')
        .filter(Boolean)
        .slice(-limit)
        .map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return null
          }
        })
        .filter(Boolean)
      return { sessionId, meta: readMeta(sessionId), events }
    },

    /**
     * Rename a session in its stored metadata.
     *
     * @param {string} sessionId
     * @param {string} title
     */
    rename(sessionId, title) {
      const meta = readMeta(sessionId)
      if (!meta) return false
      this.remember(sessionId, { title: String(title).slice(0, 120) })
      return true
    },

    /**
     * Delete a session's directory: transcript, meta, review state, snapshots.
     *
     * @param {string} sessionId
     */
    remove(sessionId) {
      try {
        fs.rmSync(sessionDir(sessionId), { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    },

    /** @param {string} sessionId @returns {any} */
    meta(sessionId) {
      return readMeta(sessionId)
    },

    /** @param {string} sessionId */
    remember(sessionId, meta = {}) {
      try {
        fs.mkdirSync(sessionDir(sessionId), { recursive: true, mode: 0o700 })
        const existing = readMeta(sessionId) ?? {
          sessionId,
          title: null,
          cwd: null,
          createdAt: Date.now(),
          turns: 0,
        }
        fs.writeFileSync(
          metaPath(sessionId),
          `${JSON.stringify({ ...existing, ...meta, sessionId, updatedAt: Date.now() }, null, 2)}\n`,
          { mode: 0o600 },
        )
      } catch {
        /* a missing index entry only costs a list row */
      }
    },
  }

  /** @param {string} sessionId */
  function readMeta(sessionId) {
    try {
      return JSON.parse(fs.readFileSync(metaPath(sessionId), 'utf8'))
    } catch {
      return null
    }
  }
}
