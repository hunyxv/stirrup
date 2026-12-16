/**
 * Webview renderer.
 *
 * Runs in the browser context so Markdown + sanitization can use real DOM APIs.
 * The extension host only sends structured entries — it never sends HTML.
 */
import DOMPurify from 'dompurify'
import { marked } from 'marked'

marked.setOptions({ gfm: true, breaks: true })

type EntryKind =
  | 'user'
  | 'info'
  | 'error'
  | 'assistant'
  | 'thinking'
  | 'retry'
  | 'tool'
  | 'approval'
  | 'question'
  | 'sessions'
  | 'checkpoints'
  | 'changes'
  | 'hunks'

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
  /** Per-file decision counts from the bridge. */
  state?: Array<{ path: string; pending: number; kept: number; reverted: number }>
}

interface QuestionEntry {
  requestId: string
  questions: Array<{
    id: string
    question: string
    detail?: string
    header?: string
    multiSelect?: boolean
    options?: Array<{ label: string; description?: string }>
  }>
}

interface SessionsEntry {
  sessions: Array<{ sessionId: string; title: string; cwd: string; updatedAt: number; turns?: number; live?: boolean }>
}

interface CheckpointsEntry {
  turns: Array<{ turn: number; files: number; capturedAt: number; turnEndSeq?: number }>
  messages?: Array<{ seq: number; turn: number; at: number; preview: string; files: number }>
}

interface HunkView {
  index: number
  state: 'pending' | 'kept' | 'reverted'
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

interface HunksEntry {
  id: string
  turn: number
  path: string
  display: string
  hunks: HunkView[]
  message?: string
}

interface Entry {
  kind: EntryKind
  hunks?: HunksEntry
  checkpoints?: CheckpointsEntry
  sessions?: SessionsEntry
  question?: QuestionEntry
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
const IDLE_PLACEHOLDER = '让 DSH Agent 做点什么…（Enter 发送，Shift+Enter 换行）'
const RUNNING_PLACEHOLDER = '运行中……继续输入会注入下一步（Enter 发送）'

/** Live partial answers, keyed by attempt id. */
const streamElements = new Map<string, HTMLElement>()

function onStreamDelta(id: string, text: string): void {
  let row = streamElements.get(id)
  if (!row) {
    row = document.createElement('div')
    row.className = 'entry assistant streaming'
    const body = document.createElement('div')
    body.className = 'markdown stream-text'
    row.appendChild(body)
    logElement.appendChild(row)
    streamElements.set(id, row)
  }
  const body = row.firstElementChild as HTMLElement | null
  if (body) body.textContent = (body.textContent ?? '') + text
  if (pinnedToEnd) scrollToEnd()
}

/** Show a baseline: a client that reconnected mid-attempt starts from this text. */
function onStreamSet(id: string, text: string): void {
  let row = streamElements.get(id)
  if (!row) {
    row = document.createElement('div')
    row.className = 'entry assistant streaming'
    const body = document.createElement('div')
    body.className = 'markdown stream-text'
    row.appendChild(body)
    logElement.appendChild(row)
    streamElements.set(id, row)
  }
  const body = row.firstElementChild as HTMLElement | null
  if (body) body.textContent = text
  if (pinnedToEnd) scrollToEnd()
}

function removeStream(id: string): void {
  const row = streamElements.get(id)
  if (!row) return
  row.remove()
  streamElements.delete(id)
}

function clearStreams(): void {
  for (const row of streamElements.values()) row.remove()
  streamElements.clear()
}

interface PendingImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  data: string
  name?: string
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const pendingImages: PendingImage[] = []
const attachmentsElement = document.getElementById('attachments') as HTMLDivElement
const composerElement = document.getElementById('composer') as HTMLDivElement
const mentionPopup = document.createElement('div')
mentionPopup.id = 'mention-popup'
composerElement.appendChild(mentionPopup)

function renderAttachments(): void {
  attachmentsElement.replaceChildren()
  pendingImages.forEach((image, index) => {
    const chip = document.createElement('span')
    chip.className = 'attachment-chip'
    const preview = document.createElement('img')
    preview.src = `data:${image.mediaType};base64,${image.data}`
    preview.alt = image.name ?? 'image'
    const name = document.createElement('span')
    name.textContent = image.name ?? `图片 ${index + 1}`
    const remove = document.createElement('button')
    remove.textContent = '✕'
    remove.title = '移除图片'
    remove.addEventListener('click', () => {
      pendingImages.splice(index, 1)
      renderAttachments()
    })
    chip.append(preview, name, remove)
    attachmentsElement.appendChild(chip)
  })
}

function addImageFile(file: File): void {
  if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) return
  const reader = new FileReader()
  reader.onload = () => {
    const result = typeof reader.result === 'string' ? reader.result : ''
    const comma = result.indexOf(',')
    const data = comma >= 0 ? result.slice(comma + 1) : result
    if (!data) return
    pendingImages.push({
      mediaType: file.type as PendingImage['mediaType'],
      data,
      ...(file.name ? { name: file.name } : {}),
    })
    renderAttachments()
  }
  reader.readAsDataURL(file)
}

inputElement.addEventListener('paste', (event: ClipboardEvent) => {
  const items = Array.from(event.clipboardData?.items ?? [])
  let gotImage = false
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) {
        addImageFile(file)
        gotImage = true
      }
    }
  }
  if (gotImage) event.preventDefault()
})

composerElement.addEventListener('dragover', (event) => event.preventDefault())
composerElement.addEventListener('drop', (event) => {
  const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
  if (files.length === 0) return
  event.preventDefault()
  for (const file of files) addImageFile(file)
})

/** Sent prompts, recalled with ArrowUp/ArrowDown. */
const promptHistory: string[] = []
let historyIndex = -1
let draftBeforeHistory = ''

function resetHistoryNavigation(): void {
  historyIndex = -1
  draftBeforeHistory = ''
}

function recallHistory(direction: -1 | 1): boolean {
  if (promptHistory.length === 0) return false
  if (historyIndex === -1) {
    if (direction === 1) return false
    draftBeforeHistory = inputElement.value
    historyIndex = promptHistory.length
  }
  const next = historyIndex + direction
  if (next >= promptHistory.length) {
    historyIndex = -1
    inputElement.value = draftBeforeHistory
  } else if (next < 0) {
    return false
  } else {
    historyIndex = next
    inputElement.value = promptHistory[next] ?? ''
  }
  inputElement.setSelectionRange(inputElement.value.length, inputElement.value.length)
  return true
}

document.getElementById('new')?.addEventListener('click', () => {
  api.postMessage({ type: 'newSession' })
})

document.getElementById('model')?.addEventListener('click', () => {
  api.postMessage({ type: 'selectModel' })
})

document.getElementById('rollback')?.addEventListener('click', () => {
  api.postMessage({ type: 'checkpoints', open: true })
})

logElement.addEventListener('scroll', () => {
  const distance = logElement.scrollHeight - logElement.scrollTop - logElement.clientHeight
  pinnedToEnd = distance < 48
})

// Switching away from the view and back re-lays out the flex column. If the
// reader was at the newest entry, keep them there rather than stranding them.
new ResizeObserver(() => {
  if (pinnedToEnd) scrollToEnd()
}).observe(logElement)

window.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as
    | { type: 'state'; state: { status: string; detail: string } }
    | { type: 'entry'; entry: Entry }
    | { type: 'stream'; id: string; kind: string; text: string }
    | { type: 'streamSet'; id: string; text: string }
    | { type: 'streamEnd'; id?: string }
    | { type: 'running'; running: boolean }
    | { type: 'retry-offer' }
    | { type: 'mentionResults'; requestId: string; items: Array<{ path: string; name: string }> }
    | { type: 'hunks-update'; entry: HunksEntry }
    | { type: 'tool'; callId: string; status: 'ok' | 'error'; result?: string }
    | { type: 'approval-resolved'; requestId: string; outcome: string }
    | { type: 'question-resolved'; requestId: string; outcome: 'answered' | 'cancelled' }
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
    // The durable answer replaces any live stream for this turn. Info entries
    // (turn started, agent status) must NOT clear it: one can arrive mid-stream.
    if (message.entry.kind === 'assistant') clearStreams()
    addEntry(message.entry)
    return
  }
  if (message.type === 'stream') {
    onStreamDelta(message.id, message.text)
    return
  }
  if (message.type === 'retry-offer') {
    addEntry({ kind: 'retry' })
    return
  }
  if (message.type === 'hunks-update') {
    updateHunksCard(message.entry)
    return
  }
  if (message.type === 'mentionResults') {
    onMentionResults(message.requestId, message.items)
    return
  }
  if (message.type === 'streamSet') {
    onStreamSet(message.id, message.text)
    return
  }
  if (message.type === 'streamEnd') {
    if (message.id) removeStream(message.id)
    else clearStreams()
    return
  }
  if (message.type === 'running') {
    inputElement.placeholder = message.running ? RUNNING_PLACEHOLDER : IDLE_PLACEHOLDER
    return
  }
  if (message.type === 'tool') {
    resolveTool(message.callId, message.status, message.result)
    return
  }
  if (message.type === 'question-resolved') {
    markQuestion(message.requestId, message.outcome)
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
    clearStreams()
    logElement.replaceChildren()
  }
})

const CODE_KEYWORDS = new Set([
  'if','else','elif','for','while','return','function','fn','func','const','let','var','class','import','from','export',
  'default','new','await','async','try','catch','finally','throw','switch','case','break','continue','def','lambda',
  'None','True','False','package','type','struct','interface','map','range','go','defer','chan','select','nil','true',
  'false','null','undefined','this','self','pub','use','mod','match','impl','trait','static','void','int','string',
  'bool','float','number','boolean','public','private','protected','extends','implements','in','of','is','not','and',
  'or','with','as','pass','yield','raise','except','assert','del','global','nonlocal','echo','then','fi','done','do',
])

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** A deliberately small lexer: comments, strings, numbers, keywords. */
function highlightCode(source: string, _language: string): string {
  const pattern = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d[\d._]*(?:[eE][+-]?\d+)?\b)|([A-Za-z_$][\w$]*)/g
  let out = ''
  let last = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    out += escapeHtml(source.slice(last, match.index))
    if (match[1] !== undefined) out += `<span class="tok-com">${escapeHtml(match[1])}</span>`
    else if (match[2] !== undefined) out += `<span class="tok-str">${escapeHtml(match[2])}</span>`
    else if (match[3] !== undefined) out += `<span class="tok-num">${escapeHtml(match[3])}</span>`
    else if (match[4] !== undefined) {
      out += CODE_KEYWORDS.has(match[4]) ? `<span class="tok-kw">${escapeHtml(match[4])}</span>` : escapeHtml(match[4])
    }
    last = match.index + match[0].length
  }
  return out + escapeHtml(source.slice(last))
}

function enhanceCodeBlocks(root: HTMLElement): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const code = pre.querySelector('code')
    if (!code) continue
    const raw = code.textContent ?? ''
    const langClass = Array.from(code.classList).find((name) => name.startsWith('language-'))
    const language = langClass ? langClass.slice('language-'.length) : ''
    const wrapper = document.createElement('div')
    wrapper.className = 'code-block'
    const toolbar = document.createElement('div')
    toolbar.className = 'code-toolbar'
    const label = document.createElement('span')
    label.className = 'lang'
    label.textContent = language || 'code'
    const copy = document.createElement('button')
    copy.textContent = '复制'
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(raw)
      copy.textContent = '✓ 已复制'
      setTimeout(() => { copy.textContent = '复制' }, 1200)
    })
    const insert = document.createElement('button')
    insert.textContent = '插入编辑器'
    insert.title = '插入到活动编辑器光标处（有选区则替换选区）'
    insert.addEventListener('click', () => api.postMessage({ type: 'insertCode', code: raw, language }))
    toolbar.append(label, copy, insert)
    pre.replaceWith(wrapper)
    wrapper.append(toolbar, pre)
    code.innerHTML = highlightCode(raw, language)
  }
}

function renderMarkdown(text: string): HTMLElement {
  const body = document.createElement('div')
  body.className = 'markdown'
  // Model output is untrusted: render, then sanitize.
  body.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }) as string, {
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
  enhanceCodeBlocks(body)
  return body
}

/** Whether the view is pinned to the newest entry. */
let pinnedToEnd = true

function scrollToEnd(): void {
  logElement.scrollTop = logElement.scrollHeight
  pinnedToEnd = true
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
      row.appendChild(renderMarkdown(entry.text ?? ''))
      break
    }
    case 'thinking': {
      const details = document.createElement('details')
      details.className = 'thinking'
      const summary = document.createElement('summary')
      summary.textContent = '思考过程'
      details.appendChild(summary)
      details.appendChild(renderMarkdown(entry.text ?? ''))
      row.appendChild(details)
      break
    }
    case 'retry': {
      const wrap = document.createElement('div')
      wrap.className = 'retry-row'
      const label = document.createElement('span')
      label.textContent = '上一轮失败'
      const button = document.createElement('button')
      button.textContent = '↻ 重试'
      button.addEventListener('click', () => {
        wrap.replaceChildren(document.createTextNode('已请求重试…'))
        api.postMessage({ type: 'retry' })
      })
      wrap.append(label, button)
      row.appendChild(wrap)
      break
    }
    case 'hunks': {
      row.appendChild(buildHunksCard(entry.hunks))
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
    case 'checkpoints': {
      row.appendChild(buildCheckpointsCard(entry.checkpoints))
      break
    }
    case 'sessions': {
      row.appendChild(buildSessionsCard(entry.sessions))
      break
    }
    case 'question': {
      row.appendChild(buildQuestionCard(entry.question))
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

/**
 * Renders one `ask_user_question` card.
 *
 * Single-select questions answer on click; anything with several questions,
 * multi-select, or free text needs an explicit submit so a stray click cannot
 * answer on the user's behalf.
 */
function buildCheckpointsCard(entry: CheckpointsEntry | undefined): HTMLElement {
  const card = document.createElement('div')
  card.className = 'sessions-card'
  const title = document.createElement('div')
  title.className = 'sessions-title'
  title.textContent = '时间线 — 回到某条消息或某轮结束；回退会分叉对话并把文件改回去'
  card.appendChild(title)

  interface Row {
    at: number
    kind: 'turn' | 'message'
    turn: number
    seq?: number
    preview?: string
    files: number
  }
  const rows: Row[] = []
  for (const turn of entry?.turns ?? []) {
    rows.push({ at: turn.capturedAt, kind: 'turn', turn: turn.turn, files: turn.files })
  }
  for (const message of entry?.messages ?? []) {
    rows.push({ at: message.at, kind: 'message', turn: message.turn, seq: message.seq, preview: message.preview, files: message.files })
  }
  rows.sort((a, b) => (b.at || 0) - (a.at || 0))

  for (const item of rows) {
    const row = document.createElement('button')
    row.className = 'session-row'
    const name = document.createElement('span')
    name.className = 'session-title'
    const meta = document.createElement('span')
    meta.className = 'session-meta'
    const when = item.at ? new Date(item.at).toLocaleString() : ''

    if (item.kind === 'turn') {
      row.title = 'Roll the conversation and the code back to the end of this turn'
      name.textContent = `⏪ 第 ${item.turn} 轮结束`
      meta.textContent = [`${item.files} 文件`, when].filter(Boolean).join(' · ')
    } else {
      row.title = '回到这条消息：对话 fork 到该消息，文件回到该消息时的内容'
      const preview = (item.preview ?? '').replace(/\s+/g, ' ').trim()
      name.textContent = `💬 ${preview || '（工具调用）'}`
      meta.textContent = [`第 ${item.turn} 轮`, `${item.files} 文件`, when].filter(Boolean).join(' · ')
    }
    row.append(name, meta)
    row.addEventListener('click', () =>
      api.postMessage({
        type: 'restoreCheckpoint',
        turn: item.turn,
        ...(item.seq === undefined ? {} : { seq: item.seq }),
      }),
    )
    card.appendChild(row)
  }
  return card
}

/** One file's blocks with per-block Keep/Revert, rendered inside the panel. */
function buildHunksCard(entry: HunksEntry | undefined): HTMLElement {
  const card = document.createElement('div')
  card.className = 'hunks-card'
  if (!entry) return card
  card.dataset.hunksId = entry.id
  const title = document.createElement('div')
  title.className = 'hunks-title'
  title.textContent = `${entry.display} · 第 ${entry.turn} 轮${entry.message ? ` · ${entry.message}` : ''}`
  card.appendChild(title)

  for (const hunk of entry.hunks ?? []) {
    const header = document.createElement('div')
    header.className = 'hunk-header'
    const pos = document.createElement('span')
    pos.className = 'hunk-pos'
    pos.textContent = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${
      hunk.state === 'pending' ? '' : hunk.state === 'kept' ? ' · 已保留' : ' · 已还原'
    }`
    const actions = document.createElement('span')
    actions.className = 'hunk-actions'

    const addAction = (label: string, titleText: string, action: 'keepHunk' | 'revertHunk'): void => {
      const button = document.createElement('button')
      button.textContent = label
      button.title = titleText
      button.addEventListener('click', () => {
        api.postMessage({
          type: 'hunkAction',
          action,
          turn: entry.turn,
          path: entry.path,
          index: hunk.index,
          hunkId: entry.id,
        })
      })
      actions.appendChild(button)
    }
    if (hunk.state !== 'kept') addAction('✓ 保留', '保留这一块的改动', 'keepHunk')
    if (hunk.state !== 'reverted') addAction('↺ 还原', '把这一块改回本轮开始时的内容', 'revertHunk')

    header.append(pos, actions)
    card.appendChild(header)

    for (const line of hunk.lines ?? []) {
      const sign = line.charAt(0)
      const row = document.createElement('div')
      row.className = `hunk-line ${sign === '+' ? 'added' : sign === '-' ? 'removed' : 'context'}`
      const signSpan = document.createElement('span')
      signSpan.className = 'hunk-sign'
      signSpan.textContent = sign === ' ' ? ' ' : sign
      const text = document.createElement('span')
      text.textContent = line.slice(1)
      row.append(signSpan, text)
      card.appendChild(row)
    }
  }
  return card
}

function updateHunksCard(entry: HunksEntry): void {
  const existing = logElement.querySelector<HTMLElement>(`.hunks-card[data-hunks-id="${CSS.escape(entry.id)}"]`)
  if (!existing) return
  const fresh = buildHunksCard(entry)
  existing.replaceWith(fresh)
}

function buildSessionsCard(entry: SessionsEntry | undefined): HTMLElement {
  const card = document.createElement('div')
  card.className = 'sessions-card'
  const title = document.createElement('div')
  title.className = 'sessions-title'
  title.textContent = '会话 — 点击切换 · ✎ 重命名 · 🗑 删除'
  card.appendChild(title)

  const search = document.createElement('input')
  search.className = 'sessions-search'
  search.placeholder = '搜索标题或路径…'
  card.appendChild(search)

  const list = document.createElement('div')
  card.appendChild(list)

  const render = (): void => {
    list.replaceChildren()
    const filter = search.value.trim().toLowerCase()
    for (const session of entry?.sessions ?? []) {
      const haystack = `${session.title} ${session.cwd}`.toLowerCase()
      if (filter && !haystack.includes(filter)) continue
      const row = document.createElement('div')
      row.className = 'session-row'
      row.tabIndex = 0
      row.title = session.cwd || session.sessionId

      const name = document.createElement('span')
      name.className = 'session-title'
      name.textContent = session.title

      const meta = document.createElement('span')
      meta.className = 'session-meta'
      const when = session.updatedAt ? new Date(session.updatedAt).toLocaleString() : ''
      meta.textContent = [session.turns ? `${session.turns} 轮` : '', when, session.live ? '● 活动' : ''].filter(Boolean).join(' · ')

      const actions = document.createElement('span')
      actions.className = 'session-actions'
      const rename = document.createElement('button')
      rename.textContent = '✎'
      rename.title = '重命名'
      rename.addEventListener('click', (event) => {
        event.stopPropagation()
        api.postMessage({ type: 'renameSession', sessionId: session.sessionId })
      })
      const remove = document.createElement('button')
      remove.textContent = '🗑'
      remove.title = '删除'
      remove.addEventListener('click', (event) => {
        event.stopPropagation()
        api.postMessage({ type: 'deleteSession', sessionId: session.sessionId })
      })
      actions.append(rename, remove)

      row.append(name, meta, actions)
      row.addEventListener('click', () => {
        api.postMessage({ type: 'resumeSession', sessionId: session.sessionId })
      })
      list.appendChild(row)
    }
  }
  search.addEventListener('input', render)
  render()
  return card
}

function buildQuestionCard(entry: QuestionEntry | undefined): HTMLElement {
  const card = document.createElement('div')
  card.className = 'question-card'
  if (!entry) return card
  card.dataset.key = entry.requestId

  const questions = entry.questions ?? []
  /** @type {Map<string, { selected: Set<string>; custom: () => string }>} */
  const state = new Map()

  const only = questions.length === 1 ? questions[0] : undefined
  const autoAnswer = only !== undefined && only.multiSelect !== true

  for (const question of questions) {
    const block = document.createElement('div')
    if (question.header) {
      const head = document.createElement('div')
      head.className = 'question-head'
      head.textContent = question.header
      block.appendChild(head)
    }
    const text = document.createElement('div')
    text.className = 'question-text'
    text.textContent = question.question
    block.appendChild(text)

    if (question.detail) {
      const detail = document.createElement('div')
      detail.className = 'question-detail'
      detail.textContent = question.detail
      block.appendChild(detail)
    }

    const selected = new Set<string>()
    const options = document.createElement('div')
    options.className = 'question-options'

    for (const option of question.options ?? []) {
      const button = document.createElement('button')
      button.className = 'question-option'
      button.type = 'button'
      const label = document.createElement('span')
      label.textContent = option.label
      button.appendChild(label)
      if (option.description) {
        const hint = document.createElement('small')
        hint.textContent = option.description
        button.appendChild(hint)
      }
      button.addEventListener('click', () => {
        if (question.multiSelect) {
          if (selected.has(option.label)) selected.delete(option.label)
          else selected.add(option.label)
          button.classList.toggle('selected', selected.has(option.label))
          return
        }
        for (const sibling of options.querySelectorAll('.question-option')) {
          sibling.classList.remove('selected')
        }
        selected.clear()
        selected.add(option.label)
        button.classList.add('selected')
        if (autoAnswer) submit([{ id: question.id, selected: [...selected] }])
      })
      options.appendChild(button)
    }
    block.appendChild(options)

    const other = document.createElement('input')
    other.className = 'question-other'
    other.type = 'text'
    other.placeholder = 'Other… (optional)'
    block.appendChild(other)

    state.set(question.id, { selected, custom: () => other.value.trim() })
    card.appendChild(block)
  }

  /** @param {Array<{ id: string; selected: string[]; custom?: string }>} answers */
  function submit(answers: Array<{ id: string; selected: string[]; custom?: string }>): void {
    if (!active) return
    active = false
    api.postMessage({ type: 'question', requestId: entry?.requestId, answers })
  }

  let active = true

  const actions = document.createElement('div')
  actions.className = 'question-actions'
  const send = document.createElement('button')
  send.textContent = 'Send'
  send.addEventListener('click', () => {
    submit(
      [...state.entries()].map(([id, value]) => {
        const custom = value.custom()
        return { id, selected: [...value.selected], ...(custom ? { custom } : {}) }
      }),
    )
  })
  const skip = document.createElement('button')
  skip.className = 'secondary'
  skip.textContent = 'Skip'
  skip.title = 'Answer with nothing; the agent continues without your choice.'
  skip.addEventListener('click', () => {
    if (!active) return
    active = false
    api.postMessage({ type: 'question', requestId: entry?.requestId, cancelled: true })
  })
  actions.append(send, skip)

  if (!autoAnswer) card.appendChild(actions)
  return card
}

function markQuestion(requestId: string, outcome: 'answered' | 'cancelled'): void {
  const card = logElement.querySelector<HTMLElement>(`.question-card[data-key="${CSS.escape(requestId)}"]`)
  if (!card) return
  card.classList.add('resolved')
  card.querySelector('.question-actions')?.remove()
  const state = document.createElement('div')
  state.className = 'question-head'
  state.textContent = outcome === 'answered' ? 'answered' : 'skipped'
  card.appendChild(state)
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
    const row = document.createElement('div')
    row.className = 'change-row'
    row.tabIndex = 0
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

    // Two turns can touch the same file, so a path alone is not an identity.
    supersedeRows(file.path)
    row.dataset.path = file.path
    row.dataset.key = `${changes?.turn ?? 0}::${file.path}`
    const decision = changes?.state?.find((entry) => entry.path === file.path)
    if (decision) {
      const progress = document.createElement('span')
      progress.className = 'change-counts'
      progress.textContent = `${decision.pending} 待评审`
      progress.title = `kept ${decision.kept} · reverted ${decision.reverted} · pending ${decision.pending}`
      row.append(name, counts, progress)
    } else {
      row.append(name, counts)
    }
    const hunksButton = document.createElement('button')
    hunksButton.className = 'hunk-open'
    hunksButton.textContent = '逐块'
    hunksButton.title = '在这个面板里展开逐块差异与 保留/还原'
    hunksButton.addEventListener('click', (event) => {
      event.stopPropagation()
      api.postMessage({ type: 'openHunks', turn: changes?.turn, path: file.path })
    })
    row.appendChild(hunksButton)
    row.addEventListener('click', () => {
      api.postMessage({ type: 'openDiff', path: file.path, turn: changes?.turn })
    })
    card.appendChild(row)
  }

  // Turn-level actions: the editor owns per-block decisions, so an aggregate
  // must never overturn one.
  const footer = document.createElement('div')
  footer.className = 'change-actions-footer'
  const keepAll = document.createElement('button')
  keepAll.textContent = '全部保留'
  keepAll.title = 'Mark every remaining block as kept (no file writes)'
  keepAll.addEventListener('click', () =>
    api.postMessage({ type: 'reviewAction', action: 'keep-all', turn: changes?.turn }),
  )
  const revertAll = document.createElement('button')
  revertAll.textContent = '全部还原'
  revertAll.title = 'Revert the blocks that are still pending; blocks you already decided stay as they are'
  revertAll.addEventListener('click', () =>
    api.postMessage({ type: 'reviewAction', action: 'revert-all', turn: changes?.turn }),
  )
  footer.append(keepAll, revertAll)
  card.appendChild(footer)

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

  const allowSession = document.createElement('button')
  allowSession.className = 'secondary'
  allowSession.textContent = '本会话总是允许'
  allowSession.title = '这个工具在本会话后续的审批不再询问'
  allowSession.addEventListener('click', () => {
    answer(entry.requestId ?? '', 'allow-session')
  })

  const deny = document.createElement('button')
  deny.className = 'secondary'
  deny.textContent = 'Reject'
  deny.addEventListener('click', () => {
    answer(entry.requestId ?? '', 'rejected')
  })

  actions.append(allow, allowSession, deny)
  card.appendChild(actions)
  return card
}

function answer(requestId: string, outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'allow-session'): void {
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
    outcome === 'allowed-once'
      ? '✓ allowed once'
      : outcome === 'allow-session'
        ? '✓ 本会话始终允许'
        : outcome === 'rejected'
          ? '✗ rejected'
          : `— ${outcome}`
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

interface MentionItem {
  path: string
  name: string
}
let mentionItems: MentionItem[] = []
let mentionActive = 0
let mentionRequestId = 0
let mentionStart = -1
let mentionTimer: number | undefined

function mentionToken(): { start: number; query: string } | null {
  const caret = inputElement.selectionStart ?? 0
  const before = inputElement.value.slice(0, caret)
  const match = /@([^\s@]*)$/.exec(before)
  if (!match) return null
  return { start: match.index, query: match[1] ?? '' }
}

function closeMention(): void {
  mentionPopup.classList.remove('open')
  mentionPopup.replaceChildren()
  mentionItems = []
  mentionStart = -1
}

function scheduleMentionQuery(): void {
  if (mentionTimer !== undefined) window.clearTimeout(mentionTimer)
  mentionTimer = window.setTimeout(() => {
    const token = mentionToken()
    if (!token) {
      closeMention()
      return
    }
    mentionStart = token.start
    mentionRequestId += 1
    api.postMessage({ type: 'queryMentions', query: token.query, requestId: String(mentionRequestId) })
  }, 100)
}

function onMentionResults(requestId: string, items: MentionItem[]): void {
  if (requestId !== String(mentionRequestId)) return
  const token = mentionToken()
  if (!token) {
    closeMention()
    return
  }
  mentionStart = token.start
  mentionItems = items
  mentionActive = 0
  renderMentionPopup()
}

function renderMentionPopup(): void {
  mentionPopup.replaceChildren()
  if (mentionItems.length === 0) {
    mentionPopup.classList.remove('open')
    return
  }
  mentionItems.forEach((item, index) => {
    const row = document.createElement('button')
    row.className = `mention-row${index === mentionActive ? ' active' : ''}`
    const name = document.createElement('span')
    name.textContent = item.name
    const pathText = document.createElement('span')
    pathText.className = 'mention-name'
    pathText.textContent = item.path
    row.append(name, pathText)
    row.addEventListener('mousedown', (event) => {
      event.preventDefault()
      selectMention(index)
    })
    mentionPopup.appendChild(row)
  })
  mentionPopup.classList.add('open')
}

function selectMention(index: number): void {
  const item = mentionItems[index]
  if (!item || mentionStart < 0) return
  const caret = inputElement.selectionStart ?? 0
  const before = inputElement.value.slice(0, mentionStart)
  const after = inputElement.value.slice(caret)
  const inserted = /\s/.test(item.path) ? `@"${item.path}" ` : `@${item.path} `
  inputElement.value = `${before}${inserted}${after}`
  const position = before.length + inserted.length
  inputElement.setSelectionRange(position, position)
  closeMention()
  inputElement.focus()
}

inputElement.addEventListener('input', () => {
  scheduleMentionQuery()
})

inputElement.addEventListener('blur', () => closeMention())

inputElement.addEventListener('keydown', (event: KeyboardEvent) => {
  // An IME composition uses Enter to commit; never send that.
  if (event.isComposing || event.keyCode === 229) return

  // The mention popup owns these keys while it is open.
  if (mentionPopup.classList.contains('open') && mentionItems.length > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      mentionActive = (mentionActive + 1) % mentionItems.length
      renderMentionPopup()
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      mentionActive = (mentionActive - 1 + mentionItems.length) % mentionItems.length
      renderMentionPopup()
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      selectMention(mentionActive)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMention()
      return
    }
  }

  if (event.key === 'Enter') {
    if (event.shiftKey && !event.metaKey && !event.ctrlKey) return // newline
    event.preventDefault()
    send()
    return
  }
  if (event.key === 'ArrowUp' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const atStart = inputElement.selectionStart === 0 && inputElement.selectionEnd === 0
    if (atStart || historyIndex !== -1) {
      if (recallHistory(-1)) event.preventDefault()
    }
    return
  }
  if (event.key === 'ArrowDown' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (historyIndex !== -1 && recallHistory(1)) event.preventDefault()
  }
})

function send(): void {
  const text = inputElement.value.trim()
  if (!text && pendingImages.length === 0) return
  const shown = pendingImages.length > 0
    ? `${text}${text ? ' ' : ''}[${pendingImages.length} 张图片]`.trim()
    : text
  addEntry({ kind: 'user', text: shown })
  api.postMessage({
    type: 'prompt',
    text,
    ...(pendingImages.length > 0 ? { images: pendingImages.map((image) => ({ ...image })) } : {}),
  })
  if (text && promptHistory[promptHistory.length - 1] !== text) promptHistory.push(text)
  resetHistoryNavigation()
  inputElement.value = ''
  pendingImages.length = 0
  renderAttachments()
}
