import { CompletedTurnCounter, type LifecycleSessionEvent } from './counters.js'
import { consolidateMemories } from './consolidate.js'
import { distillSession } from './distill.js'
import type { LifecycleActivitySink, LifecycleBatchResult, LifecycleIntentRunResult, LifecycleRunResult } from './activity.js'
import type { AuxiliaryModel } from './llm.js'
import { LifecycleScheduler, lifecycleErrorMessage } from './scheduler.js'
import { DEFAULT_MEMORY_SETTINGS } from './settings.js'
import type { MemorySettingsStore } from './settings.js'
import { retentionSweep } from './retention.js'
import { scanSecrets } from '../safety/scanner.js'
import type { MemorySettings, SetMaintenanceResult } from '../contract.js'
import { MemoryStoreReadonlyError, type MemoryStore } from '../store/store.js'
import type { MemoryEntry, MemoryId, MemoryScope, PromoteMemoryResult, UpsertMemoryInput, WorkspaceId } from '../store/types.js'
import { workspaceId } from '../store/types.js'
import type { TranscriptEvent } from '../runtime.js'

export interface MaintenanceHost {
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

interface ConsolidationSummary {
  readonly written: number
  readonly skipped: number
  readonly total: number
}

const IDLE_ACTIVITY_EVENTS = new Set([
  'user/message', 'assistant/message', 'tool/call', 'tool/result',
  'turn/start', 'turn/end', 'turn/completed', 'agent/turn',
])

export interface MemoryLifecycleOptions {
  readonly maintenance?: MaintenanceHost
  readonly runMaintenance?: <T>(sessionId: string, task: (signal?: AbortSignal) => Promise<T>) => Promise<T>
  readonly route?: () => ModelRoute | undefined
  readonly model?: AuxiliaryModel
  readonly provider?: string
  readonly modelName?: string
  readonly now?: () => Date
  readonly reviewEveryUserTurns?: number | undefined
  readonly idleDelayMinutes?: number | undefined
  readonly consolidationCooldownHours?: number | undefined
  readonly globalConsolidationCooldownDays?: number | undefined
  readonly retentionSweepHours?: number | undefined
  readonly settings?: MemorySettingsStore
  readonly activity?: LifecycleActivitySink
  readonly transcriptEvents?: (sessionId: string) => readonly TranscriptEvent[] | Promise<readonly TranscriptEvent[]>
  readonly resolveWorkspaceId?: (sessionId: string) => WorkspaceId | undefined
  readonly onChange?: (change: { kind: string; scope: MemoryScope; ids?: readonly MemoryId[] }) => void | Promise<void>
}

export class MemoryLifecycleService {
  private readonly scheduler: LifecycleScheduler
  private readonly counter: CompletedTurnCounter
  private readonly now: () => Date
  private readonly options: MemoryLifecycleOptions
  private reviewed = 0

  constructor(readonly store: MemoryStore, options: MemoryLifecycleOptions = {}) {
    this.options = options
    this.now = options.now ?? (() => new Date())
    const settings = this.getSettings()
    this.counter = new CompletedTurnCounter(settings.reviewEveryUserTurns)
    this.scheduler = new LifecycleScheduler(store, {
      idleDelayMinutes: settings.idleDelayMinutes,
      consolidationCooldownHours: settings.consolidationCooldownHours,
      globalConsolidationCooldownDays: settings.globalConsolidationCooldownDays,
      ...(options.retentionSweepHours === undefined ? {} : { retentionSweepHours: options.retentionSweepHours }),
      ...(options.activity === undefined ? {} : { activity: options.activity }),
      now: this.now,
      run: kind => this.runIntentDetailed(kind),
    })
  }

  get reviewCount(): number {
    return this.reviewed
  }

  getSettings(): MemorySettings {
    return this.options.settings?.get() ?? {
      reviewEveryUserTurns: this.options.reviewEveryUserTurns ?? DEFAULT_MEMORY_SETTINGS.reviewEveryUserTurns,
      idleDelayMinutes: this.options.idleDelayMinutes ?? DEFAULT_MEMORY_SETTINGS.idleDelayMinutes,
      consolidationCooldownHours: this.options.consolidationCooldownHours ?? DEFAULT_MEMORY_SETTINGS.consolidationCooldownHours,
      globalConsolidationCooldownDays: this.options.globalConsolidationCooldownDays ?? DEFAULT_MEMORY_SETTINGS.globalConsolidationCooldownDays,
      snapshotTokenBudget: DEFAULT_MEMORY_SETTINGS.snapshotTokenBudget,
      retentionDays: { ...DEFAULT_MEMORY_SETTINGS.retentionDays },
    }
  }

  async updateSettings(input: MemorySettings): Promise<MemorySettings> {
    if (!this.options.settings) throw new Error('Lifecycle settings persistence is unavailable')
    const settings = await this.options.settings.update(input)
    this.counter.updateReviewEveryUserTurns(settings.reviewEveryUserTurns)
    this.scheduler.updateIdleDelayMinutes(settings.idleDelayMinutes)
    await this.scheduler.updateConsolidationCooldownHours(settings.consolidationCooldownHours)
    await this.scheduler.updateGlobalConsolidationCooldownDays(settings.globalConsolidationCooldownDays)
    return settings
  }

  start(): Promise<void> {
    return this.scheduler.start()
  }

  /**
   * Flip automatic maintenance. Closing the gate discards queued work and releases every distillation
   * cursor; reopening anchors each Session at the transcript position it has reached now, so a pause
   * never replays the conversation it was off for.
   */
  async setMaintenanceEnabled(enabled: boolean): Promise<SetMaintenanceResult> {
    if (!this.store.writable) throw new MemoryStoreReadonlyError()
    if (this.store.getMeta().maintenanceEnabled === enabled) return { enabled, droppedIntents: 0 }
    let droppedIntents = 0
    await this.store.updateScheduling(async (meta, sessions) => {
      meta.maintenanceEnabled = enabled
      meta.lastError = null
      if (!enabled) {
        for (const kind of Object.keys(meta.pending)) {
          // Retention is unaffected, and a caller still awaiting its manual run keeps its intent.
          if (kind === 'retention' || this.scheduler.hasManualRequest(kind)) continue
          delete meta.pending[kind]
          droppedIntents += 1
        }
        for (const consolidation of Object.values(meta.workspaceConsolidation)) {
          consolidation.dirty = false
          consolidation.nextConsolidationAt = null
        }
        meta.globalDirty = false
        meta.nextGlobalConsolidationAt = null
      }
      for (const [sessionId, state] of Object.entries(sessions)) {
        delete state.distillationCursor
        delete state.resumeFromSeq
        // While off nothing distills, so the boundary is only anchored on the way back in.
        const head = enabled ? await this.transcriptHead(sessionId) : undefined
        if (head === undefined) state.needsResumeBoundary = true
        else {
          state.resumeFromSeq = head
          delete state.needsResumeBoundary
        }
      }
    })
    // Turns completed while paused must not shorten the first cadence after resuming.
    if (enabled) this.counter.reset()
    this.scheduler.refresh()
    return { enabled, droppedIntents }
  }

  /** Record the wake-time transcript position for a Session the resume could not read directly. */
  async resumeSessionBoundary(sessionId: string, events: readonly TranscriptEvent[]): Promise<void> {
    if (this.store.getSessionState(sessionId).needsResumeBoundary !== true) return
    await this.store.updateSessionState(sessionId, current => {
      current.resumeFromSeq = events.reduce((max, event) => (event.seq > max ? event.seq : max), 0)
      delete current.needsResumeBoundary
    })
  }

  private async transcriptHead(sessionId: string): Promise<number | undefined> {
    if (!this.options.transcriptEvents) return undefined
    try {
      const events = await this.options.transcriptEvents(sessionId)
      return events.reduce((max, event) => (event.seq > max ? event.seq : max), 0)
    } catch {
      return undefined
    }
  }

  stop(): Promise<void> {
    return this.scheduler.stop()
  }

  async dispose(): Promise<void> {
    await this.scheduler.dispose()
  }

  async handleSessionEvent(sessionId: string, event: LifecycleSessionEvent): Promise<void> {
    if (IDLE_ACTIVITY_EVENTS.has(event.type)) await this.scheduler.requestIdle(sessionId)
    if (this.counter.handleEvent(sessionId, event)) {
      this.reviewed += 1
      await this.scheduler.requestReview(sessionId)
    }
    if (event.type === 'session/archive' || event.type === 'session/stop' || event.type === 'agent/stop') {
      await this.scheduler.requestDistill(sessionId)
    }
  }

  async runIntent(kind: string): Promise<{ written: number }> {
    const result = await this.runIntentDetailed(kind)
    return { written: result.written }
  }

  runIntentDetailed(kind: string): Promise<LifecycleRunResult> {
    const separator = kind.indexOf(':')
    const operation = separator < 0 ? kind : kind.slice(0, separator)
    const sessionId = separator >= 0 && (operation === 'review' || operation === 'idle' || operation === 'stop')
      ? kind.slice(separator + 1)
      : ''
    if (this.options.runMaintenance) {
      return this.options.runMaintenance(sessionId, signal => this.executeIntent(kind, signal))
    }
    if (this.options.maintenance) return this.options.maintenance.runMaintenance(signal => this.executeIntent(kind, signal))
    return this.executeIntent(kind)
  }

  private async executeIntent(kind: string, signal?: AbortSignal): Promise<LifecycleRunResult> {
    const route = this.options.route?.()
    const selectedProvider = route?.provider ?? this.options.provider
    const selectedModel = route?.model ?? this.options.modelName
    const separator = kind.indexOf(':')
    const operation = separator < 0 ? kind : kind.slice(0, separator)
    const sessionId = operation === 'review' || operation === 'idle' || operation === 'stop'
      ? separator < 0 ? '' : kind.slice(separator + 1)
      : ''
    let consolidationWorkspaceId: WorkspaceId | undefined
    try {
      if (operation === 'retention') {
        const removed = await this.sweepRetention()
        return { written: removed.length, batches: 0, processed: true, batchResults: [] }
      }
      if (operation === 'consolidate') {
        if (separator >= 0) consolidationWorkspaceId = workspaceId(decodeURIComponent(kind.slice(separator + 1)))
        const scope: MemoryScope | undefined = consolidationWorkspaceId === undefined
          ? undefined
          : { kind: 'workspace', workspaceId: consolidationWorkspaceId }
        return this.consolidationResult(await this.consolidateWithResult(scope, signal))
      }
      if (operation === 'global-consolidate') {
        return this.consolidationResult(await this.consolidateWithResult({ kind: 'global' }, signal))
      }
      if (operation !== 'review' && operation !== 'idle' && operation !== 'stop') {
        throw new Error(`Unknown memory lifecycle intent: ${kind}`)
      }
      let state = this.store.getSessionState(sessionId)
      if (state.workspaceId === undefined) {
        const resolvedWorkspaceId = this.options.resolveWorkspaceId?.(sessionId)
        if (resolvedWorkspaceId !== undefined) {
          state = await this.store.updateSessionState(sessionId, current => {
            current.workspaceId ??= resolvedWorkspaceId
          })
        }
      }
      const events = await this.options.transcriptEvents?.(sessionId) ?? []
      if (state.workspaceId === undefined) {
        return { written: 0, batches: 0, processed: false, batchResults: [], skipReason: 'workspace-unassigned' }
      }
      let written = 0
      const batchResults: LifecycleBatchResult[] = []
      const maxBatches = operation === 'review' ? 1 : 2
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const result = await distillSession(this.store, {
          ...(this.options.model === undefined ? {} : { model: this.options.model }),
          ...(selectedProvider === undefined ? {} : { provider: selectedProvider }),
          ...(selectedModel === undefined ? {} : { modelName: selectedModel }),
          sessionId,
          workspaceId: state.workspaceId,
          events,
          kind: operation,
          now: this.now,
          ...(signal === undefined ? {} : { signal }),
        })
        if (!result.processed) break
        written += result.written
        batchResults.push({ written: result.written, rejected: result.rejected, cursor: result.cursor })
        if (result.written > 0) {
          await this.scheduler.markDirty(state.workspaceId)
          await this.options.onChange?.({
            kind: 'distill',
            scope: { kind: 'workspace', workspaceId: state.workspaceId },
            ids: result.entries.map(entry => entry.id),
          })
        }
        if (!result.hasMore) break
      }
      if (batchResults.length === 0) {
        return { written: 0, batches: 0, processed: false, batchResults, skipReason: 'no-new-events' }
      }
      return { written, batches: batchResults.length, processed: true, batchResults }
    } catch (error) {
      await this.store.updateMeta(meta => {
        meta.lastError = lifecycleErrorMessage(kind)
        if (kind === 'global-consolidate' || consolidationWorkspaceId !== undefined) {
          const delay = consolidationWorkspaceId === undefined
            ? this.getSettings().globalConsolidationCooldownDays * 86_400_000
            : this.getSettings().consolidationCooldownHours * 3_600_000
          this.scheduler.retryConsolidation(
            meta,
            consolidationWorkspaceId,
            new Date(this.now().getTime() + delay).toISOString(),
          )
        }
      })
      throw error
    }
  }

  async remember(input: UpsertMemoryInput): Promise<MemoryEntry> {
    this.validateInput(input)
    const entry = await this.store.upsert(input)
    await this.markChanged('remember', entry.scope, [entry.id])
    return entry
  }

  async correct(input: UpsertMemoryInput & { id: MemoryId }): Promise<MemoryEntry> {
    this.validateInput(input)
    const existing = await this.store.read(input.scope, input.id)
    if (!existing) throw new Error('Cannot correct a memory that does not exist in this scope')
    const entry = await this.store.upsert(input)
    await this.markChanged('correct', entry.scope, [entry.id])
    return entry
  }

  async forget(scope: MemoryScope, id: MemoryId): Promise<boolean> {
    const removed = await this.store.remove(scope, id)
    if (removed) await this.markChanged('forget', scope, [id])
    return removed
  }

  async promote(scope: MemoryScope, id: MemoryId): Promise<PromoteMemoryResult> {
    const result = await this.store.promote(scope, id)
    if (result.created) {
      await this.scheduler.markGlobalDirty()
      await this.options.onChange?.({ kind: 'promote', scope: { kind: 'global' }, ids: [result.id] })
    }
    return result
  }

  consolidateNow(scope: MemoryScope): Promise<LifecycleIntentRunResult> {
    return this.scheduler.requestConsolidation(scope)
  }

  retentionSweep(): Promise<MemoryId[]> {
    return this.sweepRetention()
  }

  private sweepRetention(): Promise<MemoryId[]> {
    const settings = this.getSettings()
    return retentionSweep(this.store, {
      now: this.now,
      retentionDays: settings.retentionDays,
      consolidationCooldownHours: settings.consolidationCooldownHours,
      ...(this.options.retentionSweepHours === undefined ? {} : { retentionSweepHours: this.options.retentionSweepHours }),
      onChange: async (scope, ids) => { await this.options.onChange?.({ kind: 'retention', scope, ids }) },
    })
  }

  private async consolidateWithResult(scope?: MemoryScope, signal?: AbortSignal): Promise<ConsolidationSummary> {
    const route = this.options.route?.()
    const provider = route?.provider ?? this.options.provider
    const modelName = route?.model ?? this.options.modelName
    const now = this.now()
    const snapshot = this.store.getMeta()
    let written = 0
    let skipped = 0
    let total = 0
    for (const currentScope of scope ? [scope] : this.store.workspaceScopes()) {
      total += 1
      // A concurrent write to this scope must move its schedule, so completion cannot clear it.
      this.scheduler.beginConsolidation(currentScope)
      try {
        if (this.store.list(currentScope).entries.length === 0) {
          // Nothing to merge: clear the schedule without a model call or a route requirement.
          skipped += 1
        } else {
          written += await consolidateMemories(this.store, {
            ...(this.options.model === undefined ? {} : { model: this.options.model }),
            ...(provider === undefined ? {} : { provider }),
            ...(modelName === undefined ? {} : { modelName }),
            scope: currentScope,
            now: () => now,
            ...(signal === undefined ? {} : { signal }),
            onChange: async (changedScope, entries) => {
              await this.options.onChange?.({ kind: 'consolidate', scope: changedScope, ids: entries.map(entry => entry.id) })
            },
          })
        }
      } finally {
        this.scheduler.endConsolidation(currentScope)
      }
      await this.store.updateMeta(meta => {
        this.scheduler.finishConsolidation(meta, currentScope, snapshot, now.toISOString())
      })
    }
    return { written, skipped, total }
  }

  /** A scope with no entries is a completed no-op, never a model request. */
  private consolidationResult(summary: ConsolidationSummary): LifecycleRunResult {
    const empty = summary.total > 0 && summary.skipped === summary.total
    return {
      written: summary.written,
      batches: 0,
      processed: !empty,
      batchResults: [],
      ...(empty ? { skipReason: 'no-entries' as const } : {}),
    }
  }

  private validateInput(input: UpsertMemoryInput): void {
    if (!input.summary.trim() || !input.detail.trim()) throw new Error('Memory summary and detail are required')
    if (input.detail.length > 16_000) throw new Error('Memory detail exceeds 16,000 characters')
    if (scanSecrets(`${input.summary}\n${input.detail}`).findings.length > 0) {
      throw new Error('Secret content cannot be persisted as memory')
    }
  }

  private async markChanged(kind: string, scope: MemoryScope, ids: readonly MemoryId[]): Promise<void> {
    if (scope.kind === 'global') await this.scheduler.markGlobalDirty()
    else await this.scheduler.markDirty(scope.workspaceId)
    await this.options.onChange?.({ kind, scope, ids })
  }
}
