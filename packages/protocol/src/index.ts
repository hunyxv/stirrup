/**
 * Stirrup wire protocol v1 — **types only**.
 *
 * This module is erased at compile time (`import type` / JSDoc), so neither the
 * DSH-side bridge nor the VS Code extension takes a runtime dependency on it.
 * Runtime framing and dispatch live in each package.
 *
 * The human-readable contract is `docs/protocol.md` — change that first, then here.
 */

/** Bumped only on breaking changes. Additive changes keep the same number. */
export const PROTOCOL_VERSION = 1

/** Stable identity reported by the bridge in `initialize`. */
export const SERVER_NAME = 'stirrup'

/** Capability flags. The extension MUST render by these, never assume. */
export interface Capabilities {
  /** `session/create | list | resume | prompt | history` implemented. */
  sessions: boolean
  /** `session/cancel` implemented. */
  cancel: boolean
  /** `checkpoint/restore` implemented (requires DSH `ctx.sessions.fork`). */
  fork: boolean
  /** `approval/request` round-trips to the panel. */
  approvals: boolean
  /** `question/request` round-trips to the panel and `question/respond` is implemented. */
  questions: boolean
  /** `review/summary | diff` implemented. */
  workspaceChanges: boolean
  /** Edits are staged before acceptance: rejecting has no side effect. */
  stagedFs: boolean
  /** `model/list` + `session/selectModel` implemented. */
  modelSelection: boolean
  /** `context/update` + `context/snapshot` implemented (editor context channel). */
  editorContext: boolean
  /** The bridge can report the running DSH version. */
  dshVersion: boolean
}

export interface InitializeParams {
  clientInfo: { name: string; version: string }
  protocolVersion: number
  workspace: { rootUri: string; name?: string }
}

export interface InitializeResult {
  serverInfo: { name: typeof SERVER_NAME; version: string }
  protocolVersion: number
  capabilities: Capabilities
  dsh: { version: string | null }
}

export interface PingParams {
  echo?: string
}

export interface PingResult {
  echo?: string
  time: number
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/** `[startLine, endLine]`, 0-based. */
export type LineRange = [number, number]

/**
 * What the editor knows. References only — DSH reads files itself, and sends
 * whole contents only for buffers that are dirty on disk.
 */
export interface ContextEnvelope {
  activeFile?: { path: string; languageId?: string; selection?: LineRange[] }
  openEditors?: string[]
  pinned?: Array<{ kind: 'file'; path: string }>
  diagnostics?: Array<{
    path: string
    line: number
    severity: 'error' | 'warning' | 'info' | 'hint'
    message: string
  }>
  /** The one exception: unsaved buffers, invisible to DSH's disk reads. */
  dirtyBuffers?: Array<{ path: string; content: string }>
}

// ---------------------------------------------------------------------------
// Editor context (extension -> bridge, then injected into the next step)
// ---------------------------------------------------------------------------

export interface EditorDiagnostic {
  path: string
  line: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
}

/**
 * The live editor snapshot the bridge keeps. The extension sends a debounced
 * full snapshot; the bridge renders it into one model-facing section.
 */
export interface EditorContext {
  /** Absolute path of the active file. */
  activeFile?: { path: string; languageId?: string; selection?: LineRange[] }
  openEditors?: string[]
  /** Bounded by the bridge (see MAX_DIAGNOSTICS). */
  diagnostics?: EditorDiagnostic[]
  workspaceFolders?: string[]
  /** `Date.now()` at the extension side. */
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ModelInfo extends ModelSelection {
  displayName?: string
  contextWindow?: number
  /** Why this route is listed: the session's current one, or the deployment default. */
  source?: 'session' | 'default'
}

export type PromptImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export type PromptContent =
  | { type: 'text'; text: string }
  | {
      type: 'image'
      mediaType: PromptImageMediaType
      /** Base64 of the image bytes (canonical, no data: prefix). */
      data: string
      name?: string
    }
  | { type: 'resource_link'; uri: string; name?: string }

export interface SessionCreateParams {
  cwd: string
  model?: ModelSelection
  permissionPreset?: string
}

/** The in-progress assistant answer, for a client that joins mid-attempt. */
export interface LiveStreamState {
  attemptId: string
  turn: number
  step: number
  /** Next chunk index the bridge will forward; earlier deltas are already in `text`. */
  nextIndex: number
  text: string
}

export interface SessionCreateResult {
  sessionId: string
  /** Present on resume when an attempt is streaming right now. */
  stream?: LiveStreamState | null
}

export interface SessionRefParams {
  sessionId: string
}

export interface SessionPromptParams {
  sessionId: string
  content: PromptContent[]
  context?: ContextEnvelope
}

export interface SessionPromptResult {
  /** Durable inbox receipt only — not a turn or model result. */
  messageId: string
}

export interface SessionSummary {
  sessionId: string
  title: string
  cwd: string
  updatedAt: number
  /** Completed turns recorded for this session, when the bridge knows. */
  turns?: number
}

export interface SessionListResult {
  sessions: SessionSummary[]
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------

/**
 * One file changed during a turn. Mirrors DSH's `WorkspaceChangedFile`:
 * there is no added/modified/deleted flag here — existence at each end is a
 * property of the comparison (`FileDiff.before` / `.after`).
 */
export interface ChangedFile {
  /** Absolute path. */
  path: string
  /** Display path, slash-separated, relative to the session cwd where possible. */
  display: string
  insertions: number
  deletions: number
  /** git reported the file as binary, or a captured side holds a NUL byte. */
  binary?: boolean
  /** A side exceeded the recorder's `maxFileBytes`; no comparison is available. */
  oversized?: boolean
}

export interface ReviewSummary {
  sessionId: string
  turn: number
  /** The session working directory `path` values are relative to. */
  cwd: string
  files: ChangedFile[]
  /** Complete changed-file count, including files omitted by the recorder's cap. */
  total: number
  added: number
  deleted: number
}

/** What the user has decided about one block. Decisions are sticky. */
export type HunkReviewState = 'pending' | 'kept' | 'reverted'

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  header?: string
  /** Unified-diff lines, each keeping its leading ` `, `+` or `-`. */
  lines: string[]
}

export interface FileDiff {
  path: string
  display: string
  /** Host-absolute path of the reviewed file (the editor opens this one). */
  absolute: string
  /** The file existed at turn start / at turn end. Present for text comparisons only. */
  before?: boolean
  after?: boolean
  kind: 'text' | 'binary' | 'oversized'
  /**
   * Turn-start text. Reconstructed by reverse-applying `hunks` to the current
   * file, because DSH serves comparisons as hunks only.
   */
  baseline: string | null
  /** Current on-disk text at review time. */
  current: string | null
  /**
   * sha256 of `current` (empty when the file is gone). Echo it back with
   * `review/reject` so a restore cannot silently overwrite edits made after the
   * comparison was taken.
   */
  currentHash: string
  /** Hunks in file order; each carries its decision state and position. */
  hunks: Array<Hunk & { index?: number; state?: HunkReviewState }>
  /** The comparison degraded to whole-file replacement (its own timeout). */
  coarse: boolean
  /**
   * False when reconstruction could not be verified line by line — the caller
   * must not present an unverified baseline as fact.
   */
  exact: boolean
}

export interface ReviewFileParams {
  sessionId: string
  /** Omit to review the most recent turn that recorded changes. */
  turn?: number
  path: string
}

export interface ReviewResolveParams {
  sessionId: string
  turn?: number
  paths: string[]
}

/**
 * One guard per restored path: the hash the user was looking at.
 *
 * `content` carries text the client already holds (the baseline it displayed).
 * It exists because a file edited after the comparison can no longer be
 * reconstructed from hunks — without this, "reject" would be impossible for
 * exactly the case where the user most wants to undo everything.
 */
export interface ReviewRejectParams extends ReviewResolveParams {
  expected?: Record<string, string>
  content?: Record<string, string>
}

/** Revert a single hunk of one file, leaving the rest of that file's changes intact. */
export interface ReviewRevertHunkParams {
  sessionId: string
  /** Omit to use the most recent turn that recorded changes. */
  turn?: number
  path: string
  /** Index into the file's `hunks`, as returned by `review/diff`. */
  index: number
  /** Guard: the content hash the editor was displaying. */
  expected?: string
}

export interface ReviewKeepHunkParams {
  sessionId: string
  turn?: number
  path: string
  index: number
}

/** Per-file decision counts for one turn. */
export interface ReviewFileState {
  path: string
  display: string
  pending: number
  kept: number
  reverted: number
}

export interface ReviewStateResult {
  sessionId: string
  turn: number
  files: ReviewFileState[]
}

/** Turn-level aggregate action. Only pending blocks are affected. */
export interface ReviewAggregateParams {
  sessionId: string
  turn?: number
  action: 'keep-all' | 'revert-all'
}

export interface ReviewAggregateResult {
  results: Array<{ path: string; pending: number; kept: number; reverted: number }>
}

export interface ReviewRevertHunkResult {
  reverted: boolean
  reason?: string
  /** Remaining hunks that still differ, after this revert. */
  remaining?: number
}

export interface ReviewRejectResult {
  results: Array<{ path: string; restored: boolean; reason?: string }>
}

/** `回退 = fork 一个新会话`; files and conversation rewind together. */
export interface CheckpointRestoreParams {
  sessionId: string
  turn: number
  /** Restore to this assistant message (fork at its seq) instead of a turn end. */
  seq?: number
}

export interface CheckpointRestoreResult {
  /** The forked session that replaces the current one in the panel. */
  sessionId: string
  inheritedEventCount: number
  /** What happened to each file that had to be rolled back. */
  files: Array<{ path: string; action: 'written' | 'deleted' | 'failed'; reason?: string }>
  /** True when the conversation was forked rather than reused. */
  forked: boolean
  /** Set when the restore targeted a message checkpoint. */
  messageSeq?: number
}

export interface CheckpointMessage {
  seq: number
  turn: number
  at: number
  /** Visible text head of the assistant message. */
  preview: string
  /** Files whose content was captured at this message. */
  files: number
}

export interface CheckpointTurn {
  turn: number
  files: number
  capturedAt: number
  /** Present when a fork can cut here. */
  turnEndSeq?: number
}

export interface CheckpointListResult {
  sessionId: string
  turns: CheckpointTurn[]
  /** One entry per assistant message that had file edits to capture. */
  messages: CheckpointMessage[]
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'allow-session'

export interface ApprovalRespondParams {
  requestId: string
  outcome: ApprovalOutcome
}

export interface QuestionAnswer {
  id: string
  selected: string[]
  custom?: string
}

export interface QuestionRespondParams {
  requestId: string
  /** Structured answers, one per question id. Absent when the user dismisses the card. */
  answers?: QuestionAnswer[]
  /** The user dismissed the card: the agent is told the question was skipped. */
  cancelled?: boolean
}

// ---------------------------------------------------------------------------
// Server → client notifications
// ---------------------------------------------------------------------------

export interface SessionEventNotification {
  sessionId: string
  seq: number
  /** DSH session event type, e.g. `assistant/message`, `tool/call`. */
  type: string
  data: unknown
}

export interface AssistantDeltaNotification {
  sessionId: string
  /** The attempt's identity: every delta of one attempt shares it. */
  messageId: string
  /** Dense zero-based position within the attempt. */
  index: number
  /** Visible answer text by default; reasoning deltas are flagged. */
  kind?: 'text' | 'reasoning'
  text: string
}

export interface AssistantStreamEndNotification {
  sessionId: string
  messageId: string
  /** `committed` means a durable assistant/message replaced the stream. */
  outcome: 'committed' | 'abandoned'
}

export interface AgentStatusNotification {
  sessionId: string
  status: 'running' | 'idle'
}

export interface EditCapturedNotification {
  sessionId: string
  turn: number
  path: string
  /** Content before the first edit of this turn; null when newly created. */
  baseline: string | null
}

export interface TurnChangesNotification {
  sessionId: string
  turn: number
  files: ChangedFile[]
  total: number
}

export interface ApprovalRequestNotification {
  requestId: string
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
}

export interface QuestionAskNotification {
  requestId: string
  sessionId: string
  /** The tool call the card is keyed by, when the host provides one. */
  callId?: string
  questions: Array<{
    id: string
    question: string
    /** Supporting detail, rendered with the question but kept out of option labels. */
    detail?: string
    header?: string
    multiSelect?: boolean
    options?: Array<{ label: string; description?: string }>
  }>
}

/** The question is no longer pending: answered, timed out, or withdrawn. */
export interface QuestionResolvedNotification {
  requestId: string
  outcome: 'answered' | 'cancelled'
}

// ---------------------------------------------------------------------------
// Method tables
// ---------------------------------------------------------------------------

/** client → bridge */
export interface ClientRequests {
  initialize: { params: InitializeParams; result: InitializeResult }
  ping: { params: PingParams; result: PingResult }
  'session/create': { params: SessionCreateParams; result: SessionCreateResult }
  'session/list': { params: Record<string, never>; result: SessionListResult }
  'session/rename': { params: { sessionId: string; title: string }; result: Record<string, never> }
  'session/delete': { params: SessionRefParams; result: Record<string, never> }
  'session/resume': { params: SessionRefParams; result: SessionCreateResult }
  'session/prompt': { params: SessionPromptParams; result: SessionPromptResult }
  'session/cancel': { params: SessionRefParams; result: Record<string, never> }
  'session/history': {
    params: SessionRefParams & { cursor?: number }
    result: { events: SessionEventNotification[]; nextCursor?: number }
  }
  'model/list': { params: { sessionId?: string }; result: { models: ModelInfo[] } }
  'session/selectModel': { params: SessionRefParams & { model: ModelSelection }; result: Record<string, never> }
  'review/summary': { params: SessionRefParams & { turn?: number }; result: ReviewSummary }
  'review/diff': { params: ReviewFileParams; result: FileDiff }
  'review/accept': { params: ReviewResolveParams; result: Record<string, never> }
  'review/reject': { params: ReviewRejectParams; result: ReviewRejectResult }
  'review/revertHunk': { params: ReviewRevertHunkParams; result: ReviewRevertHunkResult }
  'review/keepHunk': { params: ReviewKeepHunkParams; result: ReviewRevertHunkResult }
  'review/resolve': { params: ReviewAggregateParams; result: ReviewAggregateResult }
  'review/state': { params: SessionRefParams & { turn?: number }; result: ReviewStateResult }
  'checkpoint/list': { params: SessionRefParams; result: CheckpointListResult }
  'checkpoint/restore': { params: CheckpointRestoreParams; result: CheckpointRestoreResult }
  'context/snapshot': { params: Record<string, never>; result: { context: EditorContext | null } }
  'approval/respond': { params: ApprovalRespondParams; result: Record<string, never> }
  'question/respond': { params: QuestionRespondParams; result: { matched: boolean } }
}

/** client → bridge, no reply expected */
export interface ClientNotifications {
  'context/update': EditorContext
}

/** bridge → client */
export interface ServerNotifications {
  'session/event': SessionEventNotification
  'assistant/delta': AssistantDeltaNotification
  'assistant/stream-end': AssistantStreamEndNotification
  'agent/status': AgentStatusNotification
  'edit/captured': EditCapturedNotification
  'turn/changes': TurnChangesNotification
  'approval/request': ApprovalRequestNotification
  'question/ask': QuestionAskNotification
  'question/resolved': QuestionResolvedNotification
  /** A review decision changed; every surface showing that turn must re-render. */
  'review/updated': { sessionId: string; turn: number; path?: string }
}

export type ClientMethod = keyof ClientRequests
export type ClientNotificationMethod = keyof ClientNotifications
export type ServerNotificationMethod = keyof ServerNotifications
