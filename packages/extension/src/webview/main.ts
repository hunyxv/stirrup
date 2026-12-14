/**
 * Webview renderer.
 *
 * Runs in the browser context so Markdown + sanitization can use real DOM APIs.
 * The extension host only sends structured entries — it never sends HTML.
 */
import DOMPurify from 'dompurify'
import { marked } from 'marked'

marked.setOptions({ gfm: true, breaks: true })

type EntryKind = 'user' | 'info' | 'error' | 'assistant' | 'tool' | 'approval' | 'changes'

interface ChangedFile {
  path: string
  display: string
  insertions: number
  deletions: number
  binary?: boolean
  oversized?: boolean
}

interface ChangesEntry {
  turn: number
  total: number
  added: number
  deleted: number
  files: ChangedFile[]
}

interface Entry {
  kind: EntryKind
  text?: string
  requestId?: string
  changes?: ChangesEntry
  callId?: string
  name?: string
  args?: string
  status?: 'running' | 'ok' | 'error'
  result?: string
}

interface VsCodeApi {
  postMessage(message: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi

const api = acquireVsCodeApi()

const logElement = document.getElementById('log') as HTMLDivElement
const dotElement = document.getElementById('dot') as HTMLSpanElement
const detailElement = document.getElementById('detail') as HTMLSpanElement
const inputElement = document.getElementById('input') as HTMLTextAreaElement

window.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as
    | { type: 'state'; state: { status: string; detail: string } }
    | { type: 'entry'; entry: Entry }
    | { type: 'tool'; callId: string; status: 'ok' | 'error'; result?: string }
    | { type: 'approval-resolved'; requestId: string; outcome: string }
    | {
        type: 'change-resolved'
        turn: number
        path: string
        action: 'accept' | 'reject'
        ok: boolean
        reason?: string
      }
    | { type: 'clear' }

  if (message.type === 'state') {
    dotElement.className = message.state.status
    detailElement.textContent = message.state.detail
    detailElement.title = message.state.detail
    return
  }
  if (message.type === 'entry') {
    addEntry(message.entry)
    return
  }
  if (message.type === 'tool') {
    resolveTool(message.callId, message.status, message.result)
    return
  }
  if (message.type === 'change-resolved') {
    markChange(message.turn, message.path, message.action, message.ok, message.reason)
    return
  }
  if (message.type === 'approval-resolved') {
    finalizeApproval(message.requestId, message.outcome)
    return
  }
  if (message.type === 'clear') {
    logElement.replaceChildren()
  }
})

function scrollToEnd(): void {
  logElement.scrollTop = logElement.scrollHeight
}

function addEntry(entry: Entry): void {
  const row = document.createElement('div')
  row.className = `row ${entry.kind}`

  switch (entry.kind) {
    case 'user': {
      row.textContent = `> ${entry.text ?? ''}`
      break
    }
    case 'assistant': {
      const body = document.createElement('div')
      body.className = 'markdown'
      // Model output is untrusted: render, then sanitize.
      body.innerHTML = DOMPurify.sanitize(marked.parse(entry.text ?? '', { async: false }) as string, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'],
        FORBID_ATTR: ['style', 'srcset'],
      })
      // Keep links inert: clicking must not navigate the webview away.
      for (const anchor of body.querySelectorAll('a')) {
        anchor.setAttribute('title', anchor.getAttribute('href') ?? '')
        anchor.setAttribute('href', '#')
        anchor.addEventListener('click', (click: MouseEvent) => {
          click.preventDefault()
          logLink((anchor as HTMLAnchorElement).title)
        })
      }
      row.appendChild(body)
      break
    }
    case 'tool': {
      row.appendChild(buildToolCard(entry))
      break
    }
    case 'approval': {
      row.appendChild(buildApprovalCard(entry))
      break
    }
    case 'changes': {
      row.appendChild(buildChangesCard(entry.changes))
      break
    }
    default: {
      row.textContent = entry.text ?? ''
    }
  }

  logElement.appendChild(row)
  scrollToEnd()
}

function buildChangesCard(changes: ChangesEntry | undefined): HTMLElement {
  const card = document.createElement('details')
  card.className = 'changes-card'
  card.open = true

  const summary = document.createElement('summary')
  const omitted = changes && changes.total > changes.files.length ? ` of ${changes.total}` : ''
  summary.textContent =
    `${changes?.files.length ?? 0}${omitted} file(s) changed` +
    (changes ? `  +${changes.added} −${changes.deleted}` : '')
  card.appendChild(summary)

  for (const file of changes?.files ?? []) {
    const row = document.createElement('button')
    row.className = 'change-row'
    row.title = `${file.display} — click to open the diff`

    const name = document.createElement('span')
    name.className = 'change-name'
    name.textContent = file.display

    const counts = document.createElement('span')
    counts.className = 'change-counts'
    if (file.binary || file.oversized) {
      counts.textContent = file.binary ? 'binary' : 'too large'
    } else {
      const plus = document.createElement('span')
      plus.className = 'change-plus'
      plus.textContent = `+${file.insertions}`
      const minus = document.createElement('span')
      minus.className = 'change-minus'
      minus.textContent = ` −${file.deletions}`
      counts.append(plus, minus)
    }

    const actions = document.createElement('span')
    actions.className = 'change-actions'
    const accept = document.createElement('button')
    accept.textContent = '✓'
    accept.title = 'Accept this change (keep the file as it is)'
    accept.addEventListener('click', (event) => {
      event.stopPropagation()
      api.postMessage({ type: 'reviewAction', action: 'accept', path: file.path, turn: changes?.turn })
    })
    const reject = document.createElement('button')
    reject.textContent = '✗'
    reject.title = 'Reject: restore this file to its turn-start content'
    reject.addEventListener('click', (event) => {
      event.stopPropagation()
      api.postMessage({ type: 'reviewAction', action: 'reject', path: file.path, turn: changes?.turn })
    })
    actions.append(accept, reject)

    // Two turns can touch the same file, so a path alone is not an identity.
    supersedeRows(file.path)
    row.dataset.path = file.path
    row.dataset.key = `${changes?.turn ?? 0}::${file.path}`
    row.append(name, counts, actions)
    row.addEventListener('click', () => {
      api.postMessage({ type: 'openDiff', path: file.path, turn: changes?.turn })
    })
    card.appendChild(row)
  }

  return card
}

/**
 * An newer turn's card describes the same file, so any earlier row for it can
 * no longer be trusted: its comparison predates the current file content.
 */
function supersedeRows(path: string): void {
  const rows = logElement.querySelectorAll<HTMLElement>(`.change-row[data-path="${CSS.escape(path)}"]`)
  for (const row of rows) {
    if (row.classList.contains('resolved')) continue
    row.querySelector('.change-actions')?.remove()
    row.classList.add('resolved')
    const state = document.createElement('span')
    state.className = 'change-state'
    state.textContent = '— superseded'
    state.title = 'A later turn changed this file; this comparison is history only.'
    row.appendChild(state)
  }
}

function markChange(
  turn: number,
  path: string,
  action: 'accept' | 'reject',
  ok: boolean,
  reason?: string,
): void {
  const row = logElement.querySelector<HTMLElement>(
    `.change-row[data-key="${CSS.escape(`${turn}::${path}`)}"]`,
  )
  if (!row) return

  const actions = row.querySelector('.change-actions')
  actions?.remove()
  row.classList.add('resolved')

  const state = document.createElement('span')
  state.className = 'change-state'
  state.textContent = !ok ? '✗ failed' : action === 'accept' ? '✓ kept' : '↺ reverted'
  state.title = reason ?? ''
  row.appendChild(state)

  if (!ok && reason) {
    const note = document.createElement('div')
    note.className = 'row error'
    note.textContent = `${path}: ${reason}`
    logElement.appendChild(note)
    scrollToEnd()
  }
}

function buildApprovalCard(entry: Entry): HTMLElement {
  const card = document.createElement('div')
  card.className = 'approval-card'
  card.dataset.requestId = entry.requestId ?? ''

  const text = document.createElement('div')
  text.className = 'approval-text'
  text.textContent = entry.text ?? 'Approval required'
  card.appendChild(text)

  const actions = document.createElement('div')
  actions.className = 'approval-actions'

  const allow = document.createElement('button')
  allow.textContent = 'Allow once'
  allow.addEventListener('click', () => {
    answer(entry.requestId ?? '', 'allowed-once')
  })

  const deny = document.createElement('button')
  deny.className = 'secondary'
  deny.textContent = 'Reject'
  deny.addEventListener('click', () => {
    answer(entry.requestId ?? '', 'rejected')
  })

  actions.append(allow, deny)
  card.appendChild(actions)
  return card
}

function answer(requestId: string, outcome: 'allowed-once' | 'rejected' | 'cancelled'): void {
  // Optimistically lock the card: a double click must not send two decisions.
  finalizeApproval(requestId, outcome)
  api.postMessage({ type: 'approval', requestId, outcome })
}

function finalizeApproval(requestId: string, outcome: string): void {
  const card = logElement.querySelector<HTMLElement>(`.approval-card[data-request-id="${CSS.escape(requestId)}"]`)
  if (!card || card.classList.contains('done')) return
  card.classList.add('done')
  const actions = card.querySelector('.approval-actions')
  actions?.remove()
  const resolved = document.createElement('div')
  resolved.className = 'resolved'
  resolved.textContent =
    outcome === 'allowed-once' ? '✓ allowed once' : outcome === 'rejected' ? '✗ rejected' : `— ${outcome}`
  card.appendChild(resolved)
  scrollToEnd()
}

function logLink(href: string): void {
  // Paths are handled by the extension later (open file at line); until then
  // surface the target instead of navigating.
  const note = document.createElement('div')
  note.className = 'row info'
  note.textContent = `↗ ${href}`
  logElement.appendChild(note)
  scrollToEnd()
}

function buildToolCard(entry: Entry): HTMLElement {
  const card = document.createElement('details')
  card.className = 'card'
  card.dataset.callId = entry.callId ?? ''

  const summary = document.createElement('summary')
  const title = document.createElement('span')
  title.className = 'card-title'
  title.textContent = `⚙ ${entry.name ?? 'tool'}`
  const hint = document.createElement('span')
  hint.className = 'card-hint'
  hint.textContent = summarizeArgs(entry.args)
  const status = document.createElement('span')
  status.className = 'card-status running'
  status.textContent = '…'
  summary.append(title, hint, status)
  card.appendChild(summary)

  const body = document.createElement('div')
  body.className = 'card-body'
  if (entry.args) {
    body.appendChild(labeledBlock('arguments', prettyArgs(entry.args)))
  }
  const resultBlock = labeledBlock('result', entry.result ?? '')
  resultBlock.classList.add('result-block')
  if (entry.result) resultBlock.hidden = false
  else resultBlock.hidden = true
  body.appendChild(resultBlock)
  card.appendChild(body)
  return card
}

function labeledBlock(label: string, text: string): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.className = 'block'
  const heading = document.createElement('div')
  heading.className = 'block-label'
  heading.textContent = label
  const pre = document.createElement('pre')
  pre.textContent = text
  wrapper.append(heading, pre)
  return wrapper
}

function resolveTool(callId: string, status: 'ok' | 'error', result?: string): void {
  const card = logElement.querySelector<HTMLDetailsElement>(`details[data-call-id="${CSS.escape(callId)}"]`)
  if (!card) return
  const badge = card.querySelector('.card-status')
  if (badge) {
    badge.className = `card-status ${status}`
    badge.textContent = status === 'ok' ? '✓' : '✗'
  }
  const block = card.querySelector<HTMLElement>('.result-block')
  if (block) {
    const pre = block.querySelector('pre')
    if (pre) pre.textContent = result ?? ''
    block.hidden = false
  }
  scrollToEnd()
}

/** The model sends `arguments` as a raw JSON string; show the useful bits. */
function summarizeArgs(raw: string | undefined): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const parts: string[] = []
    for (const [key, value] of Object.entries(parsed)) {
      if (parts.length >= 2) break
      if (typeof value === 'string') parts.push(`${key}: ${truncate(value, 60)}`)
      else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}: ${value}`)
    }
    return parts.join('  ')
  } catch {
    return truncate(raw, 60)
  }
}

function prettyArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

document.getElementById('send')?.addEventListener('click', () => {
  send()
})

document.getElementById('stop')?.addEventListener('click', () => {
  api.postMessage({ type: 'stop' })
})

document.getElementById('reconnect')?.addEventListener('click', () => {
  api.postMessage({ type: 'reconnect' })
})

document.getElementById('doctor')?.addEventListener('click', () => {
  api.postMessage({ type: 'doctor' })
})

inputElement.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    send()
  }
})

function send(): void {
  const text = inputElement.value.trim()
  if (!text) return
  addEntry({ kind: 'user', text })
  api.postMessage({ type: 'prompt', text })
  inputElement.value = ''
}
