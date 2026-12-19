/**
 * Account-isolated WebSocket incremental transport for ChatGPT (Codex) Responses.
 *
 * Each pooled socket is strictly keyed by `(accountKey, sessionId)` and bound to
 * the exact `accountId`, `accessToken`, and proxy generation so account switches,
 * logouts, token rotations, or proxy changes can never reuse another account's
 * connection or server-side continuation state.
 *
 * To avoid pinning multi-megabyte base64 image payloads in memory across turns,
 * prefix matching hashes the request header and each `input` item with SHA-256
 * instead of retaining full request bodies on the pool entry.
 */

import { createHash } from 'node:crypto'
import { WebSocket as UndiciWebSocket, type Dispatcher } from 'undici'
import { LlmError, type ContentBlock, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  ResponsesStreamTranslator,
  responsesFailure,
  toResponsesInput,
  type ResponsesStreamEvent,
} from '../translate/responses.js'
import { resetFromFields } from './rate-limit.js'

export type CodexTransportMode = 'http' | 'auto'

export const CODEX_WS_URL = 'wss://chatgpt.com/backend-api/codex/responses'
export const CODEX_WS_BETA_HEADER = 'responses_websockets=2026-02-06'
export const CODEX_WS_IDLE_TTL_MS = 5 * 60_000
export const CODEX_WS_MAX_AGE_MS = 45 * 60_000
export const CODEX_WS_CONNECT_TIMEOUT_MS = 15_000
export const CODEX_WS_MAX_POOL_ENTRIES = 64

const CODEX_WS_OPEN = 1
const CODEX_WS_RESET_FIELDS = ['resets_in_seconds', 'reset_after_seconds', 'resets_at', 'reset_at'] as const

/** Minimal WebSocket surface required by the pool (matches undici WebSocket). */
export interface CodexWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void, options?: { once?: boolean }): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export type CodexWebSocketFactory = (
  url: string,
  options: { headers: Record<string, string>; dispatcher?: Dispatcher },
) => CodexWebSocketLike

/** Per-connection incremental continuation snapshot (hashes only, no retained base64 blobs). */
export interface CodexWebSocketContinuation {
  readonly headerHash: string
  readonly baselineItemHashes: readonly string[]
  readonly lastResponseId: string
}

export interface CodexWebSocketPoolEntry {
  readonly key: string
  readonly accountKey: string
  readonly sessionId: string
  readonly accountId: string
  readonly accessToken: string
  readonly proxyGeneration: number
  readonly socket: CodexWebSocketLike
  readonly createdAt: number
  lastUsedAt: number
  inUse: boolean
  idleTimer?: ReturnType<typeof setTimeout> | undefined
  continuation?: CodexWebSocketContinuation | undefined
}

export interface CodexWebSocketPoolOptions {
  readonly idleTtlMs?: number
  readonly maxAgeMs?: number
  readonly connectTimeoutMs?: number
  readonly maxEntries?: number
  readonly now?: () => number
  readonly createSocket?: CodexWebSocketFactory
}

export interface AcquireWebSocketParams {
  readonly url: string
  readonly accountKey: string
  readonly sessionId?: string
  readonly accountId: string
  readonly accessToken: string
  readonly headers: Record<string, string>
  readonly dispatcher?: Dispatcher
  readonly proxyGeneration: number
  readonly signal?: AbortSignal
}

export interface AcquiredWebSocket {
  readonly socket: CodexWebSocketLike
  readonly entry?: CodexWebSocketPoolEntry
  readonly reused: boolean
  release(keep: boolean): void
}

/**
 * Thrown when WebSocket setup or pre-output transport fails in a way that is
 * safe to transparently fall back to the HTTP+Zstd transport.
 */
export class CodexWebSocketFallbackError extends Error {
  readonly status?: number | undefined
  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CodexWebSocketFallbackError'
    this.status = options?.status
  }
}

/**
 * Thrown when the upstream rejects a `previous_response_id` delta before any
 * output was emitted, signalling that one full-context retry is safe.
 */
export class CodexWebSocketPreviousResponseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CodexWebSocketPreviousResponseError'
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function sha256Json(value: unknown): string {
  return sha256Text(JSON.stringify(value))
}

/** Hash all request fields except `input` and `previous_response_id`. */
export function codexRequestHeaderHash(body: Record<string, unknown>): string {
  const { input: _input, previous_response_id: _previousResponseId, ...rest } = body
  return sha256Json(rest)
}

/** Hash one wire `input` item deterministically without retaining its bytes. */
export function codexInputItemHash(item: Record<string, unknown>): string {
  return sha256Json(item)
}

export interface PreparedWebSocketRequest {
  readonly wireBody: Record<string, unknown>
  readonly incremental: boolean
  readonly headerHash: string
  readonly fullItemHashes: readonly string[]
  readonly fullPlainBytes: number
  readonly previousResponseId?: string
}

/**
 * Compute whether the full request body extends the connection's last baseline
 * and can therefore be sent as a `previous_response_id` delta.
 */
export function prepareCodexWebSocketRequest(
  fullBody: Record<string, unknown>,
  continuation: CodexWebSocketContinuation | undefined,
): PreparedWebSocketRequest {
  const fullInput = Array.isArray(fullBody.input) ? (fullBody.input as Record<string, unknown>[]) : []
  const { input: _input, previous_response_id: _previousResponseId, ...rest } = fullBody
  const headerJson = JSON.stringify(rest)
  const headerHash = sha256Text(headerJson)
  let fullPlainBytes = Buffer.byteLength(headerJson, 'utf8') + 12
  const fullItemHashes: string[] = []
  for (const item of fullInput) {
    const itemJson = JSON.stringify(item)
    fullPlainBytes += Buffer.byteLength(itemJson, 'utf8') + 1
    fullItemHashes.push(sha256Text(itemJson))
  }

  if (
    continuation !== undefined
    && continuation.headerHash === headerHash
    && fullItemHashes.length > continuation.baselineItemHashes.length
  ) {
    let prefixMatches = true
    for (let i = 0; i < continuation.baselineItemHashes.length; i += 1) {
      if (fullItemHashes[i] !== continuation.baselineItemHashes[i]) {
        prefixMatches = false
        break
      }
    }
    if (prefixMatches) {
      const delta = fullInput.slice(continuation.baselineItemHashes.length)
      return {
        wireBody: {
          ...fullBody,
          previous_response_id: continuation.lastResponseId,
          input: delta,
        },
        incremental: true,
        headerHash,
        fullItemHashes,
        fullPlainBytes,
        previousResponseId: continuation.lastResponseId,
      }
    }
  }

  return {
    wireBody: fullBody,
    incremental: false,
    headerHash,
    fullItemHashes,
    fullPlainBytes,
  }
}

/**
 * Build the next-turn continuation baseline from the current turn's full input
 * hashes plus the assistant blocks emitted during this turn, projected through
 * the exact same Responses translator DSH will apply on the next request.
 */
export function buildNextCodexContinuation(
  headerHash: string,
  fullItemHashes: readonly string[],
  emittedBlocks: readonly ContentBlock[],
  responseId: string,
  normalizeInput?: (input: Record<string, unknown>[]) => Record<string, unknown>[],
): CodexWebSocketContinuation {
  const assistantResolved = toResponsesInput([{ role: 'assistant', content: emittedBlocks }]).input
  const normalizedAssistant = normalizeInput ? normalizeInput(assistantResolved) : assistantResolved
  return {
    headerHash,
    baselineItemHashes: [...fullItemHashes, ...normalizedAssistant.map(codexInputItemHash)],
    lastResponseId: responseId,
  }
}

function closeSocketSilently(socket: CodexWebSocketLike, code = 1000, reason = 'closed'): void {
  try {
    if (socket.readyState === 0 || socket.readyState === CODEX_WS_OPEN) {
      socket.close(code, reason)
    }
  } catch {
    // Best-effort close on already-closing sockets.
  }
}

function defaultCreateSocket(
  url: string,
  options: { headers: Record<string, string>; dispatcher?: Dispatcher },
): CodexWebSocketLike {
  const init: Record<string, unknown> = { headers: options.headers }
  if (options.dispatcher !== undefined) init.dispatcher = options.dispatcher
  return new UndiciWebSocket(url, init as never) as unknown as CodexWebSocketLike
}

function extractEventError(event: unknown): { error: unknown; message: string; status?: number } {
  const rec = (typeof event === 'object' && event !== null ? event : {}) as Record<string, unknown>
  const nested = rec.error
  const cause = nested ?? event
  let message = 'WebSocket error'
  if (nested instanceof Error && nested.message) message = nested.message
  else if (typeof rec.message === 'string' && rec.message) message = rec.message
  else if (typeof nested === 'string' && nested) message = nested

  let status: number | undefined
  for (const candidate of [rec.statusCode, rec.status, (nested as Record<string, unknown> | undefined)?.statusCode, (nested as Record<string, unknown> | undefined)?.status]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      status = candidate
      break
    }
  }
  if (status === undefined) {
    const match = /\b(401|403|404|429|500|502|503)\b/.exec(message)
    if (match) status = Number(match[1])
  }
  return { error: cause, message, ...(status === undefined ? {} : { status }) }
}

function openWebSocket(
  factory: CodexWebSocketFactory,
  url: string,
  headers: Record<string, string>,
  dispatcher: Dispatcher | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CodexWebSocketLike> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'))
  }
  return new Promise<CodexWebSocketLike>((resolve, reject) => {
    let socket: CodexWebSocketLike
    try {
      socket = factory(url, { headers, ...(dispatcher === undefined ? {} : { dispatcher }) })
    } catch (error) {
      reject(new CodexWebSocketFallbackError(`codex WebSocket init failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      return
    }
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onOpen = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onError = (event: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      closeSocketSilently(socket, 1000, 'open_error')
      const detail = extractEventError(event)
      reject(new CodexWebSocketFallbackError(
        `codex WebSocket connect failed: ${detail.message}`,
        { cause: detail.error, ...(detail.status === undefined ? {} : { status: detail.status }) },
      ))
    }
    const onClose = (event: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      const rec = (typeof event === 'object' && event !== null ? event : {}) as { code?: unknown; reason?: unknown }
      reject(new CodexWebSocketFallbackError(
        `codex WebSocket closed during handshake (code=${String(rec.code ?? '')} ${String(rec.reason ?? '')})`,
      ))
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      closeSocketSilently(socket, 1000, 'aborted')
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      closeSocketSilently(socket, 1000, 'connect_timeout')
      reject(new CodexWebSocketFallbackError(`codex WebSocket connect timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
    socket.addEventListener('open', onOpen, { once: true })
    socket.addEventListener('error', onError, { once: true })
    socket.addEventListener('close', onClose, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Account-isolated WebSocket pool keyed by `(accountKey, sessionId)`.
 * Never shares sockets across accounts, refreshed tokens, or proxy generations.
 */
export class CodexWebSocketPool {
  private readonly entries = new Map<string, CodexWebSocketPoolEntry>()
  private readonly idleTtlMs: number
  private readonly maxAgeMs: number
  private readonly connectTimeoutMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly createSocket: CodexWebSocketFactory

  constructor(options: CodexWebSocketPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? CODEX_WS_IDLE_TTL_MS
    this.maxAgeMs = options.maxAgeMs ?? CODEX_WS_MAX_AGE_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? CODEX_WS_CONNECT_TIMEOUT_MS
    this.maxEntries = options.maxEntries ?? CODEX_WS_MAX_POOL_ENTRIES
    this.now = options.now ?? (() => Date.now())
    this.createSocket = options.createSocket ?? defaultCreateSocket
  }

  /** Number of currently cached entries (for diagnostics and tests). */
  get size(): number {
    return this.entries.size
  }

  /** Build the composite pool key isolating every account and session. */
  private static cacheKey(accountKey: string, sessionId: string): string {
    return `${accountKey}\0${sessionId}`
  }

  private clearIdleTimer(entry: CodexWebSocketPoolEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private scheduleIdleEviction(entry: CodexWebSocketPoolEntry): void {
    this.clearIdleTimer(entry)
    if (this.idleTtlMs <= 0) return
    const timer = setTimeout(() => {
      if (this.entries.get(entry.key) === entry && !entry.inUse) {
        this.evictEntry(entry, 'idle_ttl')
      }
    }, this.idleTtlMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
    entry.idleTimer = timer
  }

  private evictEntry(entry: CodexWebSocketPoolEntry, reason: string): void {
    this.clearIdleTimer(entry)
    entry.continuation = undefined
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key)
    }
    closeSocketSilently(entry.socket, 1000, reason)
  }

  private evictOldestIfFull(): void {
    if (this.entries.size < this.maxEntries) return
    let oldest: CodexWebSocketPoolEntry | undefined
    for (const candidate of this.entries.values()) {
      if (candidate.inUse) continue
      if (oldest === undefined || candidate.lastUsedAt < oldest.lastUsedAt) {
        oldest = candidate
      }
    }
    if (oldest !== undefined) this.evictEntry(oldest, 'pool_capacity')
  }

  private isReusable(entry: CodexWebSocketPoolEntry, params: AcquireWebSocketParams, now: number): boolean {
    if (entry.inUse) return false
    if (entry.socket.readyState !== CODEX_WS_OPEN) return false
    if (entry.accountKey !== params.accountKey) return false
    if (entry.accountId !== params.accountId) return false
    if (entry.accessToken !== params.accessToken) return false
    if (entry.proxyGeneration !== params.proxyGeneration) return false
    if (now - entry.createdAt >= this.maxAgeMs) return false
    if (now - entry.lastUsedAt >= this.idleTtlMs) return false
    return true
  }

  /**
   * Acquire an open WebSocket for `(accountKey, sessionId)`. Reuses a warm
   * connection only when every identity, credential, proxy, and lifetime check
   * passes; concurrent calls on the same key get an uncached ephemeral socket
   * rather than interleaving frames.
   */
  async acquire(params: AcquireWebSocketParams): Promise<AcquiredWebSocket> {
    const now = this.now()
    if (params.sessionId !== undefined) {
      const key = CodexWebSocketPool.cacheKey(params.accountKey, params.sessionId)
      const existing = this.entries.get(key)
      if (existing !== undefined) {
        if (existing.inUse) {
          // Concurrent request on the same (account, session): open an uncached
          // ephemeral socket so neither stream corrupts the other's frames.
          const ephemeral = await openWebSocket(
            this.createSocket,
            params.url,
            params.headers,
            params.dispatcher,
            this.connectTimeoutMs,
            params.signal,
          )
          return {
            socket: ephemeral,
            reused: false,
            release: () => { closeSocketSilently(ephemeral, 1000, 'ephemeral_done') },
          }
        }
        if (this.isReusable(existing, params, now)) {
          existing.inUse = true
          this.clearIdleTimer(existing)
          return {
            socket: existing.socket,
            entry: existing,
            reused: true,
            release: (keep: boolean) => {
              existing.inUse = false
              existing.lastUsedAt = this.now()
              if (keep && existing.socket.readyState === CODEX_WS_OPEN && this.entries.get(existing.key) === existing) {
                this.scheduleIdleEviction(existing)
              } else {
                this.evictEntry(existing, keep ? 'socket_not_open' : 'released_drop')
              }
            },
          }
        }
        // Stale token, changed proxy, expired lifetime, or closed socket: drop it.
        this.evictEntry(existing, 'stale_evict')
      }

      const socket = await openWebSocket(
        this.createSocket,
        params.url,
        params.headers,
        params.dispatcher,
        this.connectTimeoutMs,
        params.signal,
      )
      this.evictOldestIfFull()
      const created: CodexWebSocketPoolEntry = {
        key,
        accountKey: params.accountKey,
        sessionId: params.sessionId,
        accountId: params.accountId,
        accessToken: params.accessToken,
        proxyGeneration: params.proxyGeneration,
        socket,
        createdAt: this.now(),
        lastUsedAt: this.now(),
        inUse: true,
      }
      // Drop entry immediately if the socket closes while idle in the pool.
      socket.addEventListener('close', () => {
        if (this.entries.get(created.key) === created && !created.inUse) {
          this.evictEntry(created, 'remote_close')
        }
      }, { once: true })
      this.entries.set(key, created)
      return {
        socket,
        entry: created,
        reused: false,
        release: (keep: boolean) => {
          created.inUse = false
          created.lastUsedAt = this.now()
          if (keep && created.socket.readyState === CODEX_WS_OPEN && this.entries.get(created.key) === created) {
            this.scheduleIdleEviction(created)
          } else {
            this.evictEntry(created, keep ? 'socket_not_open' : 'released_drop')
          }
        },
      }
    }

    // Stateless request (no sessionId): never pool.
    const socket = await openWebSocket(
      this.createSocket,
      params.url,
      params.headers,
      params.dispatcher,
      this.connectTimeoutMs,
      params.signal,
    )
    return {
      socket,
      reused: false,
      release: () => { closeSocketSilently(socket, 1000, 'stateless_done') },
    }
  }

  /**
   * Drop cached sockets for one account (on catalog refresh, logout, token
   * revocation, or proxy change), or all accounts when omitted.
   * By default (`forceCloseInUse = false`), an active in-flight stream is only
   * detached from the pool so it finishes its current turn cleanly without
   * mid-stream `STREAM_CLOSED` aborts, and `release()` closes it immediately
   * once complete. Plugin `dispose()` passes `forceCloseInUse = true`.
   */
  clearAccount(accountKey?: string, forceCloseInUse = false): void {
    for (const entry of [...this.entries.values()]) {
      if (accountKey === undefined || entry.accountKey === accountKey) {
        if (!forceCloseInUse && entry.inUse) {
          this.clearIdleTimer(entry)
          if (this.entries.get(entry.key) === entry) {
            this.entries.delete(entry.key)
          }
        } else {
          this.evictEntry(entry, 'account_cleared')
        }
      }
    }
  }

  /** Tear down every cached socket and idle timer (called on plugin dispose). */
  dispose(): void {
    this.clearAccount(undefined, true)
  }
}

/** Check whether an upstream WS error indicates a rejected `previous_response_id`. */
function isPreviousResponseRejection(code: string | undefined, message: string | undefined): boolean {
  const combined = `${code ?? ''} ${message ?? ''}`.toLowerCase()
  return combined.includes('previous_response_id')
    || combined.includes('previous_response_not_found')
    || combined.includes('previous response')
}

function retryAfterFromHeaders(headers: unknown): number | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined
  const record = headers as Record<string, unknown>
  for (const [name, mult] of [['retry-after-ms', 1], ['retry-after', 1000]] as const) {
    const raw = record[name]
    if (typeof raw !== 'number' && typeof raw !== 'string') continue
    const num = Number(raw)
    if (!Number.isFinite(num) || num <= 0) continue
    const ms = Math.max(1, Math.round(num * mult))
    if (Number.isSafeInteger(ms) && ms <= 2_147_483_647) return ms
  }
  return undefined
}

/**
 * Map a WebSocket `error` / `response.failed` event into the exact `LlmError`
 * code expected by `PoolAdapter` and retry policy (preserving RATE_LIMIT with
 * reset delay and AUTH_FAILED for 401 refresh).
 */
export function mapCodexWebSocketErrorEvent(
  event: ResponsesStreamEvent,
  incremental: boolean,
  emittedAnyChunk: boolean,
): Error {
  const errObj = (event.type === 'response.failed' ? event.response?.error : event.error) as
    | (Record<string, unknown> & { code?: string; message?: string; headers?: unknown; status?: number })
    | undefined
  const top = event as unknown as Record<string, unknown>
  const code = typeof errObj?.code === 'string' ? errObj.code : event.code
  const message = typeof errObj?.message === 'string' ? errObj.message : event.message
  const headers = errObj?.headers
  const status = typeof errObj?.status === 'number'
    ? errObj.status
    : typeof top.status === 'number'
      ? top.status
      : undefined

  if (incremental && !emittedAnyChunk && isPreviousResponseRejection(code, message)) {
    return new CodexWebSocketPreviousResponseError(message ?? code ?? 'previous_response_id rejected')
  }
  if (status === 401 || code === 'unauthorized' || code === 'invalid_api_key' || code === 'token_expired') {
    return new LlmError(message ?? code ?? 'codex API unauthorized', 'AUTH')
  }
  if (
    status === 400
    || code === 'invalid_request_error'
    || code === 'invalid_image'
    || (message !== undefined && /could not parse image|invalid[_\s]+image|unsupported image/i.test(message))
  ) {
    return new LlmError(message ?? code ?? 'codex API invalid request', 'HTTP_400')
  }
  if (
    status === 429
    || code === 'usage_limit_reached'
    || code === 'rate_limit_exceeded'
    || (code !== undefined && /rate_limit|usage_limit/i.test(code))
  ) {
    const now = Date.now()
    const resetAt = resetFromFields(errObj ?? top, CODEX_WS_RESET_FIELDS, now)
    const fromReset = resetAt !== undefined ? Math.max(1, resetAt - now) : undefined
    const retryAfterMs = fromReset ?? retryAfterFromHeaders(headers)
    return new LlmError(
      message ?? code ?? 'codex API rate limit exceeded',
      'RATE_LIMIT',
      retryAfterMs === undefined ? undefined : { providerRetryAfterMs: retryAfterMs },
    )
  }
  return responsesFailure(code, message, headers)
}

export interface StreamCodexWebSocketParams {
  readonly socket: CodexWebSocketLike
  readonly wireFrame: string
  readonly incremental: boolean
  readonly signal?: AbortSignal
  readonly onActivity?: () => void
  readonly onResponseId?: (responseId: string) => void
}

export interface StreamCodexWebSocketResult {
  readonly responseId?: string
  readonly emittedBlocks: readonly ContentBlock[]
  readonly hadErrorFinish: boolean
}

/**
 * Send one `response.create` frame over an open Codex WebSocket and stream
 * translated harness `StreamChunk`s until `response.completed`.
 */
export async function* streamCodexWebSocket(
  params: StreamCodexWebSocketParams,
): AsyncGenerator<StreamChunk, StreamCodexWebSocketResult> {
  const { socket, wireFrame, incremental, signal, onActivity, onResponseId } = params
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted')
  }

  const queue: string[] = []
  let wake: (() => void) | undefined
  let socketError: { message: string; cause?: unknown; status?: number } | undefined
  let socketClosedMsg: string | undefined
  let emittedAnyChunk = false

  const notify = (): void => {
    const fn = wake
    wake = undefined
    fn?.()
  }

  const onMessage = (event: unknown): void => {
    const data = (event as { data?: unknown })?.data
    const text = typeof data === 'string'
      ? data
      : data instanceof ArrayBuffer
        ? Buffer.from(data).toString('utf8')
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
          : String(data ?? '')
    queue.push(text)
    notify()
  }

  const onError = (event: unknown): void => {
    const detail = extractEventError(event)
    socketError = {
      message: `codex WebSocket failed: ${detail.message}`,
      cause: detail.error,
      ...(detail.status === undefined ? {} : { status: detail.status }),
    }
    notify()
  }

  const onClose = (event: unknown): void => {
    const rec = (typeof event === 'object' && event !== null ? event : {}) as { code?: unknown; reason?: unknown }
    socketClosedMsg = `codex WebSocket closed before response.completed (code=${String(rec.code ?? '')} ${String(rec.reason ?? '')})`
    notify()
  }

  const onAbort = (): void => {
    notify()
  }

  socket.addEventListener('message', onMessage)
  socket.addEventListener('error', onError)
  socket.addEventListener('close', onClose)
  signal?.addEventListener('abort', onAbort)

  const translator = new ResponsesStreamTranslator()
  const emittedBlocks: ContentBlock[] = []
  let responseId: string | undefined
  let hadErrorFinish = false

  try {
    try {
      socket.send(wireFrame)
    } catch (error) {
      throw new CodexWebSocketFallbackError(
        `codex WebSocket send failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }

    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted')
      }
      if (queue.length > 0) {
        const raw = queue.shift()!
        onActivity?.()
        let event: ResponsesStreamEvent
        try {
          event = JSON.parse(raw) as ResponsesStreamEvent
        } catch {
          throw new LlmError(`malformed WebSocket payload: ${raw.slice(0, 120)}`, 'MALFORMED_RESPONSE')
        }
        if (typeof event.response?.id === 'string' && event.response.id.length > 0) {
          responseId = event.response.id
          onResponseId?.(responseId)
        }
        if (event.type === 'response.failed' || event.type === 'error') {
          throw mapCodexWebSocketErrorEvent(event, incremental, emittedAnyChunk)
        }
        const chunks = translator.push(event)
        for (const chunk of chunks) {
          if (chunk.type === 'block-end') emittedBlocks.push(chunk.block)
          if (chunk.type === 'finish' && chunk.reason.kind === 'error') hadErrorFinish = true
          emittedAnyChunk = true
          yield chunk
        }
        if (translator.terminated) {
          return {
            ...(responseId === undefined ? {} : { responseId }),
            emittedBlocks,
            hadErrorFinish,
          }
        }
        continue
      }
      if (socketError !== undefined) {
        if (emittedAnyChunk) {
          throw new LlmError(socketError.message, 'STREAM_CLOSED', { cause: socketError.cause })
        }
        throw new CodexWebSocketFallbackError(socketError.message, {
          cause: socketError.cause,
          ...(socketError.status === undefined ? {} : { status: socketError.status }),
        })
      }
      if (socketClosedMsg !== undefined) {
        throw emittedAnyChunk
          ? new LlmError(socketClosedMsg, 'STREAM_CLOSED')
          : new CodexWebSocketFallbackError(socketClosedMsg)
      }
      await new Promise<void>((resolve) => { wake = resolve })
    }
  } finally {
    socket.removeEventListener('message', onMessage)
    socket.removeEventListener('error', onError)
    socket.removeEventListener('close', onClose)
    signal?.removeEventListener('abort', onAbort)
  }
}
