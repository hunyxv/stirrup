#!/usr/bin/env node
/**
 * Live probe against a running bridge.
 *
 * Connects over the UDS, creates a session, sends one prompt, and prints the
 * event stream. This is the fastest way to tell "is the bridge broken?" from
 * "is the model route broken?" without launching VS Code.
 *
 *   node scripts/probe.mjs
 *   node scripts/probe.mjs --cwd ~/Projects/foo --prompt "解释这个仓库" --seconds 120
 *   node scripts/probe.mjs --model deepseek-official/deepseek-v4-pro
 *
 * Not part of the product; no dependency on the extension.
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    prompt: '只回复两个字：收到',
    model: 'deepseek-official/deepseek-v4-pro',
    seconds: 90,
    socket: undefined,
    dumpAll: false,
    approve: false,
    review: false,
    answer: false,
  }
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    const value = argv[i + 1]
    if (key === '--cwd') (options.cwd = path.resolve(value)), (i += 1)
    else if (key === '--prompt') (options.prompt = value), (i += 1)
    else if (key === '--model') (options.model = value), (i += 1)
    else if (key === '--seconds') (options.seconds = Number(value)), (i += 1)
    else if (key === '--socket') (options.socket = value), (i += 1)
    else if (key === '--approve') options.approve = true
    else if (key === '--review') options.review = true
    else if (key === '--answer') options.answer = true
    else if (key === '--dump-all') options.dumpAll = true
  }
  return options
}

const options = parseArgs(process.argv)
/** Synchronous output: a killed probe must not lose its diagnostics. */
const say = (line) => fs.writeSync(1, `${line}\n`)

const socketPath =
  options.socket || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'stirrup', 'bridge.sock')
// `--model none` omits the route so the bridge falls back to the host default.
const [provider, model] =
  options.model === 'none' ? [undefined, undefined] : options.model.includes('/') ? options.model.split('/') : [undefined, undefined]

const socket = net.connect(socketPath)
socket.setEncoding('utf8')

let buffer = ''
const events = []
const pending = new Map()
let nextId = 0
let sawTurnEnd = false

socket.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.id !== undefined) {
      const resolve = pending.get(message.id)
      if (resolve) {
        pending.delete(message.id)
        resolve(message)
      }
      continue
    }
    events.push(message)
    if (message.params?.type === 'turn/end') sawTurnEnd = true
    if (message.method === 'question/ask') {
      const requestId = message.params?.requestId
      const questions = message.params?.questions ?? []
      say(`question   ${questions.map((/** @type {any} */ q) => q.question).join(' | ')}`)
      if (options.answer && requestId) {
        const answers = questions.map((/** @type {any} */ q) => ({
          id: String(q.id),
          selected: q.options?.[0] ? [String(q.options[0].label)] : [],
        }))
        say(`answering  ${JSON.stringify(answers)}`)
        void request('question/respond', { requestId, answers })
      }
    }
    if (message.method === 'approval/request') {
      const requestId = message.params?.requestId
      say(`approval   ${message.params?.toolName} — ${message.params?.reason ?? 'no reason'}`)
      if (options.approve && requestId) {
        void request('approval/respond', { requestId, outcome: 'allowed-once' })
      }
    }
  }
})

socket.on('error', (error) => {
  say(`socket error: ${error.message}`)
  process.exit(1)
})

function request(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, resolve)
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`${method} timed out`))
    }, 120_000)
  })
}

const show = (value) => (value === undefined || value === null ? String(value) : JSON.stringify(value).slice(0, 460))

await new Promise((resolve) => socket.once('connect', resolve))
say(`connected  ${socketPath}`)

const init = await request('initialize', {
  clientInfo: { name: 'stirrup-probe', version: '0' },
  protocolVersion: 1,
  workspace: { rootUri: `file://${options.cwd}` },
})
say(`bridge     ${init.result.serverInfo.version}  protocol v${init.result.protocolVersion}`)
say(`adapter    ${init.result.adapter}   dsh ${init.result.dsh.version ?? 'unknown'}`)
say(`caps       ${Object.entries(init.result.capabilities)
  .filter(([, value]) => value)
  .map(([key]) => key)
  .join(', ')}`)

const created = await request('session/create', {
  cwd: options.cwd,
  ...(provider && model ? { model: { provider, model } } : {}),
})
if (created.error) {
  say(`session/create failed: ${created.error.message}`)
  socket.end()
  process.exit(1)
}
const sessionId = created.result.sessionId
say(`session    ${sessionId}`)

socket.write(
  `${JSON.stringify({
    jsonrpc: '2.0',
    method: 'context/update',
    params: {
      activeFile: { path: path.join(options.cwd, 'README.md'), languageId: 'markdown', selection: [[0, 3]] },
      openEditors: [path.join(options.cwd, 'README.md')],
      updatedAt: Date.now(),
    },
  })}\n`,
)

const prompted = await request('session/prompt', {
  sessionId,
  content: [{ type: 'text', text: options.prompt }],
})
if (prompted.error) {
  say(`session/prompt failed: ${prompted.error.message}`)
  socket.end()
  process.exit(1)
}
say(`prompt     queued as ${prompted.result.messageId}`)

const deadline = Date.now() + options.seconds * 1000
while (Date.now() < deadline && !sawTurnEnd) await new Promise((r) => setTimeout(r, 200))

const counts = {}
for (const event of events) {
  const key = event.params?.type ?? event.method
  counts[key] = (counts[key] ?? 0) + 1
}

say('\n--- event counts ---')
for (const [type, count] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
  say(`  ${String(count).padStart(3)}  ${type}`)
}

if (options.dumpAll) {
  say('\n--- every event (raw, truncated) ---')
  for (const [index, event] of events.entries()) {
    const payload = JSON.stringify(event.params?.data ?? null) ?? 'null'
    say(`${index} ${event.params?.type} → ${payload.slice(0, 700)}`)
  }
}

say('\n--- user messages ---')
for (const event of events) {
  if (event.params?.type !== 'user/message') continue
  const data = event.params?.data ?? {}
  const source = data.source?.kind ?? '?'
  const text = data.content?.map((block) => block.text ?? '').join('') ?? ''
  say(`  [${source}] ${text.replace(/\s+/g, ' ').slice(0, 160)}`)
}

say('\n--- failures and endings ---')
for (const event of events) {
  const type = String(event.params?.type ?? '')
  if (!/retry|error|turn\/end/.test(type)) continue
  say(`  ${type} → ${show(event.params?.data)}`)
}

/**
 * `assistant/attempt` carries a transient `stream`; `assistant/message` carries
 * the committed message. Prefer the committed one — it is the replay truth.
 */
const assistantText = events
  .filter((event) => String(event.params?.type ?? '').startsWith('assistant/'))
  .map((event) => {
    const data = event.params?.data ?? {}
    if (Array.isArray(data.message?.content)) {
      return data.message.content.map((block) => block.text ?? '').join('')
    }
    if (Array.isArray(data.content)) return data.content.map((block) => block.text ?? '').join('')
    const chunk = data.stream?.find((entry) => entry.type === 'chunk')?.chunk
    return chunk?.text ?? ''
  })
  .filter(Boolean)
  .join('')

if (assistantText) {
  say('\n--- assistant ---')
  say(`  ${assistantText.slice(0, 800)}`)
}

if (options.review) {
  say('\n--- review ---')
  const summary = await request('review/summary', { sessionId }).catch((error) => ({ error: { message: String(error) } }))
  if (summary.error) {
    say(`  summary failed: ${summary.error.message}`)
  } else {
    const result = summary.result
    say(`  turn=${result.turn} total=${result.total} +${result.added}/-${result.deleted} cwd=${result.cwd}`)
    for (const file of result.files.slice(0, 4)) {
      say(`  file ${file.display} +${file.insertions}/-${file.deletions}`)
      const diff = await request('review/diff', { sessionId, path: file.path }).catch((error) => ({
        error: { message: String(error) },
      }))
      if (diff.error) {
        say(`    diff failed: ${diff.error.message}`)
        continue
      }
      const r = diff.result
      say(
        `    kind=${r.kind} exact=${r.exact} coarse=${r.coarse} ` +
          `baseline=${r.baseline === null ? 'null' : `${r.baseline.length}B`} ` +
          `current=${r.current === null ? 'null' : `${r.current.length}B`} hunks=${r.hunks.length}`,
      )
      if (r.exact && typeof r.baseline === 'string') {
        const target = path.join(os.tmpdir(), `stirrup-baseline-${path.basename(r.display)}`)
        fs.writeFileSync(target, r.baseline)
        say(`    baseline → ${target}`)
      }
    }
  }
}

say(`\nturnEnded=${sawTurnEnd}  events=${events.length}`)
// Fire-and-forget: blocking here would swallow the buffered report on kill.
void request('session/cancel', { sessionId }).catch(() => {})
socket.end()
process.exit(sawTurnEnd ? 0 : 2)
