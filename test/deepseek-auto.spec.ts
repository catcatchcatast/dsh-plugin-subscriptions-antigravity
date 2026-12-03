import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  DEEPSEEK_AUTO_PROVIDER,
  DeepSeekAutoAdapter,
  type DeepSeekAutoLlm,
} from '../src/providers/deepseek-auto.js'

function makeOptions(overrides: Partial<GenerateOptions<string>> = {}): GenerateOptions<string> {
  return {
    provider: DEEPSEEK_AUTO_PROVIDER,
    model: 'deepseek-flash',
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize.' }] }],
    ...overrides,
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function makeFakeLlm(handlers: {
  providers: string[]
  resolve?: (provider: string, model: string) => Promise<LlmResolvedModelInfo>
  stream?: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}): DeepSeekAutoLlm {
  return {
    listProviders: () => handlers.providers.map(id => ({ id, name: id })),
    resolveModelInfo: async (provider, model) => {
      if (handlers.resolve) return handlers.resolve(provider, model)
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: 1_048_576 },
        inputModalities: ['text', 'image'],
      }
    },
    imageRequestPricing: (provider) => provider === 'deepseek-official' ? { tokensPerImage: 512 } as never : undefined,
    imageRequestTarget: (provider, _model, image) => {
      if (provider === 'deepseek-account') throw new Error('account unavailable')
      return { width: image.width, height: image.height, maxBytes: 1_048_576 }
    },
    stream: (options) => {
      if (!handlers.stream) throw new Error('unexpected stream call')
      return handlers.stream(options)
    },
  }
}

test('DeepSeekAutoAdapter: hidden from GUI picker and prefers deepseek-account over deepseek-official', async () => {
  const called: string[] = []
  const llm = makeFakeLlm({
    providers: ['deepseek-official', 'deepseek-account', DEEPSEEK_AUTO_PROVIDER],
    stream: async function* (options) {
      called.push(options.provider)
      yield { type: 'text-delta', index: 0, text: 'Account summary.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const adapter = new DeepSeekAutoAdapter({ llm })

  assert.deepEqual(await adapter.listModels(DEEPSEEK_AUTO_PROVIDER), [])
  const resolved = await adapter.resolveModel(DEEPSEEK_AUTO_PROVIDER, 'deepseek-flash')
  assert.equal(resolved.provider, DEEPSEEK_AUTO_PROVIDER)
  assert.equal(resolved.context?.contextWindow, 1_048_576)

  const chunks = await collect(adapter.stream(makeOptions() as GenerateOptions))
  assert.deepEqual(called, ['deepseek-account'])
  assert.equal(chunks[0]?.type === 'text-delta' ? chunks[0].text : '', 'Account summary.')
})

test('DeepSeekAutoAdapter: falls back from deepseek-account to deepseek-official on pre-content error chunk or thrown auth error', async () => {
  const warnings: string[] = []
  const called: string[] = []
  const llm = makeFakeLlm({
    providers: ['deepseek-account', 'deepseek-official'],
    resolve: async (provider, model) => {
      if (provider === 'deepseek-account') throw new LlmError('not signed in', 'AUTH')
      return { provider, id: model, name: model, context: { contextWindow: 524_288 } }
    },
    stream: async function* (options) {
      called.push(options.provider)
      if (options.provider === 'deepseek-account') {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'ACCOUNT_TOKEN_INVALID', message: 'account token expired' },
          },
        }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'API key fallback summary.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const adapter = new DeepSeekAutoAdapter({ llm, onWarn: m => warnings.push(m) })

  const resolved = await adapter.resolveModel(DEEPSEEK_AUTO_PROVIDER, 'deepseek-flash')
  assert.equal(resolved.provider, DEEPSEEK_AUTO_PROVIDER)
  assert.equal(resolved.context?.contextWindow, 524_288)

  const chunks = await collect(adapter.stream(makeOptions() as GenerateOptions))
  assert.deepEqual(called, ['deepseek-account', 'deepseek-official'])
  assert.equal(chunks[0]?.type === 'text-delta' ? chunks[0].text : '', 'API key fallback summary.')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /deepseek-account \[ACCOUNT_TOKEN_INVALID\].*deepseek-official/)
})

test('DeepSeekAutoAdapter: works when only deepseek-official is registered and reports combined error if all routes fail', async () => {
  const onlyOfficial = new DeepSeekAutoAdapter({
    llm: makeFakeLlm({
      providers: ['deepseek-official'],
      stream: async function* (options) {
        yield { type: 'text-delta', index: 0, text: `via ${options.provider}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  })
  const ok = await collect(onlyOfficial.stream(makeOptions() as GenerateOptions))
  assert.equal(ok[0]?.type === 'text-delta' ? ok[0].text : '', 'via deepseek-official')

  const bothFail = new DeepSeekAutoAdapter({
    llm: makeFakeLlm({
      providers: ['deepseek-account', 'deepseek-official'],
      stream: async function* (options) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'AUTH', message: `${options.provider} auth failed` },
          },
        }
      },
    }),
  })
  const errChunks = await collect(bothFail.stream(makeOptions() as GenerateOptions))
  assert.equal(errChunks.length, 1)
  assert.equal(errChunks[0]?.type, 'finish')
  if (errChunks[0]?.type === 'finish' && errChunks[0].reason.kind === 'error') {
    assert.match(errChunks[0].reason.failure.message, /deepseek-account.*deepseek-official/)
  } else {
    assert.fail('expected error finish chunk')
  }
})

test('DeepSeekAutoAdapter: never falls back after content emission or on abort', async () => {
  const calledMid: string[] = []
  const midStreamFail = new DeepSeekAutoAdapter({
    llm: makeFakeLlm({
      providers: ['deepseek-account', 'deepseek-official'],
      stream: async function* (options) {
        calledMid.push(options.provider)
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'reset' } },
        }
      },
    }),
  })
  const midChunks = await collect(midStreamFail.stream(makeOptions() as GenerateOptions))
  assert.deepEqual(calledMid, ['deepseek-account'])
  assert.equal(midChunks.length, 2)

  const ac = new AbortController()
  ac.abort()
  const aborted = new DeepSeekAutoAdapter({
    llm: makeFakeLlm({ providers: ['deepseek-account', 'deepseek-official'] }),
  })
  await assert.rejects(() => collect(aborted.stream(makeOptions({ signal: ac.signal }) as GenerateOptions)), /aborted/i)
})

test('DeepSeekAutoAdapter: delegates image pricing/target and guards against self-recursion', () => {
  const adapter = new DeepSeekAutoAdapter({
    llm: makeFakeLlm({ providers: ['deepseek-account', 'deepseek-official', DEEPSEEK_AUTO_PROVIDER] }),
    routes: [DEEPSEEK_AUTO_PROVIDER, 'deepseek-account', 'deepseek-official'],
  })
  assert.deepEqual(adapter.imageRequestPricing(DEEPSEEK_AUTO_PROVIDER, 'deepseek-flash'), { tokensPerImage: 512 })
  const target = adapter.imageRequestTarget(DEEPSEEK_AUTO_PROVIDER, 'deepseek-flash', {
    attachmentId: 'img-1' as never,
    mediaType: 'image/png',
    width: 800,
    height: 600,
    bytes: 1000,
  })
  assert.equal(target.maxBytes, 1_048_576)
})
