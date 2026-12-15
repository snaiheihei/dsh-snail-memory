export type MemoryId = string & { readonly __memoryId: unique symbol }
export type WorkspaceId = string & { readonly __workspaceId: unique symbol }

export function memoryId(value: string): MemoryId {
  return value as MemoryId
}

export function workspaceId(value: string): WorkspaceId {
  return value as WorkspaceId
}

export type MemoryScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'workspace'; readonly workspaceId: WorkspaceId }

export type MemoryLayer = 'global' | 'workspace'

export type MemoryCategory =
  | 'preference'
  | 'project-convention'
  | 'environment-fact'
  | 'troubleshooting'
  | 'long-term-decision'

export interface MemorySourceRef {
  readonly sessionId: string
  readonly eventSeqs?: readonly number[]
}

export interface MemoryPromotionSource {
  readonly workspaceId: WorkspaceId
  readonly id: MemoryId
}

export interface MemoryEntry {
  readonly id: MemoryId
  readonly scope: MemoryScope
  readonly category: MemoryCategory
  readonly summary: string
  readonly detail: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastVerifiedAt: string
  readonly revision: number
  readonly rank: number
  readonly sourceRefs: readonly MemorySourceRef[]
  readonly promotedFrom?: MemoryPromotionSource
  readonly expiresAt?: string
  readonly supersedes?: readonly MemoryId[]
}

export interface PromoteMemoryResult {
  readonly id: MemoryId
  readonly created: boolean
}

export type MemoryFeedbackOutcome = 'helpful' | 'unhelpful' | 'incorrect'

export interface MemoryFeedbackInput {
  readonly sessionId: string
  readonly layer: MemoryLayer
  readonly memoryId: MemoryId
  readonly outcome: MemoryFeedbackOutcome
}

export type MemoryFeedbackResult =
  | { readonly status: 'recorded' | 'duplicate'; readonly rank: number }
  | { readonly status: 'disabled' | 'not-injected' | 'not-found' }

export interface UpsertMemoryInput {
  readonly id?: MemoryId
  readonly scope: MemoryScope
  readonly category: MemoryCategory
  readonly summary: string
  readonly detail: string
  readonly sourceRefs: readonly MemorySourceRef[]
  readonly lastVerifiedAt: string
  readonly expiresAt?: string
  readonly supersedes?: readonly MemoryId[]
}

export type MemoryIndexEntry = Omit<MemoryEntry, 'detail'>
export type StoredMemoryEntry = MemoryIndexEntry & { readonly detailChars: number }

export interface WorkspaceIndexRef {
  readonly workspaceId: WorkspaceId
  readonly entryCount: number
  readonly revision: number
  readonly updatedAt: string
}

export interface MemoryIndex {
  readonly scope: MemoryScope
  readonly revision: number
  readonly entries: readonly MemoryIndexEntry[]
  readonly workspaces: readonly WorkspaceIndexRef[]
}

export interface DesiredInjection {
  readonly injectionId: string
  readonly revision: number
  /** Absent for global snapshots and legacy workspace generations. */
  readonly workspaceId?: WorkspaceId
  readonly snapshot: string
  /** Actual entries rendered within the token budget; absent in legacy generations. */
  readonly memoryIds?: readonly MemoryId[]
  readonly createdAt: string
  readonly automatic: boolean
}

export interface CommittedInjection {
  readonly injectionId: string
  readonly revision: number
  /** Absent for global snapshots and legacy workspace commits. */
  readonly workspaceId?: WorkspaceId
  /** Actual entries rendered within the token budget; absent in legacy commits. */
  readonly memoryIds?: readonly MemoryId[]
  /** One terminal feedback receipt per memory for this committed injection. */
  readonly feedback?: Record<string, MemoryFeedbackOutcome>
  readonly tokens: number
  readonly committedAt: string
}

export interface LayerMemoryState {
  enabled: boolean
  desired: DesiredInjection[]
  committed: CommittedInjection[]
}

/** The only generation currently eligible for Inbox restoration and pre-step admission. */
export interface ActiveDesiredInjection {
  readonly layer: MemoryLayer
  readonly injectionId: string
}

export interface SessionDistillationCursor {
  lastEventSeq: number
  offset: number
  updatedAt: string
}

export interface SessionMemoryState {
  readonly sessionId: string
  /** The Session owner used for automatic distillation and explicit writes. */
  workspaceId?: WorkspaceId
  /** The independently selectable workspace used only for recall and detail reads. */
  selectedWorkspaceId?: WorkspaceId
  distillationCursor?: SessionDistillationCursor
  /**
   * Lowest transcript sequence a re-enabled Session may still distill. Set while automatic
   * maintenance is off so events that predate the re-enable stay out of memory without a timestamp.
   */
  resumeFromSeq?: number
  /** Transcript was unreadable when maintenance resumed, so the boundary needs a refresh on wake. */
  needsResumeBoundary?: boolean
  /** Null is explicit: older superseded generations must not be resurrected after commit/disable. */
  activeDesired: ActiveDesiredInjection | null
  readonly layers: Record<MemoryLayer, LayerMemoryState>
}

export interface LifecycleIntent {
  readonly id: string
  readonly kind: string
  /**
   * Session intents treat this as the activity window start; consolidation and retention
   * retries persist their absolute retry time here instead.
   */
  readonly createdAt: string
  /** Idle refreshes retain their activity id but receive a new execution generation. */
  readonly generation?: string
  /** Failed-run count for session intents; bounded so a dead Session cannot retry forever. */
  readonly attempts?: number
  /** Absolute earliest retry time for a session intent; backoff outlives the idle delay. */
  readonly retryAt?: string
}

export interface WorkspaceConsolidationMeta {
  dirty: boolean
  nextConsolidationAt: string | null
  lastConsolidationAt: string | null
}

export interface MemoryMeta {
  /** Gates automatic distillation and consolidation only; retention and explicit writes ignore it. */
  maintenanceEnabled: boolean
  workspaceConsolidation: Record<string, WorkspaceConsolidationMeta>
  globalDirty: boolean
  nextGlobalConsolidationAt: string | null
  lastGlobalConsolidationAt: string | null
  nextRetentionAt: string | null
  lastRetentionAt: string | null
  lastError: string | null
  pending: Record<string, LifecycleIntent>
}

export interface StoreState {
  readonly formatVersion: 2
  revision: number
  entries: StoredMemoryEntry[]
  workspaces: Record<string, { readonly createdAt: string; updatedAt: string }>
  scopeRevisions: { global: number; workspaces: Record<string, number> }
  sessions: Record<string, SessionMemoryState>
  meta: MemoryMeta
}
