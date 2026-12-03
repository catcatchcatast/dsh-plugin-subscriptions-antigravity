/**
 * Adaptive DeepSeek routing adapter (`deepseek-auto`) for compaction and other
 * internal model calls: prefers the DeepSeek Account route (`deepseek-account`)
 * and transparently falls back to the DeepSeek API Key route (`deepseek-official`)
 * when the primary route is unregistered, unauthenticated, rate-limited, or
 * fails before emitting any content.
 *
 * Advertises an empty GUI model catalog so it never clutters the model picker
 * while remaining directly routable by `dsh-compaction-basic` or explicit callers.
 * @module dsh-plugin-subscriptions/providers/deepseek-auto
 */

import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  LlmRuntime,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'

/** Virtual provider route registered for adaptive DeepSeek account/API-key failover. */
export const DEEPSEEK_AUTO_PROVIDER = 'deepseek-auto'

/** Default route priority: DeepSeek Account first, then DeepSeek Official API Key. */
export const DEFAULT_DEEPSEEK_AUTO_ROUTES: readonly string[] = [
  'deepseek-account',
  'deepseek-official',
]

const NO_OUTER_RETRY = resolveRetryPolicy(
  { mode: 'normal', maxRetries: 0 },
  'dsh-plugin-subscriptions.deepseekAuto.retryPolicy',
)

/** Subset of `ctx.llm` needed by {@link DeepSeekAutoAdapter}. */
export type DeepSeekAutoLlm = Pick<
  LlmRuntime,
  'listProviders' | 'resolveModelInfo' | 'imageRequestPricing' | 'imageRequestTarget' | 'stream'
>

/** Dependencies for {@link DeepSeekAutoAdapter}. */
export interface DeepSeekAutoDependencies {
  readonly llm: DeepSeekAutoLlm
  /** Ordered candidate provider routes (default: `['deepseek-account', 'deepseek-official']`). */
  readonly routes?: readonly string[]
  /** Optional warning sink for route failover diagnostics. */
  readonly onWarn?: (message: string) => void
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (error instanceof LlmError && error.code === 'ABORTED') return true
  return error instanceof Error && error.name === 'AbortError'
}

function formatFailureSummary(target: string, message: string, code?: string): string {
  return code ? `${target} [${code}]: ${message}` : `${target}: ${message}`
}

/**
 * Adaptive DeepSeek route adapter (`deepseek-account` -> `deepseek-official`).
 */
export class DeepSeekAutoAdapter extends LlmAdapter {
  private readonly llm: DeepSeekAutoLlm
  private readonly routes: readonly string[]
  private readonly onWarn: ((message: string) => void) | undefined

  constructor(deps: DeepSeekAutoDependencies) {
    super()
    this.llm = deps.llm
    this.routes = (deps.routes && deps.routes.length > 0)
      ? [...deps.routes]
      : DEFAULT_DEEPSEEK_AUTO_ROUTES
    this.onWarn = deps.onWarn
  }

  private candidates(selfProvider: string): string[] {
    const registered = new Set(this.llm.listProviders().map(info => info.id))
    const ordered: string[] = []
    const seen = new Set<string>()
    for (const route of this.routes) {
      if (route === selfProvider || seen.has(route) || !registered.has(route)) continue
      seen.add(route)
      ordered.push(route)
    }
    return ordered
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'DeepSeek Auto (Account → API Key)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return NO_OUTER_RETRY
  }

  /** Keep this virtual compaction/internal route out of the interactive model picker. */
  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const candidates = this.candidates(provider)
    if (candidates.length === 0) {
      throw new LlmError(
        `${provider}: no underlying DeepSeek route (${this.routes.join(', ')}) is registered`,
        'NO_ADAPTER',
      )
    }
    let lastError: unknown
    for (const candidate of candidates) {
      if (signal?.aborted === true) {
        throw new LlmError(`${provider}: model resolution aborted`, 'ABORTED')
      }
      try {
        const info = await this.llm.resolveModelInfo(candidate, model, signal)
        return { ...info, provider }
      } catch (error) {
        if (isAbortError(error, signal)) throw error
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new LlmError(`${provider}: failed to resolve model "${model}"`, 'UNKNOWN_MODEL')
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    for (const candidate of this.candidates(provider)) {
      const pricing = this.llm.imageRequestPricing(candidate, model)
      if (pricing !== undefined) return pricing
    }
    return undefined
  }

  override imageRequestTarget(
    provider: string,
    model: string,
    image: ImageAttachmentRef,
  ): ImageRequestTarget {
    for (const candidate of this.candidates(provider)) {
      try {
        return this.llm.imageRequestTarget(candidate, model, image)
      } catch {
        // Try next candidate route.
      }
    }
    return super.imageRequestTarget(provider, model, image)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const candidates = this.candidates(options.provider)
    if (candidates.length === 0) {
      throw new LlmError(
        `${options.provider}: no underlying DeepSeek route (${this.routes.join(', ')}) is registered`,
        'NO_ADAPTER',
      )
    }

    const failures: string[] = []
    for (let index = 0; index < candidates.length; index++) {
      const target = candidates[index]!
      const hasFallback = index + 1 < candidates.length
      if (options.signal?.aborted === true) {
        throw new LlmError(`${options.provider}: request aborted`, 'ABORTED')
      }

      let emittedContent = false
      let switched = false
      try {
        for await (const chunk of this.llm.stream({ ...options, provider: target })) {
          if (chunk.type === 'finish') {
            if (
              chunk.reason.kind === 'error'
              && !emittedContent
              && hasFallback
              && !options.signal?.aborted
              && chunk.reason.failure.code !== 'ABORTED'
            ) {
              const summary = formatFailureSummary(target, chunk.reason.failure.message, chunk.reason.failure.code)
              failures.push(summary)
              this.onWarn?.(`${options.provider}: ${summary}; falling back to ${candidates[index + 1]}`)
              switched = true
              break
            }
            if (chunk.reason.kind === 'error' && failures.length > 0 && !emittedContent) {
              const summary = formatFailureSummary(target, chunk.reason.failure.message, chunk.reason.failure.code)
              failures.push(summary)
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    ...chunk.reason.failure,
                    message: `${options.provider}: all candidate routes failed (${failures.join('; ')})`,
                  },
                },
              }
              return
            }
            yield chunk
            return
          }
          emittedContent = true
          yield chunk
        }
      } catch (error) {
        if (emittedContent || !hasFallback || isAbortError(error, options.signal)) {
          if (!emittedContent && failures.length > 0 && error instanceof LlmError && error.code !== 'ABORTED') {
            const summary = formatFailureSummary(target, error.message, error.code)
            failures.push(summary)
            throw LlmError.fromFailure(
              {
                ...error.failure,
                message: `${options.provider}: all candidate routes failed (${failures.join('; ')})`,
              },
              { cause: error },
            )
          }
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        const code = error instanceof LlmError ? error.code : undefined
        const summary = formatFailureSummary(target, message, code)
        failures.push(summary)
        this.onWarn?.(`${options.provider}: ${summary}; falling back to ${candidates[index + 1]}`)
        switched = true
      }

      if (!switched) return
    }
  }
}
