import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createRpcHandler, type RpcDispatcher, type RpcRequest, type RpcResponse } from '../../src/api/http.js'
import type { RpcMethod, RpcPayload } from '../../src/contract.js'

function setup(
  call: (method: RpcMethod, payload: RpcPayload) => Promise<unknown> = async () => ({ entries: [] }),
  maxBodyBytes = 128,
) {
  const handler = createRpcHandler({ call } as unknown as RpcDispatcher, { maxBodyBytes })
  return { handler, call }
}

async function request(
  handler: (req: RpcRequest, res: RpcResponse) => Promise<void>,
  options: {
    method?: string
    url?: string
    headers?: Record<string, string>
    body?: string
  } = {},
) {
  const body = options.body ?? JSON.stringify({ scope: { kind: 'global' } })
  const req = Readable.from([body]) as unknown as RpcRequest
  req.method = options.method ?? 'POST'
  req.url = options.url ?? '/snail-memory/rpc/list'
  req.headers = {
    'content-type': 'application/json; charset=utf-8',
    'x-snail-memory': '1',
    ...options.headers,
  }
  let responseBody = ''
  const res: RpcResponse & { headers: Record<string, string> } = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(chunk?: string) { responseBody += chunk ?? '' },
  }
  await handler(req, res)
  return { status: res.statusCode, body: responseBody ? JSON.parse(responseBody) as Record<string, unknown> : undefined }
}

describe('Snail Memory HTTP RPC', () => {
  it('dispatches a whitelisted POST method and returns its result envelope', async () => {
    const { handler } = setup(async (method, payload) => ({ method, payload }))
    const response = await request(handler)

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ ok: true, value: { method: 'list' } })
  })

  it('validates and dispatches disable with only a session id', async () => {
    const { handler } = setup(async (method, payload) => ({ method, payload }))
    const response = await request(handler, {
      url: '/snail-memory/rpc/disable',
      body: JSON.stringify({ sessionId: 'session-1' }),
    })

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ ok: true, value: { method: 'disable', payload: { sessionId: 'session-1' } } })
  })

  it('validates an explicit workspace recall scope for enable', async () => {
    const { handler } = setup(async (method, payload) => ({ method, payload }))
    const response = await request(handler, {
      url: '/snail-memory/rpc/enable',
      body: JSON.stringify({ sessionId: 'session-1', layer: 'workspace', workspaceId: 'workspace-2' }),
    })

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      ok: true,
      value: { method: 'enable', payload: { sessionId: 'session-1', layer: 'workspace', workspaceId: 'workspace-2' } },
    })
  })

  it('rejects unknown methods and non-POST transport without entering the controller', async () => {
    let calls = 0
    const { handler } = setup(async () => { calls += 1; return {} })

    expect((await request(handler, { url: '/snail-memory/rpc/dropSession' })).status).toBe(404)
    expect((await request(handler, { method: 'GET' })).status).toBe(405)
    expect(calls).toBe(0)
  })

  it('requires JSON and the custom same-origin header', async () => {
    const { handler } = setup()

    expect((await request(handler, { headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect((await request(handler, { headers: { 'x-snail-memory': '' } })).status).toBe(403)
  })

  it('bounds the request body and rejects malformed JSON', async () => {
    const { handler } = setup()

    expect((await request(handler, { body: 'x'.repeat(129) })).status).toBe(413)
    expect((await request(handler, { body: '{' })).status).toBe(400)
  })

  it('validates payload shape before dispatch and returns no stack or internal path', async () => {
    let calls = 0
    const { handler } = setup(async () => { calls += 1; throw new Error('C:\\private\\state.v1.json exploded') })

    const invalid = await request(handler, { url: '/snail-memory/rpc/enable', body: JSON.stringify({ sessionId: '', layer: 'other' }) })
    expect(invalid.status).toBe(400)
    expect(invalid.body).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(calls).toBe(0)

    const failure = await request(handler)
    expect(failure.status).toBe(500)
    expect(JSON.stringify(failure.body)).not.toContain('private')
    expect(JSON.stringify(failure.body)).not.toContain('exploded')
  })

  it('rejects invalid lifecycle settings before dispatch', async () => {
    let calls = 0
    const { handler } = setup(async () => { calls += 1; return {} }, 512)

    const retentionDays = {
      'environment-fact': 30,
      'project-convention': 180,
      troubleshooting: 180,
      preference: 0,
      'long-term-decision': 0,
    }
    const response = await request(handler, {
      url: '/snail-memory/rpc/updateSettings',
      body: JSON.stringify({ reviewEveryUserTurns: 15, idleDelayMinutes: 60, consolidationCooldownHours: -2, globalConsolidationCooldownDays: 7, snapshotTokenBudget: 1_200, retentionDays }),
    })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

    const invalidRetention = await request(handler, {
      url: '/snail-memory/rpc/updateSettings',
      body: JSON.stringify({
        reviewEveryUserTurns: 15,
        idleDelayMinutes: 60,
        consolidationCooldownHours: 20,
        globalConsolidationCooldownDays: 7,
        snapshotTokenBudget: 1_200,
        retentionDays: { ...retentionDays, 'environment-fact': -1 },
      }),
    })
    expect(invalidRetention.status).toBe(400)
    expect(invalidRetention.body).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

    const invalidGlobalDelay = await request(handler, {
      url: '/snail-memory/rpc/updateSettings',
      body: JSON.stringify({
        reviewEveryUserTurns: 15,
        idleDelayMinutes: 60,
        consolidationCooldownHours: 20,
        globalConsolidationCooldownDays: -1,
        snapshotTokenBudget: 1_200,
        retentionDays,
      }),
    })
    expect(invalidGlobalDelay.status).toBe(400)

    const invalidSnapshotBudget = await request(handler, {
      url: '/snail-memory/rpc/updateSettings',
      body: JSON.stringify({
        reviewEveryUserTurns: 15,
        idleDelayMinutes: 60,
        consolidationCooldownHours: 20,
        globalConsolidationCooldownDays: 7,
        snapshotTokenBudget: 0,
        retentionDays,
      }),
    })
    expect(invalidSnapshotBudget.status).toBe(400)
    expect(invalidSnapshotBudget.body).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(calls).toBe(0)
  })
})

describe('setMaintenance RPC validation', () => {
  it('dispatches a boolean gate change and rejects a missing or non-boolean flag', async () => {
    const seen: unknown[] = []
    const { handler } = setup(async (method, payload) => {
      seen.push(payload)
      return { enabled: false, droppedIntents: 2 }
    })

    const ok = await request(handler, { url: '/snail-memory/rpc/setMaintenance', body: JSON.stringify({ enabled: false }) })
    expect(ok).toMatchObject({ status: 200, body: { ok: true, value: { enabled: false, droppedIntents: 2 } } })
    expect(seen).toEqual([{ enabled: false }])

    for (const body of ['{}', JSON.stringify({ enabled: 'off' }), JSON.stringify({ enabled: 1 })]) {
      const rejected = await request(handler, { url: '/snail-memory/rpc/setMaintenance', body })
      expect(rejected.status).toBe(400)
      expect(rejected.body).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    }
    expect(seen).toHaveLength(1)
  })
})
