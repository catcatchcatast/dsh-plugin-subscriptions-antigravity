import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmError, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { CodexAdapter } from '../src/providers/codex.js'
import {
  CodexWebSocketPool,
  CODEX_WS_BETA_HEADER,
  type CodexWebSocketFactory,
  type CodexWebSocketLike,
} from '../src/providers/codex-websocket.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CallAuditStore, auditedAccountAdapter } from '../src/call-audit.js'
import { resetProxyForTests } from '../src/http.js'
import type { CodexSession } from '../src/auth/store.js'

class FakeWebSocket implements CodexWebSocketLike {
  readyState = 0
  readonly sent: string[] = []
  closed = false
  closeReason?: string
  private readonly listeners = new Map<string, Set<{ fn: (event: unknown) => void; once: boolean }>>()

  constructor(
    public readonly url: string,
    public readonly headers: Record<string, string>,
    private readonly handler: (ws: FakeWebSocket, frame: Record<string, unknown>) => void,
    options?: { openError?: Error; autoOpen?: boolean },
  ) {
    if (options?.openError) {
      queueMicrotask(() => {
        this.readyState = 3
        this.emit('error', { error: options.openError, message: options.openError!.message })
      })
    } else if (options?.autoOpen !== false) {
      queueMicrotask(() => {
        if (this.closed) return
        this.readyState = 1
        this.emit('open', {})
      })
    }
  }

  addEventListener(type: string, fn: (event: unknown) => void, opts?: { once?: boolean }): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add({ fn, once: opts?.once === true })
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const entry of set) {
      if (entry.fn === fn) set.delete(entry)
    }
  }

  emit(type: string, event: unknown): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry)
      entry.fn(event)
    }
  }

  pushEvent(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  send(data: string): void {
    this.sent.push(data)
    const parsed = JSON.parse(data) as Record<string, unknown>
    queueMicrotask(() => {
      if (!this.closed) this.handler(this, parsed)
    })
  }

  close(code = 1000, reason?: string): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    this.readyState = 3
    this.emit('close', { code, reason: reason ?? '' })
  }
}

function makeTokens(sessions: Record<string, CodexSession>): AccountTokenManager<CodexSession> {
  const keys = Object.keys(sessions)
  return new AccountTokenManager<CodexSession>({
    provider: 'codex',
    displayName: 'ChatGPT (Codex)',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async current => ({ ...current, accessToken: `${current.accessToken}-refreshed` }),
      isPermanent: () => false,
    }),
    io: {
      list: async () => keys.map(key => ({ key, session: sessions[key]! })),
      get: async key => sessions[key ?? keys[0]!] ?? undefined,
      save: async (key, session) => { sessions[key] = session },
      remove: async key => { delete sessions[key] },
      resolve: async key => key,
    },
  })
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('Codex WebSocket pool strictly isolates connections and continuations per (accountKey, sessionId)', async () => {
  const sessions: Record<string, CodexSession> = {
    'acct-a': { accessToken: 'tok-a', refreshToken: 'ref-a', accountId: 'org-a', expiresAt: Date.now() + 3_600_000 },
    'acct-b': { accessToken: 'tok-b', refreshToken: 'ref-b', accountId: 'org-b', expiresAt: Date.now() + 3_600_000 },
  }
  const sockets: FakeWebSocket[] = []
  let seq = 0
  const factory: CodexWebSocketFactory = (url, opts) => {
    const ws = new FakeWebSocket(url, opts.headers, (sock, frame) => {
      const id = `resp_${++seq}`
      sock.pushEvent({ type: 'response.created', response: { id } })
      sock.pushEvent({ type: 'response.output_text.delta', item_id: `msg_${seq}`, delta: `reply-${opts.headers['chatgpt-account-id']}-${seq}` })
      sock.pushEvent({ type: 'response.completed', response: { id, usage: { input_tokens: 10, output_tokens: 3 } } })
    })
    sockets.push(ws)
    return ws
  }

  const pool = new CodexWebSocketPool({ createSocket: factory })
  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    wsPool: pool,
  })
  const sid = 'shared-session' as NonNullable<GenerateOptions['sessionId']>

  // Turn 1 on Account A
  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello from A' }] }],
  }, 'acct-a'))
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0]!.headers.authorization, 'Bearer tok-a')
  assert.equal(sockets[0]!.headers['chatgpt-account-id'], 'org-a')
  assert.equal(sockets[0]!.headers['openai-beta'], CODEX_WS_BETA_HEADER)

  // Turn 1 on Account B with the SAME sessionId MUST open a separate socket and NEVER reuse Account A's socket/continuation
  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello from A' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply-org-a-1' }] },
      { role: 'user', content: [{ type: 'text', text: 'now on B' }] },
    ],
  }, 'acct-b'))
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1]!.headers.authorization, 'Bearer tok-b')
  assert.equal(sockets[1]!.headers['chatgpt-account-id'], 'org-b')
  const frameB = JSON.parse(sockets[1]!.sent[0]!) as Record<string, unknown>
  assert.equal(frameB.previous_response_id, undefined, 'Account B must send full context, never Account A response id')

  // Turn 2 on Account A reuses Account A's socket and sends incremental delta
  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello from A' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply-org-a-1' }] },
      { role: 'user', content: [{ type: 'text', text: 'follow up on A' }] },
    ],
  }, 'acct-a'))
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0]!.sent.length, 2)
  const frameA2 = JSON.parse(sockets[0]!.sent[1]!) as Record<string, unknown>
  assert.equal(frameA2.previous_response_id, 'resp_1')
  assert.equal((frameA2.input as unknown[]).length, 1)

  // Clearing Account A closes only Account A's socket; Account B stays open and cached
  adapter.clearWebSocketState('acct-a')
  assert.equal(sockets[0]!.closed, true)
  assert.equal(sockets[1]!.closed, false)
  assert.equal(pool.size, 1)

  adapter.dispose()
  assert.equal(sockets[1]!.closed, true)
  assert.equal(pool.size, 0)
})

test('Multi-turn tool + image conversation sends ONLY delta on Turn 2 and audits byte savings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-img-'))
  process.env.DSH_HOME = dir
  const store = new CallAuditStore(join(dir, 'calls.jsonl'))
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'secret-tok', refreshToken: 'secret-ref', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const bigImageBytes = Buffer.alloc(64 * 1024, 0xab)
  const smallImageBytes = Buffer.alloc(1024, 0xcd)
  const attachments = {
    readImage: async (ref: { attachmentId: string }) => ({
      data: ref.attachmentId === 'img-1' ? bigImageBytes : smallImageBytes,
      ref: {
        attachmentId: ref.attachmentId,
        mediaType: 'image/png',
        bytes: ref.attachmentId === 'img-1' ? bigImageBytes.length : smallImageBytes.length,
        width: 640,
        height: 360,
      },
    }),
  } as unknown as AttachmentStore

  const sockets: FakeWebSocket[] = []
  let turn = 0
  const factory: CodexWebSocketFactory = (url, opts) => {
    const ws = new FakeWebSocket(url, opts.headers, (sock) => {
      turn += 1
      const id = `resp_t${turn}`
      sock.pushEvent({ type: 'response.created', response: { id } })
      if (turn === 1) {
        sock.pushEvent({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'snap' } })
        sock.pushEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"step":1}' })
        sock.pushEvent({ type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'snap', arguments: '{"step":1}' } })
      } else {
        sock.pushEvent({ type: 'response.output_text.delta', item_id: `msg_${turn}`, delta: `done-${turn}` })
      }
      sock.pushEvent({ type: 'response.completed', response: { id, usage: { input_tokens: 100, output_tokens: 12 } } })
    })
    sockets.push(ws)
    return ws
  }

  const raw = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    resolveAttachments: () => attachments,
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: factory,
  })
  const adapter = auditedAccountAdapter(raw, 'codex', store, async key => ({ key, label: 'Main' }))
  const sid = 'maa-session' as NonNullable<GenerateOptions['sessionId']>
  const tools = [{ name: 'snap', description: 'take screenshot', parameters: { type: 'object', properties: {} } }]

  // Turn 1: user sends large 64 KiB screenshot
  const chunks1 = await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid, tools,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'check screen' },
        { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: bigImageBytes.length } } as never,
      ],
    }],
  }, 'acct-1'))
  assert.ok(chunks1.some(c => c.type === 'finish' && c.reason.kind === 'tool-calls'))

  // Turn 2: DSH sends full history (including Turn 1 big screenshot + tool_call + Turn 2 tool result with small screenshot)
  const chunks2 = await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid, tools,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check screen' },
          { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: bigImageBytes.length } } as never,
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'snap', arguments: '{"step":1}' }],
      },
      {
        role: 'tool' as never,
        toolCallId: ToolCallId('call_1'),
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', attachment: { attachmentId: 'img-2', mediaType: 'image/png', bytes: smallImageBytes.length } } as never,
        ],
      } as never,
    ],
  }, 'acct-1'))
  assert.ok(chunks2.some(c => c.type === 'text-delta' && c.text === 'done-2'))
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0]!.sent.length, 2)

  const wire1 = sockets[0]!.sent[0]!
  const wire2 = sockets[0]!.sent[1]!
  const frame2 = JSON.parse(wire2) as Record<string, unknown>
  assert.equal(frame2.previous_response_id, 'resp_t1')
  assert.ok(Buffer.byteLength(wire1) > 85_000, 'Turn 1 contains the 64KiB base64 image')
  assert.ok(Buffer.byteLength(wire2) < 6_000, `Turn 2 delta must omit Turn 1 image (got ${Buffer.byteLength(wire2)} bytes)`)
  assert.equal(wire2.includes(bigImageBytes.toString('base64').slice(0, 64)), false)

  // Turn 3: simulate /compact (prefix changed) -> must automatically drop previous_response_id and send full context
  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid, tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compacted summary + new prompt' }] }],
  }, 'acct-1'))
  const frame3 = JSON.parse(sockets[0]!.sent[2]!) as Record<string, unknown>
  assert.equal(frame3.previous_response_id, undefined)

  // Verify audit records capture incremental flag and byte savings without leaking secrets
  const records = (await store.callAudit(sid)).records
  const starts = records.filter(r => r.event === 'start')
  assert.equal(starts.length, 3)
  assert.equal(starts[0]!.requestBody?.transport, 'websocket')
  assert.equal(starts[0]!.requestBody?.incremental, false)
  assert.equal(starts[1]!.requestBody?.transport, 'websocket')
  assert.equal(starts[1]!.requestBody?.incremental, true)
  assert.ok((starts[1]!.requestBody?.wireBytes ?? Infinity) < (starts[1]!.requestBody?.fullPlainBytes ?? 0) / 10)
  assert.equal(starts[2]!.requestBody?.incremental, false)
  assert.equal(JSON.stringify(records).includes('secret-'), false)

  raw.dispose()
})

test('Token rotation evicts old socket and opens a fresh socket with the new token', async () => {
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-v1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const sockets: FakeWebSocket[] = []
  let seq = 0
  const factory: CodexWebSocketFactory = (url, opts) => {
    const ws = new FakeWebSocket(url, opts.headers, (sock) => {
      const id = `resp_${++seq}`
      sock.pushEvent({ type: 'response.created', response: { id } })
      sock.pushEvent({ type: 'response.output_text.delta', item_id: `m_${seq}`, delta: 'ok' })
      sock.pushEvent({ type: 'response.completed', response: { id, usage: { input_tokens: 5, output_tokens: 1 } } })
    })
    sockets.push(ws)
    return ws
  }

  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: factory,
  })
  const sid = 'rot-session' as NonNullable<GenerateOptions['sessionId']>

  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
  }, 'acct-1'))
  assert.equal(sockets.length, 1)

  // Rotate token in store
  sessions['acct-1'] = { ...sessions['acct-1']!, accessToken: 'tok-v2' }
  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  }, 'acct-1'))
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0]!.closed, true)
  assert.equal(sockets[1]!.headers.authorization, 'Bearer tok-v2')
  assert.equal(JSON.parse(sockets[1]!.sent[0]!).previous_response_id, undefined)

  adapter.dispose()
})

test('WebSocket handshake failure transparently falls back to HTTP+Zstd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-fb-'))
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const factory: CodexWebSocketFactory = (url, opts) =>
    new FakeWebSocket(url, opts.headers, () => {}, { openError: new Error('proxy rejected upgrade 502') })

  let httpCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    httpCalls += 1
    return new Response(
      'data: {"type":"response.output_text.delta","item_id":"i1","delta":"http-fallback-ok"}\n\n'
      + 'data: {"type":"response.completed","response":{"id":"resp_http","usage":{"input_tokens":5,"output_tokens":2}}}\n\n'
      + 'data: [DONE]\n\n',
    )
  })

  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    requestCompression: 'zstd',
    webSocketFactory: factory,
  })
  const chunks = await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol',
    sessionId: 'fb-session' as NonNullable<GenerateOptions['sessionId']>,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }, 'acct-1'))
  assert.equal(httpCalls, 1)
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'http-fallback-ok'))
  adapter.dispose()
})

test('Rejected previous_response_id retries once with full context over fresh socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-prev-'))
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const sid = 'stale-prev' as NonNullable<GenerateOptions['sessionId']>
  const sockets: FakeWebSocket[] = []
  let first = true
  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: (url, opts) => {
      const ws = new FakeWebSocket(url, opts.headers, (sock, frame) => {
        if (typeof frame.previous_response_id === 'string') {
          sock.pushEvent({
            type: 'error',
            error: { code: 'previous_response_not_found', message: 'previous_response_id not found' },
          })
          return
        }
        const id = first ? 'resp_1' : 'resp_2'
        first = false
        sock.pushEvent({ type: 'response.created', response: { id } })
        sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm', delta: id === 'resp_1' ? 'first-ok' : 'recovered' })
        sock.pushEvent({ type: 'response.completed', response: { id, usage: { input_tokens: 8, output_tokens: 2 } } })
      })
      sockets.push(ws)
      return ws
    },
  })

  await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 't1' }] }],
  }, 'acct-1'))

  const chunks2 = await drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 't1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first-ok' }] },
      { role: 'user', content: [{ type: 'text', text: 't2' }] },
    ],
  }, 'acct-1'))
  assert.ok(chunks2.some(c => c.type === 'text-delta' && c.text === 'recovered'))
  assert.equal(sockets.length, 2, 'opened a fresh socket after previous_response_not_found')
  assert.equal(sockets[0]!.closed, true)
  assert.equal(JSON.parse(sockets[1]!.sent[0]!).previous_response_id, undefined)
  assert.equal((JSON.parse(sockets[1]!.sent[0]!).input as unknown[]).length, 3)

  adapter.dispose()
})

test('WebSocket usage_limit_reached maps to RATE_LIMIT with retry delay and does not fall back to HTTP', async (t) => {
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const factory: CodexWebSocketFactory = (url, opts) =>
    new FakeWebSocket(url, opts.headers, (sock) => {
      sock.pushEvent({
        type: 'error',
        error: { code: 'usage_limit_reached', message: 'limit reached', resets_in_seconds: 120 },
      })
    })
  let httpCalls = 0
  t.mock.method(globalThis, 'fetch', async () => { httpCalls += 1; return new Response('') })

  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: factory,
  })
  await assert.rejects(
    drain(adapter.streamAccount({
      provider: 'codex', model: 'gpt-6.2-sol',
      sessionId: 'rl-session' as NonNullable<GenerateOptions['sessionId']>,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, 'acct-1')),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      const retryMs = error.failure.providerRetryAfterMs ?? error.providerRetryAfterMs
      assert.ok(typeof retryMs === 'number' && retryMs > 100_000)
      return true
    },
  )
  assert.equal(httpCalls, 0)
  adapter.dispose()
})

test('Mid-stream WebSocket drop throws STREAM_CLOSED without duplicating output via HTTP fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-drop-'))
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const factory: CodexWebSocketFactory = (url, opts) =>
    new FakeWebSocket(url, opts.headers, (sock) => {
      sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm1', delta: 'partial' })
      sock.close(1006, 'network drop')
    })
  let httpCalls = 0
  t.mock.method(globalThis, 'fetch', async () => { httpCalls += 1; return new Response('') })

  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: factory,
  })
  await assert.rejects(
    drain(adapter.streamAccount({
      provider: 'codex', model: 'gpt-6.2-sol',
      sessionId: 'drop-session' as NonNullable<GenerateOptions['sessionId']>,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, 'acct-1')),
    (error: unknown) => error instanceof LlmError && error.code === 'STREAM_CLOSED',
  )
  assert.equal(httpCalls, 0)
  adapter.dispose()
})

test('Audit persistence failure rejects BEFORE sending any WebSocket frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ws-audit-fail-'))
  process.env.DSH_HOME = dir
  const blocker = join(dir, 'not-a-dir')
  await writeFile(blocker, 'x')
  const store = new CallAuditStore(join(blocker, 'calls.jsonl'))
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  let framesSent = 0
  const factory: CodexWebSocketFactory = (url, opts) =>
    new FakeWebSocket(url, opts.headers, () => { framesSent += 1 })
  const raw = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    webSocketFactory: factory,
  })
  const adapter = auditedAccountAdapter(raw, 'codex', store, async key => ({ key }))
  await assert.rejects(
    drain(adapter.streamAccount({
      provider: 'codex', model: 'gpt-6.2-sol',
      sessionId: 's' as NonNullable<GenerateOptions['sessionId']>,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }, 'acct-1')),
  )
  assert.equal(framesSent, 0)
  raw.dispose()
})

test('Concurrent requests for the same (account, session) isolate onto an ephemeral socket without interleaving frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-conc-'))
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const sockets: FakeWebSocket[] = []
  let releaseFirst!: () => void
  const firstHold = new Promise<void>(resolve => { releaseFirst = resolve })

  const factory: CodexWebSocketFactory = (url, opts) => {
    const idx = sockets.length
    const ws = new FakeWebSocket(url, opts.headers, (sock) => {
      if (idx === 0) {
        void firstHold.then(() => {
          sock.pushEvent({ type: 'response.created', response: { id: 'resp_primary' } })
          sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm0', delta: 'primary' })
          sock.pushEvent({ type: 'response.completed', response: { id: 'resp_primary', usage: { input_tokens: 5, output_tokens: 1 } } })
        })
      } else {
        sock.pushEvent({ type: 'response.created', response: { id: 'resp_ephemeral' } })
        sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm1', delta: 'ephemeral' })
        sock.pushEvent({ type: 'response.completed', response: { id: 'resp_ephemeral', usage: { input_tokens: 5, output_tokens: 1 } } })
      }
    })
    sockets.push(ws)
    return ws
  }

  const pool = new CodexWebSocketPool({ createSocket: factory })
  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.2-sol' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    wsPool: pool,
  })
  const sid = 'conc-session' as NonNullable<GenerateOptions['sessionId']>

  const p1 = drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
  }, 'acct-1'))
  // Wait briefly for primary socket to be acquired and in-use
  await new Promise(r => setTimeout(r, 20))
  const p2 = drain(adapter.streamAccount({
    provider: 'codex', model: 'gpt-6.2-sol', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'concurrent' }] }],
  }, 'acct-1'))

  const chunks2 = await p2
  assert.ok(chunks2.some(c => c.type === 'text-delta' && c.text === 'ephemeral'))
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1]!.closed, true, 'ephemeral socket closes immediately after concurrent call finishes')
  assert.equal(sockets[0]!.closed, false, 'primary socket stays alive')

  releaseFirst()
  const chunks1 = await p1
  assert.ok(chunks1.some(c => c.type === 'text-delta' && c.text === 'primary'))
  assert.equal(pool.size, 1)
  adapter.dispose()
})

test('providerRetryPolicy enables host retry on STREAM_CLOSED and mid-stream 1012 drop recovers on fresh socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-ws-1012-'))
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  const sessions: Record<string, CodexSession> = {
    'acct-1': { accessToken: 'tok-1', refreshToken: 'ref-1', accountId: 'org-1', expiresAt: Date.now() + 3_600_000 },
  }
  const sockets: FakeWebSocket[] = []
  let callIndex = 0
  const pool = new CodexWebSocketPool({
    createSocket: (url, opts) => {
      const idx = callIndex++
      const ws = new FakeWebSocket(url, opts.headers, (sock) => {
        if (idx === 0) {
          sock.pushEvent({ type: 'response.created', response: { id: 'resp_drop' } })
          sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm1', delta: 'partial' })
          sock.close(1012, '')
          return
        }
        sock.pushEvent({ type: 'response.created', response: { id: 'resp_retry_ok' } })
        sock.pushEvent({ type: 'response.output_text.delta', item_id: 'm2', delta: 'clean-retry-ok' })
        sock.pushEvent({ type: 'response.completed', response: { id: 'resp_retry_ok', usage: { input_tokens: 10, output_tokens: 3 } } })
      })
      sockets.push(ws)
      return ws
    },
  })
  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-6.3-astra' }],
    discovery: false,
    tokens: makeTokens(sessions),
    streamIdleTimeoutMs: 5000,
    transport: 'auto',
    wsPool: pool,
  })
  const policy = adapter.providerRetryPolicy('codex')
  assert.equal(policy.mode, 'normal')
  assert.ok(policy.retryableCodes.includes('STREAM_CLOSED'), 'STREAM_CLOSED must be retried by dsh-llm-retry')

  const sid = 'retry-1012-session' as NonNullable<GenerateOptions['sessionId']>
  const req: GenerateOptions = {
    provider: 'codex', model: 'gpt-6.3-astra', sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'finish summary' }] }],
  }
  await assert.rejects(() => drain(adapter.streamAccount(req, 'acct-1')), (err: unknown) =>
    err instanceof LlmError && err.code === 'STREAM_CLOSED' && /1012/.test(err.message),
  )
  assert.equal(pool.size, 0, 'broken 1012 socket must be evicted before host retry')

  const retryChunks = await drain(adapter.streamAccount(req, 'acct-1'))
  assert.ok(retryChunks.some(c => c.type === 'text-delta' && c.text === 'clean-retry-ok'))
  assert.equal(sockets.length, 2, 'host retry must open a fresh WebSocket')
  assert.equal(pool.size, 1)
  adapter.dispose()
})
