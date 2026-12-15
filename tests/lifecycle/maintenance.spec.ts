import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryLifecycleService } from '../../src/lifecycle/service.js'
import type { TranscriptEvent } from '../../src/runtime.js'
import { emptyState } from '../../src/store/json.js'
import { MemoryStore, MemoryStoreReadonlyError } from '../../src/store/store.js'
import { workspaceId } from '../../src/store/types.js'

const roots: string[] = []
const stores: MemoryStore[] = []
const services: MemoryLifecycleService[] = []

function event(seq: number, text: string): TranscriptEvent {
  return {
    seq,
    type: 'user/message',
    data: { turnId: `turn-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

async function setup(
  events: Record<string, TranscriptEvent[]>,
  options: { readonly unreadable?: readonly string[]; readonly reviewEveryUserTurns?: number } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'snail-memory-maintenance-'))
  roots.push(root)
  const store = await MemoryStore.open({ root, heartbeatMs: 60_000 })
  stores.push(store)
  const service = new MemoryLifecycleService(store, {
    ...(options.reviewEveryUserTurns === undefined ? {} : { reviewEveryUserTurns: options.reviewEveryUserTurns }),
    transcriptEvents: sessionId => {
      if (options.unreadable?.includes(sessionId)) throw new Error('Session transcript is not currently available')
      return events[sessionId] ?? []
    },
  })
  services.push(service)
  return { root, store, service }
}

async function seedSchedule(store: MemoryStore): Promise<void> {
  await store.updateMeta(meta => {
    meta.pending['review:session-1'] = { id: 'r1', kind: 'review:session-1', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.pending['idle:session-1'] = { id: 'i1', kind: 'idle:session-1', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.pending['stop:session-2'] = { id: 's1', kind: 'stop:session-2', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.pending['consolidate:workspace-1'] = { id: 'c1', kind: 'consolidate:workspace-1', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.pending['global-consolidate'] = { id: 'g1', kind: 'global-consolidate', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.pending['retention'] = { id: 't1', kind: 'retention', createdAt: '2026-11-01T00:00:00.000Z' }
    meta.workspaceConsolidation['workspace-1'] = {
      dirty: true, nextConsolidationAt: '2026-11-01T00:00:00.000Z', lastConsolidationAt: null,
    }
    meta.globalDirty = true
    meta.nextGlobalConsolidationAt = '2026-11-01T00:00:00.000Z'
    meta.nextRetentionAt = '2026-12-01T00:00:00.000Z'
    meta.lastError = 'Session distillation failed'
  })
  await store.updateSessionState('session-1', state => {
    state.workspaceId = workspaceId('workspace-1')
    state.distillationCursor = { lastEventSeq: 2, offset: 0, updatedAt: '2026-11-01T00:00:00.000Z' }
  })
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.dispose()))
  await Promise.all(stores.splice(0).map(store => store.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('automatic maintenance gate', { timeout: 20_000 }, () => {
  it('discards queued automatic work and releases every cursor when closed', async () => {
    const { store, service } = await setup({ 'session-1': [event(1, 'one'), event(2, 'two')] })
    await seedSchedule(store)

    const result = await service.setMaintenanceEnabled(false)

    expect(result).toEqual({ enabled: false, droppedIntents: 5 })
    const meta = store.getMeta()
    expect(meta.maintenanceEnabled).toBe(false)
    expect(Object.keys(meta.pending)).toEqual(['retention'])
    expect(meta.workspaceConsolidation['workspace-1']).toMatchObject({ dirty: false, nextConsolidationAt: null })
    expect(meta.globalDirty).toBe(false)
    expect(meta.nextGlobalConsolidationAt).toBeNull()
    expect(meta.lastError).toBeNull()
    const session = store.getSessionState('session-1')
    expect(session.distillationCursor).toBeUndefined()
    expect(session.resumeFromSeq).toBeUndefined()
    expect(session.needsResumeBoundary).toBe(true)
  })

  it('keeps the retention deadline untouched while closed', async () => {
    const { store, service } = await setup({})
    await seedSchedule(store)
    const retention = store.getMeta().nextRetentionAt

    await service.setMaintenanceEnabled(false)

    expect(store.getMeta().nextRetentionAt).toBe(retention)
    expect(store.getMeta().pending['retention']).toBeDefined()
  })

  it('anchors a readable session at the transcript position reached on re-enable', async () => {
    const events: Record<string, TranscriptEvent[]> = { 'session-1': [event(1, 'before pause')] }
    const { store, service } = await setup(events)
    await store.updateSessionState('session-1', state => {
      state.workspaceId = workspaceId('workspace-1')
      state.distillationCursor = { lastEventSeq: 1, offset: 0, updatedAt: '2026-11-01T00:00:00.000Z' }
    })

    await service.setMaintenanceEnabled(false)
    events['session-1']!.push(event(2, 'during pause'), event(3, 'during pause'))
    await service.setMaintenanceEnabled(true)

    expect(store.getSessionState('session-1').resumeFromSeq).toBe(3)
    expect(store.getSessionState('session-1').needsResumeBoundary).toBeUndefined()
  })

  it('defers the boundary to wake time for a session whose transcript is unreadable', async () => {
    const events: Record<string, TranscriptEvent[]> = { 'session-1': [event(1, 'one')] }
    const { store, service } = await setup(events, { unreadable: ['session-1'] })
    await store.updateSessionState('session-1', () => {})

    await service.setMaintenanceEnabled(false)
    await service.setMaintenanceEnabled(true)
    expect(store.getSessionState('session-1').needsResumeBoundary).toBe(true)

    await service.resumeSessionBoundary('session-1', [event(7, 'awake'), event(4, 'older')])
    expect(store.getSessionState('session-1').resumeFromSeq).toBe(7)
    expect(store.getSessionState('session-1').needsResumeBoundary).toBeUndefined()
  })

  it('reports the current gate without rewriting state when the toggle is a no-op', async () => {
    const { root, store, service } = await setup({})
    await seedSchedule(store)
    const before = await readFile(join(root, 'state.v2.json'), 'utf8')

    const result = await service.setMaintenanceEnabled(true)

    expect(result).toEqual({ enabled: true, droppedIntents: 0 })
    expect(await readFile(join(root, 'state.v2.json'), 'utf8')).toBe(before)
    expect(Object.keys(store.getMeta().pending)).toHaveLength(6)
  })

  it('refuses the toggle on a read-only host without touching the writer state', async () => {
    const { root, store } = await setup({})
    await seedSchedule(store)
    const reader = await MemoryStore.open({ root, heartbeatMs: 60_000 })
    stores.push(reader)
    expect(reader.writable).toBe(false)
    const service = new MemoryLifecycleService(reader, { transcriptEvents: () => [] })
    services.push(service)

    await expect(service.setMaintenanceEnabled(false)).rejects.toBeInstanceOf(MemoryStoreReadonlyError)
    expect(store.getMeta().maintenanceEnabled).toBe(true)
  })

  it('persists the gate so a restart keeps it closed', async () => {
    const { root, store, service } = await setup({})
    await service.setMaintenanceEnabled(false)
    expect(store.getMeta().maintenanceEnabled).toBe(false)
    const text = await readFile(join(root, 'state.v2.json'), 'utf8')
    expect(JSON.parse(text).meta.maintenanceEnabled).toBe(false)

    const reopened = await MemoryStore.open({ root, heartbeatMs: 60_000 })
    stores.push(reopened)
    expect(reopened.getMeta().maintenanceEnabled).toBe(false)
  })

  it('restarts the review cadence instead of honouring turns completed while paused', async () => {
    const { service } = await setup({}, { reviewEveryUserTurns: 2 })
    const turn = async (id: string): Promise<void> => {
      await service.handleSessionEvent('session-1', { type: 'user/message', data: { turnId: id, source: { kind: 'user' } } })
      await service.handleSessionEvent('session-1', { type: 'turn/end', data: { turnId: id, reason: { kind: 'completed' } } })
    }

    await service.setMaintenanceEnabled(false)
    await turn('paused')
    await service.setMaintenanceEnabled(true)
    await turn('first after resume')

    expect(service.reviewCount).toBe(0)

    await turn('second after resume')
    expect(service.reviewCount).toBe(1)
  })
})

describe('authoritative state defaults', () => {
  it('treats a stored file without the gate as enabled and drops malformed boundaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'snail-memory-gate-default-'))
    roots.push(root)
    const stored = emptyState() as unknown as {
      sessions: Record<string, unknown>
      meta: Record<string, unknown>
    }
    delete stored.meta['maintenanceEnabled']
    stored.sessions['session-1'] = {
      sessionId: 'session-1',
      activeDesired: null,
      layers: {
        global: { enabled: false, desired: [], committed: [] },
        workspace: { enabled: false, desired: [], committed: [] },
      },
      resumeFromSeq: -3,
      needsResumeBoundary: 'yes',
    }
    await writeFile(join(root, 'state.v2.json'), JSON.stringify(stored), 'utf8')

    const store = await MemoryStore.open({ root, heartbeatMs: 60_000 })
    stores.push(store)

    expect(store.getMeta().maintenanceEnabled).toBe(true)
    expect(store.getSessionState('session-1').resumeFromSeq).toBeUndefined()
    expect(store.getSessionState('session-1').needsResumeBoundary).toBeUndefined()
  })
})
