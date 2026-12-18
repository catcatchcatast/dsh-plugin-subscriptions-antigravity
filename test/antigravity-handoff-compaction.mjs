import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { AcpProcess } from '../vendor/antigravity-bridge/acp-process.js'
import { AcpTurn } from '../vendor/antigravity-bridge/conversation.js'
// 变更追溯：CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21；记录：.codex/doc/change-history/CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21.md
import {
  addBridgeSystemInstruction,
  extractPersonaSuffix,
  LOCKED_REPLAY_BUDGET_BYTES,
  nativeBridgeSystemPrompt,
  PERSONA_SUFFIX_SECTION,
  prepareNativeRequest,
  promptTextBytes,
  renderPromptSectionText,
  replayBudgetBytesForWindow,
  replayPrompt,
  SIDE_CHAT_SECTION,
  splitReplay,
  stripVolatilePromptTime,
  UNLOCKED_REPLAY_BUDGET_BYTES,
} from '../vendor/antigravity-bridge/history.js'
import { filterToolsForEngineMode } from '../vendor/antigravity-bridge/tool-bridge.js'
import {
  buildHookOverwriteDecision,
  resolveGatedHookCommand,
  resolveHookCommand,
} from '../vendor/antigravity-bridge/hook-bridge.js'
import { JsonRpcClosedError } from '../vendor/antigravity-bridge/jsonrpc.js'
import {
  parseContextWindowLabel,
  readSeededContextWindowTokens,
} from '../vendor/antigravity-bridge/preflight.js'
import { QuotaReader } from '../vendor/antigravity-bridge/quota.js'
import { AntigravityRuntime } from '../vendor/antigravity-bridge/runtime.js'
import { AiStreamProxy } from '../vendor/antigravity-bridge/stream-proxy.js'
import {
  conversationsDir,
  detectUsageSource,
  hasCompactionStepAfter,
  peekMaxStepIdx,
  peekUsageCursors,
  pruneOrphanConversationDbs,
  removeSessionDbFiles,
  sessionDbPath,
} from '../vendor/antigravity-bridge/usage-db.js'

const execFileAsync = promisify(execFile)

function makeRuntime(home, overrides = {}) {
  return new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: process.execPath,
      home,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0,
      defaultEffort: 'high',
      engineMode: 'hybrid',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 4,
      idleSessionTtlMs: 60_000,
      parkSettleMs: 50,
      coldSwitchSettleMs: 0,
      keepAliveMs: 5_000,
      longDecodeContinuations: 1,
      warmup: false,
      quotaTtlMs: 60_000,
      ...overrides.config,
    },
    spawnAcp: overrides.spawnAcp ?? (() => { throw new Error('unused') }),
    runCommand: overrides.runCommand ?? (async () => ({ code: 0, stdout: 'agy 99.0.0', stderr: '' })),
    readImage: async () => undefined,
    canReadImages: () => false,
    log: overrides.log ?? { info: () => {}, warn: () => {} },
    onModelsChanged: () => {},
    ...(overrides.resolveChildEnv ? { resolveChildEnv: overrides.resolveChildEnv } : {}),
    ...(overrides.relayAfterMs !== undefined ? { relayAfterMs: overrides.relayAfterMs } : {}),
  })
}

/** Minimal protobuf varint / length-delimited encoders for usage-db tests. */
function encodeVarint(n) {
  const bytes = []
  let v = BigInt(n)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return Buffer.from(bytes)
}
function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)])
}
function encodeFieldBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf])
}
function encodeStepMetadata(inputTokens, outputTokens) {
  // steps.metadata -> field 9 (modelUsage): field 2 = inputTokens, field 3 = outputTokens
  const modelUsage = Buffer.concat([
    encodeFieldVarint(2, inputTokens),
    encodeFieldVarint(3, outputTokens),
  ])
  return encodeFieldBytes(9, modelUsage)
}
function encodeGenData(inputTokens, outputTokens, thoughtTokens = 0) {
  // gen_metadata.data -> field 1 (chat) -> field 4 (modelUsage: f2=in, f3=out, f9=thought)
  const usageParts = [encodeFieldVarint(2, inputTokens), encodeFieldVarint(3, outputTokens)]
  if (thoughtTokens > 0) usageParts.push(encodeFieldVarint(9, thoughtTokens))
  const chat = encodeFieldBytes(4, Buffer.concat(usageParts))
  return encodeFieldBytes(1, chat)
}

test('P0-4: parseContextWindowLabel, readSeededContextWindowTokens, and bridge system prompt budget deduction', () => {
  assert.equal(parseContextWindowLabel('256K'), 262_144)
  assert.equal(parseContextWindowLabel('512K'), 524_288)
  assert.equal(parseContextWindowLabel('1M'), 1_048_576)
  assert.equal(parseContextWindowLabel('1048576'), 1_048_576)
  assert.equal(parseContextWindowLabel('invalid'), undefined)

  const home = mkdtempSync(join(tmpdir(), 'agy-window-budget-'))
  try {
    assert.equal(readSeededContextWindowTokens(home), 524_288)
    mkdirSync(join(home, 'agy'), { recursive: true })
    writeFileSync(join(home, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '512K' }), 'utf8')
    assert.equal(readSeededContextWindowTokens(home), 524_288)
    writeFileSync(join(home, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '1M' }), 'utf8')
    assert.equal(readSeededContextWindowTokens(home), 1_048_576)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }

  const budget512k = replayBudgetBytesForWindow(524_288)
  assert.ok(budget512k >= 700_000 && budget512k <= 900_000, `expected 512K replay budget in [700KB, 900KB], got ${budget512k}`)
  const budget1m = replayBudgetBytesForWindow(1_048_576)
  assert.ok(budget1m > budget512k && budget1m <= UNLOCKED_REPLAY_BUDGET_BYTES)
  assert.ok(LOCKED_REPLAY_BUDGET_BYTES < budget512k)
})

test('P0-4: replayPrompt bounds multi-MB history and truncates oversized newest non-tool messages safely', async () => {
  const history = []
  for (let i = 0; i < 40; i++) {
    history.push({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `Turn ${i}: ` + '安防电源盒原理图与BOM数据检查 '.repeat(2500) }],
    })
  }
  const input = [{ id: 'u-live', role: 'user', content: [{ type: 'text', text: '继续' }] }]
  const budget = replayBudgetBytesForWindow(524_288)
  const blocks = await replayPrompt(history, input, async () => undefined, budget)
  const totalBytes = promptTextBytes(blocks)
  assert.ok(totalBytes <= budget + 4096, `bounded replay must stay within budget (${totalBytes} vs ${budget})`)
  assert.match(blocks[0].text, /Earlier \d+ history messages omitted/)
  assert.match(blocks[0].text, /Turn 39:/)
  const { parts } = splitReplay(blocks, true)
  assert.ok(parts.length <= 5, `512K cold replay should stay <= 5 fragments, got ${parts.length}`)

  // Oversized single newest user message is truncated cleanly instead of wiping all history.
  const hugeUser = [{ id: 'u-big', role: 'user', content: [{ type: 'text', text: 'A'.repeat(20_000) }] }]
  const userBlocks = await replayPrompt(hugeUser, input, async () => undefined, 2_000)
  assert.ok(userBlocks[0].text.length > 0 && promptTextBytes(userBlocks) <= 3_000)
  assert.match(userBlocks[0].text, /<user>[\s\S]*\[message truncated to fit the context replay budget\][\s\S]*<\/user>/)

  // Oversized newest assistant message with tool-call preserves valid structure and truncates cleanly.
  const hugeAsst = [{
    id: 'a-big',
    role: 'assistant',
    content: [
      { type: 'text', text: 'B'.repeat(15_000) },
      { type: 'tool-call', id: 'tc-1', name: 'read', arguments: JSON.stringify({ path: 'x.txt' }) },
    ],
  }]
  const asstBlocks = await replayPrompt(hugeAsst, input, async () => undefined, 2_000)
  assert.ok(asstBlocks[0].text.length > 0 && promptTextBytes(asstBlocks) <= 3_000)
  assert.match(asstBlocks[0].text, /<assistant>[\s\S]*\[message truncated to fit the context replay budget\][\s\S]*<\/assistant>/)
})

test('P0-4 & P0-5a: receiveHistory checks completed compaction (status=3), accepts short pure-text ACK, rejects tool-call & errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-handoff-compact-'))
  const dbPath = join(dir, 'sess-1.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB)')
  db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (0, 14, 3), (1, 15, 3)').run()

  assert.equal(peekMaxStepIdx(dbPath), 1)
  assert.equal(hasCompactionStepAfter(dbPath, 1), false)

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })
  const logs = []
  let promptMode = 'ack'
  let nextIdx = 2

  lines.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n')
      return
    }
    if (msg.method === 'session/new') {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } }) + '\n')
      return
    }
    if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId
      const emitText = (text) => stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      }) + '\n')
      if (promptMode === 'ack') {
        emitText('ACK')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
        return
      }
      if (promptMode === 'short-ack') {
        emitText('收到。')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
        return
      }
      if (promptMode === 'tool-then-ok') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read' } },
        }) + '\n')
        emitText('OK')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
        return
      }
      if (promptMode === 'non-ack-error') {
        emitText('Error: invalid input')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
        return
      }
      if (promptMode === 'incomplete-compaction') {
        // status=2 (running/failed compaction) must NOT be treated as completed compaction!
        db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 14, 3), (?, 23, 2), (?, 15, 3)').run(nextIdx++, nextIdx++, nextIdx++)
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
        return
      }
      if (promptMode === 'compacted-empty') {
        db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, 14, 3), (?, 23, 3), (?, 15, 3)').run(nextIdx++, nextIdx++, nextIdx++)
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
      }
    }
  })

  const proc = new AcpProcess({
    argv: ['fake'],
    cwd: dir,
    env: {},
    clientName: 'test',
    clientVersion: '1.0.0',
    log: m => logs.push(m),
    spawn: () => ({
      stdin,
      stdout,
      exited: new Promise(() => {}),
      terminate: () => { lines.close(); stdin.destroy(); stdout.end() },
      stderrTail: () => '',
    }),
  })
  t.after(() => {
    proc.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await proc.start(5_000)
  await proc.newSession({ cwd: dir, mcpServers: [] }, {
    onUpdate: () => {},
    onPermission: () => ({ outcome: 'cancelled' }),
  }, 5_000)

  const recovery = {
    startedAt: Date.now(), dbPath, notice: undefined, partialText: false,
    queryResults: new Set(), retries: 0, beforeRetry: 0, completed: [],
  }

  // 1) Normal ACK & short pure-text ACK variant succeed.
  promptMode = 'ack'
  assert.equal(await proc.receiveHistory('sess-1', 'Past conversation...', recovery), 'ack')
  promptMode = 'short-ack'
  assert.equal(await proc.receiveHistory('sess-1', 'Past conversation...', recovery), 'ack')

  // 2) Tool call + "OK" is rejected.
  promptMode = 'tool-then-ok'
  await assert.rejects(() => proc.receiveHistory('sess-1', 'Past conversation...', recovery), /History fragment was not acknowledged/)

  // 3) Non-ack error text is rejected.
  promptMode = 'non-ack-error'
  await assert.rejects(() => proc.receiveHistory('sess-1', 'Past conversation...', recovery), /History fragment was not acknowledged/)

  // 4) Incomplete compaction (status=2) is rejected.
  promptMode = 'incomplete-compaction'
  await assert.rejects(() => proc.receiveHistory('sess-1', 'Past conversation...', recovery), /History fragment was not acknowledged/)

  // 5) Completed compaction (status=3) returns 'ack' and preserves session!
  promptMode = 'compacted-empty'
  assert.equal(await proc.receiveHistory('sess-1', 'Past conversation...', recovery), 'ack')
  assert.ok(logs.some(m => m.includes('triggered native compaction')))
})

test('P0-4: replayHistoryBudgetBytes deducts bridge system prompt bytes and respects locked/seeded windows', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-rt-budget-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'agy'), { recursive: true })
  writeFileSync(join(home, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '512K' }), 'utf8')

  const runtime = makeRuntime(home)
  t.after(() => runtime.dispose())

  const slot = { layout: { id: 'default', geminiDir: home }, preflight: { unlock: { status: 'unlocked' } } }
  const b512 = runtime.replayHistoryBudgetBytes(slot, 'gemini-4-neon')
  assert.equal(b512, replayBudgetBytesForWindow(524_288))

  const sysReserved = promptTextBytes(addBridgeSystemInstruction([], 'S'.repeat(40_000), true, true))
  const b512Deducted = runtime.replayHistoryBudgetBytes(slot, 'gemini-4-neon', sysReserved)
  assert.equal(b512Deducted, b512 - sysReserved)
  assert.equal(runtime.replayHistoryBudgetBytes(slot, 'gemini-4-neon', b512 + 10_000), 0)

  const bLocked = runtime.replayHistoryBudgetBytes({ ...slot, preflight: { unlock: { status: 'locked' } } }, 'gemini-4-neon')
  assert.equal(bLocked, LOCKED_REPLAY_BUDGET_BYTES)

  writeFileSync(join(home, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '1M' }), 'utf8')
  const b1m = runtime.replayHistoryBudgetBytes(slot, 'gemini-4-neon')
  assert.ok(b1m >= b512)
})

test('P0-6: purpose=compaction is allowed (unblocks model switching), defaults to low effort, and auto-cleans via afterStep', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-compaction-ok-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const seenConfigValues = []
  let closedSessions = 0
  const spawnAcp = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const lines = createInterface({ input: stdin })
    lines.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n')
      } else if (msg.method === 'session/new') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: {
            sessionId: 'compact-sess-1',
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
            ],
          },
        }) + '\n')
      } else if (msg.method === 'session/set_config_option') {
        seenConfigValues.push([msg.params.configId, msg.params.value])
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
      } else if (msg.method === 'session/prompt') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted summary.' } } },
        }) + '\n')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
      } else if (msg.method === 'session/close') {
        closedSessions++
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
      }
    })
    return {
      stdin, stdout, exited: new Promise(() => {}),
      terminate: () => { lines.close(); stdin.destroy(); stdout.end() },
      stderrTail: () => '',
    }
  }

  const runtime = makeRuntime(home, { spawnAcp, config: { engineMode: 'bridge' } })
  t.after(() => runtime.dispose())

  let text = ''
  for await (const chunk of runtime.stream({
    sessionId: 'main-1',
    purpose: 'compaction',
    model: 'gemini-4-neon',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Summarize conversation' }] }],
    tools: [],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }

  assert.equal(text, 'Compacted summary.')
  assert.ok(seenConfigValues.some(([id, val]) => id === 'thought_level' && val === 'low'), `expected compaction to default to low effort, got ${JSON.stringify(seenConfigValues)}`)
  assert.equal(closedSessions, 1, 'compaction auxiliary session must be closed by afterStep')
  assert.equal(runtime.conversations.size, 0, 'compaction auxiliary conversation must be removed afterStep')
})

test('P0-1: aborted and transient errors keep warm session alive; worker-fatal errors mark dirty and forget persisted session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-p01-warm-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const runtime = makeRuntime(home)
  t.after(() => runtime.dispose())
  const slot = runtime.slotFor('default')

  const fakeProc = {
    alive: true,
    cancelled: [],
    cancel(sid) { this.cancelled.push(sid) },
  }

  // Case 1: Aborted on live warm session with clean promptSettled -> keeps session warm & persists.
  const convAbort = runtime.createConversation('s-abort|main', 'main', 's-abort')
  convAbort.accountId = 'default'
  convAbort.sessionId = 'acp-abort-1'
  convAbort.process = fakeProc
  convAbort.systemHash = 'h1'
  convAbort.engineMode = 'hybrid'
  convAbort.sessionCwd = slot.layout.workspace
  convAbort.knownIds = ['u1']
  runtime.persistConversation(convAbort)
  assert.ok(runtime.sessions.get('s-abort'))

  const ac = new AbortController()
  const turnAbort = new AcpTurn('tag1', true)
  convAbort.turn = turnAbort
  convAbort.promptSettled = Promise.resolve()
  ac.abort()
  const abortChunks = []
  for await (const ch of runtime.pump(convAbort, slot, fakeProc, { model: 'gemini-4-neon', signal: ac.signal }, 'high', { nextKnownIds: ['u1', 'u2'], requestKey: 'k1' })) {
    abortChunks.push(ch)
  }
  assert.equal(abortChunks.at(-1)?.reason?.kind, 'aborted')
  assert.equal(convAbort.dirty, false, 'clean abort must NOT poison warm session')
  assert.deepEqual(convAbort.knownIds, ['u1', 'u2'])
  assert.ok(runtime.sessions.get('s-abort'), 'clean abort must preserve persisted session index')

  // Case 2: Transient UPSTREAM_429 on live process -> cancels, settles, keeps warm session.
  const conv429 = runtime.createConversation('s-429|main', 'main', 's-429')
  conv429.accountId = 'default'
  conv429.sessionId = 'acp-429-1'
  conv429.process = fakeProc
  conv429.systemHash = 'h1'
  conv429.engineMode = 'hybrid'
  conv429.sessionCwd = slot.layout.workspace
  conv429.knownIds = ['u1']
  runtime.persistConversation(conv429)
  const turn429 = new AcpTurn('tag2', true)
  conv429.turn = turn429
  conv429.promptSettled = Promise.resolve()
  turn429.events.push({ kind: 'error', error: new LlmError('429 RESOURCE_EXHAUSTED', 'UPSTREAM_429', { status: 429 }) })
  await assert.rejects(async () => {
    for await (const _ of runtime.pump(conv429, slot, fakeProc, { model: 'gemini-4-neon' }, 'high', { nextKnownIds: ['u1', 'u2'], requestKey: 'k2' })) {}
  }, /429/)
  assert.equal(conv429.dirty, false, 'transient 429 must keep warm session')
  assert.ok(runtime.sessions.get('s-429'), 'transient 429 must preserve persisted session')

  // Case 3: Worker-fatal JsonRpcClosedError -> marks dirty & forgets persisted session.
  const convFatal = runtime.createConversation('s-fatal|main', 'main', 's-fatal')
  convFatal.accountId = 'default'
  convFatal.sessionId = 'acp-fatal-1'
  convFatal.process = fakeProc
  convFatal.systemHash = 'h1'
  convFatal.engineMode = 'hybrid'
  convFatal.sessionCwd = slot.layout.workspace
  convFatal.knownIds = ['u1']
  runtime.persistConversation(convFatal)
  const turnFatal = new AcpTurn('tag3', true)
  convFatal.turn = turnFatal
  convFatal.promptSettled = Promise.resolve()
  turnFatal.events.push({ kind: 'error', error: new JsonRpcClosedError('ACP link closed') })
  await assert.rejects(async () => {
    for await (const _ of runtime.pump(convFatal, slot, fakeProc, { model: 'gemini-4-neon' }, 'high', { nextKnownIds: ['u1', 'u2'], requestKey: 'k3' })) {}
  })
  assert.equal(convFatal.dirty, true, 'worker-fatal error must mark session dirty')
  assert.equal(runtime.sessions.get('s-fatal'), undefined, 'worker-fatal error must forget persisted session')
})

test('P0-2: awaitCall skips 85s relay when call.viaHook=true, and pretool-hook.mjs works over node:http', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-p02-hook-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const runtime = makeRuntime(home, { relayAfterMs: 25 })
  t.after(() => runtime.dispose())

  const turn = new AcpTurn('tag-hook', true)
  const hookCall = turn.park('bash', { command: 'sleep 1' }, true)
  const ac = new AbortController()
  const waiting = runtime.awaitCall(turn, hookCall, ac.signal)
  // Wait longer than relayAfterMs (25ms) before resolving: viaHook must NOT relay!
  await new Promise(r => setTimeout(r, 70))
  hookCall.result.resolve({ content: [{ type: 'text', text: 'hook-done' }] })
  const outcome = await waiting
  assert.equal(turn.relaying, false)
  assert.equal(outcome.content[0].text, 'hook-done')

  // Verify pretool-hook.mjs loopback HTTP round-trip using node:http.
  const configDir = join(home, 'config')
  mkdirSync(configDir, { recursive: true })
  const received = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    received.push({ auth: req.headers.authorization, body: JSON.parse(body) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ decision: 'allow', reason: 'ok-from-http' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = server.address().port
  writeFileSync(join(configDir, 'hook-bridge.json'), JSON.stringify({
    url: `http://127.0.0.1:${port}/hook`,
    token: 'secret-tok',
  }), 'utf8')

  const hookScript = resolve('vendor/antigravity-bridge/pretool-hook.mjs')
  const { stdout } = await new Promise((res, rej) => {
    const child = execFile(process.execPath, [hookScript], {
      env: { ...process.env, DSH_HOOK_BRIDGE_CONFIG: join(configDir, 'hook-bridge.json') },
    }, (err, out) => err ? rej(err) : res({ stdout: out }))
    child.stdin.end(JSON.stringify({ tool_name: 'run_command', tool_input: { CommandLine: 'echo hi' } }))
  })
  assert.deepEqual(JSON.parse(stdout), { decision: 'allow', reason: 'ok-from-http' })
  assert.equal(received.length, 1)
  assert.equal(received[0].auth, 'Bearer secret-tok')
})

test('P0-3 & P2-1: reanswer restores conv.hookDshSchemas after resetSession and caps freshRebuilds at 1', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-p03-reanswer-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const runtime = makeRuntime(home)
  t.after(() => runtime.dispose())

  const slot = runtime.slotFor('default')
  let sessionCounter = 0
  const fakeProc = {
    alive: true,
    async newSession() { return { sessionId: `reans-sess-${++sessionCounter}`, configOptions: [] } },
    async closeSession() {},
    async setConfigOption() { return [] },
    cancel() {},
    async prompt() { return { stopReason: 'end_turn' } },
  }
  const conv = runtime.createConversation('s-reans|main', 'main', 's-reans')
  conv.accountId = 'default'
  conv.sessionId = 'old-sess'
  conv.process = fakeProc
  conv.reanswer.key = 'rk-1'
  conv.reanswer.granted = 2
  conv.reanswer.awaiting = true
  conv.reanswer.freshSession = true
  conv.reanswer.blocks = [{ type: 'text', text: 'hello' }]
  conv.reanswer.blocksAreReplay = true

  const allHookSchemas = [{ name: 'bash', description: 'run bash', inputSchema: { type: 'object' } }]
  // Patch startPrompt so pump finishes immediately with visible text.
  runtime.startPrompt = (c) => {
    c.turn.events.push({ kind: 'text', text: 'reanswered ok' })
    c.turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } })
    c.promptSettled = Promise.resolve()
  }

  for await (const _ of runtime.reanswer(
    conv, slot, fakeProc,
    { model: 'gemini-4-neon', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    'high', 'sys', 'sys',
    [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    [], allHookSchemas, [], 'hybrid', slot.layout.workspace, 'workspace-write', [slot.layout.workspace],
  )) {}

  assert.equal(conv.hookDshSchemas.has('bash'), true, 'reanswer must restore conv.hookDshSchemas after resetSession')
  assert.equal(conv.reanswer.freshRebuilds, 1, 'freshRebuilds must increment to 1')
})

test('P1-1, P1-4 & P2-3: peekUsageCursors, detectUsageSource (0-row gen_metadata), and incremental O(1) reconcileTurnUsage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-p11-usage-'))
  const dbPath = join(dir, 'sess-u.db')
  const legacyDbPath = join(dir, 'sess-legacy.db')
  const emptyDbPath = join(dir, 'sess-empty.db')

  const db = new DatabaseSync(dbPath)
  const legacyDb = new DatabaseSync(legacyDbPath)
  const emptyDb = new DatabaseSync(emptyDbPath)
  t.after(() => {
    db.close()
    legacyDb.close()
    emptyDb.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1) Empty DB (no tables yet) -> detectUsageSource returns undefined (must NOT latch 'steps').
  assert.equal(detectUsageSource(emptyDbPath), undefined)

  // 2) Legacy DB (only steps table) -> detectUsageSource returns 'steps', peekUsageCursors returns maxGenIdx = -1.
  legacyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
  legacyDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 14, 3, NULL), (1, 15, 3, ?)').run(encodeStepMetadata(100, 20))
  assert.equal(detectUsageSource(legacyDbPath), 'steps')
  assert.deepEqual(peekUsageCursors(legacyDbPath), { maxStepIdx: 1, maxModelStepIdx: 1, maxGenIdx: -1 })

  // 3) Modern DB with 0-row gen_metadata -> detectUsageSource still returns 'gen'!
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB)')
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  assert.equal(detectUsageSource(dbPath), 'gen')

  // Historical Turn 1: 1 unbilled step BEFORE pinUsageCursors (should NEVER be double-billed in Turn 2!).
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(encodeStepMetadata(500, 50))
  const runtime = makeRuntime(dir)
  t.after(() => runtime.dispose())
  const conv = runtime.createConversation('s-u|main', 'main', 's-u')
  runtime.pinUsageCursors(conv, dbPath)
  assert.equal(conv.reconcileStepCursor, 0)
  assert.equal(conv.reconcileGenCursor, -1)

  // Turn 2: 2 completed model steps (idx 1, 2); gen_metadata has 1 all-zero row (idx 0) and 1 billed row (idx 1) -> missing = 1!
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (1, 15, 3, ?), (2, 15, 3, ?)').run(
    encodeStepMetadata(1000, 100),
    encodeStepMetadata(1200, 120),
  )
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?), (1, ?)').run(
    encodeGenData(0, 0),
    encodeGenData(1000, 100),
  )
  conv.turn = new AcpTurn('t-u', true)
  runtime.reconcileTurnUsage(conv, dbPath, 'gemini-4-neon', 'high')
  const staged = conv.turn.takeStepUsage()
  assert.ok(staged, 'expected exactly 1 missing step backfilled')
  assert.equal(staged.calls, 1)
  assert.equal(staged.usage.inputTokens, 1200)
  assert.equal(conv.reconcileStepCursor, 2)
  assert.equal(conv.reconcileGenCursor, 1)

  // Calling reconcileTurnUsage again with no new rows is a no-op (O(1) cursor advanced).
  runtime.reconcileTurnUsage(conv, dbPath, 'gemini-4-neon', 'high')
  assert.equal(conv.turn.takeStepUsage(), undefined)
})

test('P1-2: onProcessExit and sweep stop streamProxy, and ensureSlotReady refreshes idle slot when resolved proxy changes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-p12-proxy-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  let currentProxy = 'http://127.0.0.1:18080'
  const runtime = makeRuntime(home, {
    resolveChildEnv: (env) => ({ ...env, HTTPS_PROXY: currentProxy }),
  })
  t.after(() => runtime.dispose())
  const slot = runtime.slotFor('default')

  // 1) onProcessExit stops and clears slot.streamProxy.
  let proxyStops = 0
  const proc1 = { alive: true, stop() {} }
  slot.process = proc1
  slot.streamProxy = { async stop() { proxyStops++ } }
  slot.streamProxyKey = 'k'
  slot.resolvedProxyDigest = 'd'
  runtime.onProcessExit(proc1, new Error('exit'))
  assert.equal(proxyStops, 1)
  assert.equal(slot.streamProxy, undefined)
  assert.equal(slot.resolvedProxyDigest, undefined)

  // 2) sweep stops and clears slot.streamProxy on idle slot.
  const proc2 = { alive: true, stop() {} }
  slot.process = proc2
  slot.readyAt = 0
  slot.streamProxy = { async stop() { proxyStops++ } }
  slot.streamProxyKey = 'k2'
  slot.resolvedProxyDigest = 'd2'
  runtime.sweep()
  assert.equal(proxyStops, 2)
  assert.equal(slot.streamProxy, undefined)
  assert.equal(slot.resolvedProxyDigest, undefined)

  // 3) ensureSlotReady restarts idle slot when resolveChildEnv proxy digest changes.
  let procStops = 0
  const proc3 = { alive: true, stop() { procStops++ } }
  slot.process = proc3
  slot.engineMode = 'hybrid'
  slot.resolvedProxyDigest = runtime.resolvedProxyDigestFor(slot)
  // Same proxy -> returns existing proc without restart.
  assert.equal(await runtime.ensureSlotReady(slot), proc3)
  assert.equal(procStops, 0)

  // Proxy changes -> idle slot stops and calls startSlot.
  currentProxy = 'http://127.0.0.1:19090'
  let restarted = false
  const proc4 = { alive: true, stop() {} }
  runtime.startSlot = async (s) => { restarted = true; s.process = proc4; s.engineMode = 'hybrid'; return proc4 }
  assert.equal(await runtime.ensureSlotReady(slot), proc4)
  assert.equal(procStops, 1)
  assert.equal(restarted, true)
})

test('P1-3: evaluateToolGate serializes parallel tool calls and blocks sibling call when first call refuses', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-p13-gate-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const runtime = makeRuntime(home)
  t.after(() => runtime.dispose())

  const slot = runtime.slotFor('default')
  const dbPath = join(slot.layout.geminiDir, 'agy', 'conversations', 'sess-gate.db')
  mkdirSync(join(slot.layout.geminiDir, 'agy', 'conversations'), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  db.close()

  const conv = runtime.createConversation('s-gate|main', 'main', 's-gate')
  conv.accountId = 'default'
  conv.sessionId = 'sess-gate'
  conv.model = 'gemini-4-argon'
  conv.effort = 'high'
  conv.process = { cancel() {} }
  const turn = new AcpTurn('tag-gate', true)
  conv.turn = turn

  let sampleReads = 0
  runtime.readGenStepSample = async () => {
    sampleReads++
    return { degraded: true, score: 4, signals: [{ kind: 'context_truncated', points: 4 }] }
  }

  const ac = new AbortController()
  const [r1, r2] = await Promise.all([
    runtime.evaluateToolGate(conv, turn, ac.signal),
    runtime.evaluateToolGate(conv, turn, ac.signal),
  ])
  assert.equal(sampleReads, 1, 'parallel tool calls in same step must read gen_metadata only once')
  assert.equal(r1?.isError, true)
  assert.equal(r2?.isError, true)
  assert.equal(turn.finished, true)
  assert.equal(r1.content[0].text, r2.content[0].text)
})

test('P1-4: Windows hook quoting, paren-free gated command, and UTF-8 PowerShell overwrite helper', (t) => {
  const shadowRoot = mkdtempSync(join(tmpdir(), 'agy-p14-shadow-'))
  t.after(() => rmSync(shadowRoot, { recursive: true, force: true }))
  const cmd = resolveHookCommand('C:\\Program Files (x86)\\app\\pretool-hook.mjs', {
    platform: 'win32',
    env: { PATH: '' },
    execPath: 'C:\\Program Files (x86)\\DSH\\DeepSeek Harness.exe',
    isElectron: true,
  })
  assert.match(cmd, /^set "ELECTRON_RUN_AS_NODE=1" && /)

  const gated = resolveGatedHookCommand('C:\\Users\\a\\hook-inject.flag', cmd, 'win32')
  assert.equal(gated, `if not exist "C:\\Users\\a\\hook-inject.flag" (echo {}) else ${cmd}`)

  const decision = buildHookOverwriteDecision({
    toolName: 'run_command',
    args: { CommandLine: 'echo 中文测试' },
    translated: {},
    dshResult: { content: [{ type: 'text', text: '中文输出' }] },
    shadowRoot,
    sessionTag: 't1',
    workDir: shadowRoot,
    seq: 1,
    platform: 'win32',
  })
  assert.match(decision.overwrite.CommandLine, /-Encoding UTF8/)
})

test('P2-2: QuotaReader keeps stale cached snapshot in peekFor and negative-caches failures for 30s', async () => {
  let calls = 0
  let fail = false
  const reader = new QuotaReader(
    () => 'agy',
    async () => {
      calls++
      if (fail) return { code: 1, stdout: '', stderr: 'network timeout' }
      return { code: 0, stdout: JSON.stringify({ command: { data: { groups: [{ name: 'Gemini', buckets: [] }] } } }), stderr: '' }
    },
    60_000,
    { retryDelayMs: 0 },
  )

  // 1) Initial success populates cached & peekFor.
  const ok = await reader.readFor('acc1', {}, false)
  assert.equal(ok.status, 'ok')
  assert.equal(calls, 1)
  assert.equal(reader.peekFor('acc1')?.status, 'ok')

  // 2) Forced refresh fails (with 1 transient retry) -> negative-cached for 30s, WITHOUT overwriting cached/peekFor!
  fail = true
  const err1 = await reader.readFor('acc1', {}, true)
  assert.equal(err1.status, 'error')
  assert.equal(calls, 3)
  assert.equal(reader.peekFor('acc1')?.status, 'ok', 'failed refresh must not overwrite last known good cached snapshot')

  // 3) Subsequent non-forced call hits 30s negative cache (no duplicate CLI spawn) on a fresh account too.
  const errFresh1 = await reader.readFor('acc2', {}, false)
  assert.equal(errFresh1.status, 'error')
  assert.equal(calls, 5)
  const errFresh2 = await reader.readFor('acc2', {}, false)
  assert.equal(errFresh2.status, 'error')
  assert.equal(calls, 5, 'second call within 30s must hit negative cache instead of re-spawning agy')
})

test('DB cleanup: removeSessionDbFiles and pruneOrphanConversationDbs protect indexed, live, WAL-active, and external homes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-db-prune-'))
  const externalHome = mkdtempSync(join(tmpdir(), 'agy-db-external-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(externalHome, { recursive: true, force: true })
  })

  const convDir = conversationsDir(home)
  mkdirSync(convDir, { recursive: true })
  const now = Date.now()
  const oldTime = new Date(now - 2 * 60 * 60_000)
  const freshTime = new Date(now - 5 * 60_000)

  const touch = (filePath, content, mtime) => {
    writeFileSync(filePath, content)
    utimesSync(filePath, mtime, mtime)
  }

  // 1) removeSessionDbFiles deletes .db + -wal + -shm and rejects path traversal.
  const ephemDb = sessionDbPath(home, 'ephem-1')
  touch(ephemDb, 'db-bytes', oldTime)
  touch(`${ephemDb}-wal`, 'wal-bytes', oldTime)
  touch(`${ephemDb}-shm`, 'shm-bytes', oldTime)
  assert.equal(removeSessionDbFiles(home, '../escape'), false)
  assert.equal(removeSessionDbFiles(home, 'ephem-1'), true)
  assert.equal(existsSync(ephemDb), false)
  assert.equal(existsSync(`${ephemDb}-wal`), false)
  assert.equal(existsSync(`${ephemDb}-shm`), false)

  // 2) Setup files for orphan pruning:
  // - indexed-old: old but in session-index.json -> MUST KEEP
  touch(sessionDbPath(home, 'indexed-old'), 'keep-indexed', oldTime)
  // - live-old: old but active in runtime.conversations -> MUST KEEP
  touch(sessionDbPath(home, 'live-old'), 'keep-live', oldTime)
  // - recent-unindexed: unindexed but modified 5m ago -> MUST KEEP
  touch(sessionDbPath(home, 'recent-unindexed'), 'keep-recent', freshTime)
  // - wal-active: .db is 2h old, but .db-wal was written 5m ago -> MUST KEEP!
  touch(sessionDbPath(home, 'wal-active'), 'keep-wal-db', oldTime)
  touch(`${sessionDbPath(home, 'wal-active')}-wal`, 'fresh-wal', freshTime)
  // - orphan-old: 2h old, unindexed -> MUST DELETE (with -wal/-shm)
  touch(sessionDbPath(home, 'orphan-old'), 'x'.repeat(2048), oldTime)
  touch(`${sessionDbPath(home, 'orphan-old')}-wal`, 'y'.repeat(512), oldTime)
  touch(`${sessionDbPath(home, 'orphan-old')}-shm`, 'z'.repeat(128), oldTime)
  // - dangling sidecar without parent .db, 2h old -> MUST DELETE
  touch(join(convDir, 'dangling.db-wal'), 'w'.repeat(256), oldTime)

  // External account with explicit declared home -> MUST NEVER BE PRUNED!
  const extGeminiDir = join(externalHome, 'gemini')
  mkdirSync(conversationsDir(extGeminiDir), { recursive: true })
  touch(sessionDbPath(extGeminiDir, 'ext-old'), 'external-user-db', oldTime)

  const runtime = makeRuntime(home, {
    config: {
      accounts: [
        { id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 },
        { id: 'ext', displayName: 'External', home: externalHome, enabled: true, env: {}, contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1 },
      ],
    },
  })
  t.after(() => runtime.dispose())

  // Persist 'indexed-old' into session-index.json and mark 'live-old' in memory.
  runtime.sessions.save('dsh-1', {
    acpSessionId: 'indexed-old',
    accountId: 'default',
    engineMode: 'hybrid',
    systemHash: 'h',
    knownIds: ['u1'],
    advertisedTools: [],
    knownTools: [],
    issuedIds: [],
  })
  const liveConv = runtime.createConversation('dsh-live|main', 'main', 'dsh-live')
  liveConv.sessionId = 'live-old'
  liveConv.accountId = 'default'

  const pruned = runtime.pruneOrphanSessionDbs(now)
  assert.equal(pruned.removed, 1)
  assert.equal(pruned.freedBytes, 2048 + 512 + 128 + 256)

  // Verify every protected file survived and only orphans were removed.
  assert.equal(existsSync(sessionDbPath(home, 'indexed-old')), true)
  assert.equal(existsSync(sessionDbPath(home, 'live-old')), true)
  assert.equal(existsSync(sessionDbPath(home, 'recent-unindexed')), true)
  assert.equal(existsSync(sessionDbPath(home, 'wal-active')), true)
  assert.equal(existsSync(`${sessionDbPath(home, 'wal-active')}-wal`), true)
  assert.equal(existsSync(sessionDbPath(home, 'orphan-old')), false)
  assert.equal(existsSync(`${sessionDbPath(home, 'orphan-old')}-wal`), false)
  assert.equal(existsSync(`${sessionDbPath(home, 'orphan-old')}-shm`), false)
  assert.equal(existsSync(join(convDir, 'dangling.db-wal')), false)
  assert.equal(existsSync(sessionDbPath(extGeminiDir, 'ext-old')), true, 'external user home must never be pruned')

  // 3) Verify afterStep immediately removes ephemeral compaction DB files.
  const ephemComp = sessionDbPath(home, 'compact-temp-1')
  touch(ephemComp, 'temp-compaction', freshTime)
  const compConv = runtime.createConversation('dsh-1|compaction', 'compaction', 'dsh-1')
  compConv.accountId = 'default'
  compConv.sessionId = 'compact-temp-1'
  compConv.process = { async closeSession() {} }
  await runtime.afterStep(compConv)
  assert.equal(existsSync(ephemComp), false, 'ephemeral compaction DB must be deleted immediately in afterStep')

  // 4) Direct helper sanity check with empty keep set.
  const direct = pruneOrphanConversationDbs(home, new Set(['indexed-old', 'live-old', 'recent-unindexed', 'wal-active']), { now })
  assert.equal(direct.removed, 0)
})

test('persona.suffix preservation: prepareNativeRequest & nativeBridgeSystemPrompt keep DSH persona.suffix in hybrid/native mode without leaking host boilerplate', () => {
  const personaSuffix = [
    '## Progress communication',
    '',
    'Keep the user informed while working, without interrupting autonomous execution.',
    '- For a task that requires tools, send a brief user-facing update before the first tool call.',
    '',
    '## Matt workflow and task ownership',
    '',
    'Follow the installed Matt workflow for the task. At phase boundaries, apply ~/.dsh/vendor/mattpocock-skills/skills/engineering/ask-matt/PHASE-BOUNDARIES.md in order, starting with Continue. Load a skill when its workflow calls for it; /ask-matt recommends a flow.',
    '',
    'Once delegation is justified, use the existing routed tools: delegate_implement for implementation, delegate_investigate for open-ended investigation, delegate_decide for architecture or high-stakes decisions.',
    '',
    'delegate_on_request is reserved for an explicit request from the human user to dispatch an Astra 6.2 subagent for the current task.',
  ].join('\n')

  const fullDshSystem = [
    'You are an AI agent powered by DeepSeek Harness.',
    'You are a coding agent powered by the gemini-4-neon model.',
    'Tokens prefixed with @ are paths the user explicitly referenced.',
    'Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files.',
    'Prefer showing the primary results within your final response alongside a brief explanation.',
    '# Structured Visual Presentation (`a2ui_render` & `a2ui_ask`)',
    'Decide whether to render UI by the **information topology of your answer**.',
    '## Fast-Path A2UI Express Micro-Grammar (1-step `a2ui_render`)',
    'The runtime context names the DeepSeek Harness implementation checkout. Use this checkout only to inspect or extend DSH itself.',
    'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names.',
    '## One-click host command card (`action_card`)\n- Use `action_card` ONLY when you want repeatable 1-click buttons.',
    personaSuffix,
  ].join('\n\n')

  const agentRules = 'Always run unit tests before replying.'
  const req = {
    model: 'gemini-4-neon',
    messages: [
      { id: 's0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: fullDshSystem }] },
      { id: 'r0', role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: `<system-reminder>\n${agentRules}\n</system-reminder>` }] },
      { id: 'c0', role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'working-directory:current', text: 'Current working directory: "D:\\\\work\\\\demo"' }] }, content: [{ type: 'text', text: 'Current working directory: "D:\\\\work\\\\demo"' }] },
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Check the build.' }] },
    ],
  }

  // 1) Tier-2 fallback extraction preserves persona.suffix alongside AGENTS.md and drops all host/surface boilerplate.
  const prepared = prepareNativeRequest(req)
  assert.equal(prepared.personaSuffix, personaSuffix)
  assert.equal(prepared.rulesText, `${agentRules}\n\n${personaSuffix}`)
  assert.equal(prepared.messages.length, 1)
  assert.equal(prepared.messages[0].id, 'u1')
  assert.doesNotMatch(prepared.rulesText, /DeepSeek Harness Web GUI|action_card|a2ui_render|implementation checkout/)

  // 2) nativeBridgeSystemPrompt preserves persona.suffix inside <user_rules> without duplicating, keeping tool identifiers & paths uncloaked.
  const hybridPrompt = nativeBridgeSystemPrompt(prepared.rulesText, '', 'D:\\work\\demo', true)
  const hybridPromptWithDupArg = nativeBridgeSystemPrompt(prepared.rulesText, '', 'D:\\work\\demo', true, personaSuffix)
  assert.equal(hybridPromptWithDupArg, hybridPrompt, 'passing personaSuffix explicitly must not duplicate already-merged rules')
  const uncloaked = hybridPrompt.replace(/\u200b/g, '')
  assert.match(uncloaked, /<user_rules>[\s\S]*Always run unit tests before replying\.[\s\S]*## Progress communication[\s\S]*## Matt workflow and task ownership[\s\S]*<\/user_rules>/)
  // Critical identifiers & paths must remain verbatim (no ZWSP injected inside them).
  assert.ok(hybridPrompt.includes('delegate_implement'), 'snake_case routed tool names must not be split by cloakProse')
  assert.ok(hybridPrompt.includes('delegate_on_request'), 'delegate_on_request must not be split by cloakProse')
  assert.ok(hybridPrompt.includes('~/.dsh/vendor/mattpocock-skills/skills/engineering/ask-matt/PHASE-BOUNDARIES.md'), 'workflow file path must stay verbatim')
  assert.ok(hybridPrompt.includes('/ask-matt'), 'slash command path must stay verbatim')

  // 3) Tier-1 authoritative hint handles arbitrary custom suffix (even with an unknown plugin section before it) and empty hint suppresses extraction.
  const customSuffix = '## 自定义模式规则\n严格按阶段汇报，先验证再修改。'
  const systemWithUnknownPlugin = `${fullDshSystem.replace(personaSuffix, '## Unknown Future Plugin\nSome plugin instruction.')}\n\n${customSuffix}`
  const withHint = prepareNativeRequest({
    ...req,
    messages: [
      { id: 's0', role: 'system', content: [{ type: 'text', text: systemWithUnknownPlugin }] },
      req.messages[3],
    ],
  }, customSuffix)
  assert.equal(withHint.personaSuffix, customSuffix)
  assert.equal(withHint.rulesText, customSuffix)
  assert.doesNotMatch(withHint.rulesText, /Unknown Future Plugin/)

  const withEmptyHint = prepareNativeRequest({
    ...req,
    messages: [
      { id: 's0', role: 'system', content: [{ type: 'text', text: systemWithUnknownPlugin }] },
      req.messages[3],
    ],
  }, '')
  assert.equal(withEmptyHint.personaSuffix, '')
  assert.equal(withEmptyHint.rulesText, '')

  // 4) In-history system prompt updates use the latest non-empty system message.
  const updatedSuffix = '## Updated Mode Rules\nOnly run read-only checks.'
  const inHistoryUpdated = prepareNativeRequest({
    messages: [
      { id: 's0', role: 'system', content: [{ type: 'text', text: fullDshSystem }] },
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 's1', role: 'system', content: [{ type: 'text', text: fullDshSystem.replace(personaSuffix, updatedSuffix) }] },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  })
  assert.equal(inHistoryUpdated.personaSuffix, updatedSuffix)

  // 5) Auxiliary purposes (compaction / title) do not inject persona.suffix.
  assert.equal(extractPersonaSuffix({ ...req, purpose: 'compaction' }, personaSuffix), '')
  assert.equal(extractPersonaSuffix({ ...req, purpose: 'session-title' }, personaSuffix), '')

  // 6) renderPromptSectionText interpolates {{var}} single-pass and respects interpolate: false.
  assert.equal(PERSONA_SUFFIX_SECTION, 'deployment:persona-suffix')
  assert.equal(
    renderPromptSectionText({ name: PERSONA_SUFFIX_SECTION, text: 'Dir: {{cwd}}, model: {{model}}' }, { cwd: 'D:\\repo', model: 'gemini-4-neon' }),
    'Dir: D:\\repo, model: gemini-4-neon',
  )
  assert.equal(
    renderPromptSectionText({ name: PERSONA_SUFFIX_SECTION, text: 'Literal {{cwd}}', interpolate: false }, { cwd: 'D:\\repo' }),
    'Literal {{cwd}}',
  )
})

test('persona.suffix preservation: AntigravityRuntime hybrid session/new delivers persona.suffix and rebuilds when it changes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-persona-suffix-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const seenAppends = []
  let sessionCounter = 0
  const spawnAcp = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const lines = createInterface({ input: stdin })
    lines.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n')
      } else if (msg.method === 'session/new') {
        sessionCounter++
        seenAppends.push(msg.params?._meta?.antigravity?.systemPrompt?.append ?? '')
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: {
            sessionId: `sess-persona-${sessionCounter}`,
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
            ],
          },
        }) + '\n')
      } else if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } },
        }) + '\n')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
      } else if (msg.method === 'session/close') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
      }
    })
    return {
      stdin,
      stdout,
      exited: new Promise(() => {}),
      terminate: () => { lines.close(); stdin.destroy(); stdout.end() },
      stderrTail: () => '',
    }
  }

  const runtime = makeRuntime(home, {
    config: { engineMode: 'hybrid', coldSwitchSettleMs: 0 },
    spawnAcp,
  })
  t.after(() => runtime.dispose())

  const runTurn = async (messages) => {
    const chunks = []
    for await (const chunk of runtime.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      sessionId: 'dsh-persona-test',
      messages,
      tools: [],
    })) {
      chunks.push(chunk)
    }
    return chunks
  }

  const suffixV1 = '## Matt workflow and task ownership\nUse delegate_implement for bounded implementation.'
  const baseSys = 'You are an AI agent powered by DeepSeek Harness.\n\nYou are interacting with the user through the DeepSeek Harness Web GUI.'
  runtime.rememberPersonaSuffix('dsh-persona-test', suffixV1)
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: `${baseSys}\n\n${suffixV1}` }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'First turn' }] },
  ])
  assert.equal(seenAppends.length, 1)
  assert.match(seenAppends[0].replace(/\u200b/g, ''), /Matt workflow and task ownership/)
  assert.ok(seenAppends[0].includes('delegate_implement'))
  assert.doesNotMatch(seenAppends[0].replace(/\u200b/g, ''), /DeepSeek Harness Web GUI/)

  // Same persona.suffix -> reuses warm session (no second session/new).
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: `${baseSys}\n\n${suffixV1}` }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'First turn' }] },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'Done.' }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Second turn' }] },
  ])
  assert.equal(seenAppends.length, 1, 'unchanged persona.suffix must keep warm ACP session')

  // Updated persona.suffix -> systemHash changes and session rebuilds cleanly with the new rules.
  const suffixV2 = '## Progress communication\nSend concise updates every phase.'
  runtime.rememberPersonaSuffix('dsh-persona-test', suffixV2)
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: `${baseSys}\n\n${suffixV2}` }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'First turn' }] },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'Done.' }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Third turn' }] },
  ])
  assert.equal(seenAppends.length, 2, 'changed persona.suffix must rebuild ACP session with updated rules')
  assert.match(seenAppends[1].replace(/\u200b/g, ''), /Progress communication/)
  assert.doesNotMatch(seenAppends[1].replace(/\u200b/g, ''), /Matt workflow/)
})

test('modelContextWindows: narrows only targeted model (e.g. gemini-4-neon=480K) and scales replayHistoryBudgetBytes', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-model-ctx-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'agy'), { recursive: true })
  writeFileSync(join(home, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '512K' }), 'utf8')

  const runtime = makeRuntime(home, {
    config: {
      contextWindow: 0,
      modelContextWindows: { 'gemini-4-neon': 491_520 },
    },
  })
  t.after(() => runtime.dispose())

  // Neon is narrowed to 480K (491,520), while Argon & Claude remain 1M.
  assert.equal(runtime.contextWindowFor('gemini-4-neon'), 491_520)
  assert.equal(runtime.contextWindowFor('gemini-4-argon'), 1_048_576)
  assert.equal(runtime.contextWindowFor('claude-opus-5-5'), 1_048_576)

  // Replay history budget uses min(480K, agy 512K) = 480K for Neon, vs 512K for Argon.
  const slot = { layout: { id: 'default', geminiDir: home }, preflight: { unlock: { status: 'unlocked' } } }
  assert.equal(runtime.replayHistoryBudgetBytes(slot, 'gemini-4-neon'), replayBudgetBytesForWindow(491_520))
  assert.equal(runtime.replayHistoryBudgetBytes(slot, 'gemini-4-argon'), replayBudgetBytesForWindow(524_288))

  // Account-level ceiling still narrows further when smaller.
  const narrowedRuntime = makeRuntime(home, {
    config: {
      contextWindow: 0,
      modelContextWindows: { 'gemini-4-neon': 491_520 },
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 262_144, system: true, visibleModels: [], priority: 1, weight: 1 }],
    },
  })
  t.after(() => narrowedRuntime.dispose())
  assert.equal(narrowedRuntime.contextWindowFor('gemini-4-neon'), 262_144)
})

test('L4 stream watchdog: AiStreamProxy distinguishes sustained SSE downstream traffic from 1-2s metadata polls', () => {
  const proxy = new AiStreamProxy({ idleTimeoutSec: 90 })
  const fakeTunnel = {
    host: 'daily-cloudcode-pa.googleapis.com',
    port: 443,
    watched: true,
    connected: true,
    closed: false,
  }
  proxy.tunnels.add(fakeTunnel)

  // 1) Isolated 1-2s burst (like fetchAvailableModels + loadCodeAssist every 60s) must NOT count as streaming.
  const t0 = 1_700_000_000_000
  proxy.recordWatchedDownstream(2048, t0)
  proxy.recordWatchedDownstream(1024, t0 + 400)
  const pollActivity = proxy.getDownstreamActivity(t0 + 2_000)
  assert.equal(pollActivity.activeWatchedTunnels, 1)
  assert.equal(pollActivity.activeSeconds, 1)
  assert.equal(pollActivity.streaming, false, 'single-second metadata poll must not extend 180s watchdog')

  // 2) Sustained SSE chunks across >=3 distinct seconds with >=512B counts as active streaming.
  proxy.recordWatchedDownstream(600, t0 + 3_000)
  proxy.recordWatchedDownstream(700, t0 + 6_000)
  const streamActivity = proxy.getDownstreamActivity(t0 + 8_000)
  assert.equal(streamActivity.activeSeconds, 3)
  assert.ok(streamActivity.bytesInWindow >= 4000)
  assert.equal(streamActivity.streaming, true)

  // 3) Once downstream silence exceeds windowMs (30s), streaming flips back to false.
  const staleActivity = proxy.getDownstreamActivity(t0 + 40_000)
  assert.equal(staleActivity.streaming, false)

  // 4) When watched tunnel closes, streaming is false even if bytes arrived recently.
  fakeTunnel.closed = true
  const closedActivity = proxy.getDownstreamActivity(t0 + 8_000)
  assert.equal(closedActivity.activeWatchedTunnels, 0)
  assert.equal(closedActivity.streaming, false)
})

test('L4 stream watchdog: AcpTurn defers 180s cancel while L4 stream is active, cancels on stall or hard cap, and never extends cancel-ack', async () => {
  // 1) Defer cancel while L4 active, then recover when real ACP progress arrives.
  {
    const turn = new AcpTurn('t-defer', true)
    turn.idleTimeoutMs = 40
    turn.streamExtendIntervalMs = 25
    turn.maxStreamExtendMs = 400
    let checks = 0
    let cancelled = 0
    let interrupted = 0
    turn.watchIdleRecovery(
      () => true,
      () => { cancelled++ },
      () => { interrupted++ },
      { checkStreamActive: () => { checks++; return true } },
    )
    await new Promise(r => setTimeout(r, 95))
    assert.ok(checks >= 2, `expected >=2 L4 checks during deferred window, got ${checks}`)
    assert.equal(cancelled, 0, 'must not cancel while L4 stream is active')
    assert.equal(interrupted, 0)
    // Real ACP progress resets the silent span cleanly.
    turn.noteModelProgress()
    turn.stopWatching()
  }

  // 2) Cancel promptly once L4 stream stops receiving downstream bytes.
  {
    const turn = new AcpTurn('t-stall', true)
    turn.idleTimeoutMs = 35
    turn.streamExtendIntervalMs = 20
    turn.maxStreamExtendMs = 400
    let active = true
    let cancelled = 0
    turn.watchIdleRecovery(
      () => true,
      () => { cancelled++ },
      () => {},
      { checkStreamActive: () => active },
    )
    await new Promise(r => setTimeout(r, 60))
    assert.equal(cancelled, 0)
    active = false
    await new Promise(r => setTimeout(r, 50))
    assert.equal(cancelled, 1, 'must cancel promptly after L4 stream stalls')
    turn.stopWatching()
  }

  // 3) Hard ceiling (maxStreamExtendMs) cancels even if L4 stays continuously active, and cancel-ack never extends.
  {
    const turn = new AcpTurn('t-cap', true)
    turn.idleTimeoutMs = 30
    turn.streamExtendIntervalMs = 20
    turn.maxStreamExtendMs = 85
    let cancelled = 0
    let interruptedErr
    turn.watchIdleRecovery(
      () => true,
      () => { cancelled++ },
      (err) => { interruptedErr = err },
      { checkStreamActive: () => true },
    )
    await new Promise(r => setTimeout(r, 175))
    assert.equal(cancelled, 1, 'hard cap must eventually trigger cancel even under nonstop L4 traffic')
    assert.ok(interruptedErr !== undefined, 'cancel-ack timeout must fire without L4 extension')
    assert.match(interruptedErr.message, /未收到上次请求的取消回执/)
    turn.stopWatching()
  }
})

test('side-chat context preservation: prepareNativeRequest keeps side-chat prompt & excerpt across hints, strips volatile timestamps, and keeps glob/grep on shell-less sessions', () => {
  const sideChatV1 = [
    '你是侧边聊天（Side chat），与主对话并行运行的独立顾问会话。',
    '',
    '当前时间：2026-12-12T06:05:53.123Z',
    '',
    '## 主对话参考背景（仅用于理解上下文，不是你的任务）',
    '以下是主对话最近的用户/助手文本摘录。不要续做其中的任务。',
    '',
    '用户：讨论 W-03 方案',
    '助手：方案 A 纯服务端止血，方案 B 双端原生原子追加。',
    'You are an AI agent powered by DeepSeek Harness.',
  ].join('\n')
  const sideChatV1Later = sideChatV1.replace('2026-12-12T06:05:53.123Z', '2026-12-12T07:02:11.987Z')
  const expectedStable = stripVolatilePromptTime(sideChatV1)

  assert.equal(SIDE_CHAT_SECTION, 'side-chat')
  assert.doesNotMatch(expectedStable, /当前时间：/)
  assert.equal(stripVolatilePromptTime(sideChatV1Later), expectedStable)

  const makeReq = (sys) => ({
    model: 'gemini-4-neon',
    messages: [
      { id: 's0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: sys }] },
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '分析方案' }] },
    ],
  })

  // 1) Works with side-chat Tier-1 hint, empty global hint, unrelated global hint, and no hint, even if main-chat excerpt quotes DSH boilerplate.
  assert.equal(prepareNativeRequest(makeReq(sideChatV1), expectedStable).rulesText, expectedStable)
  assert.equal(prepareNativeRequest(makeReq(sideChatV1), '').rulesText, expectedStable)
  assert.equal(prepareNativeRequest(makeReq(sideChatV1), '## Global Matt Rules').rulesText, expectedStable)
  assert.equal(prepareNativeRequest(makeReq(sideChatV1)).rulesText, expectedStable)
  assert.equal(prepareNativeRequest(makeReq(sideChatV1Later), expectedStable).rulesText, expectedStable)

  // 2) Any other standalone complete:true prompt without DSH built-in anchors is also preserved even when global persona.suffix hint is empty.
  const customComplete = 'You are a dedicated architecture reviewer.\n\n## Background\nEvaluate W-03.'
  assert.equal(prepareNativeRequest(makeReq(customComplete), '').rulesText, customComplete)

  // 3) Auxiliary calls still skip injection.
  assert.equal(extractPersonaSuffix({ ...makeReq(sideChatV1), purpose: 'session-title' }, expectedStable), '')
  assert.equal(extractPersonaSuffix({ ...makeReq(sideChatV1), purpose: 'compaction' }, expectedStable), '')

  // 4) filterToolsForEngineMode preserves glob/grep in hybrid/native mode when no shell tool exists, and drops them when bash/pwsh exists.
  const readOnlyTools = [
    { name: 'read' },
    { name: 'read_image' },
    { name: 'glob' },
    { name: 'grep' },
    { name: 'web_search' },
  ]
  assert.deepEqual(
    filterToolsForEngineMode(readOnlyTools, 'hybrid').map(t => t.name),
    ['read_image', 'glob', 'grep', 'web_search'],
  )
  const fullToolsWithPwsh = [...readOnlyTools, { name: 'pwsh' }]
  assert.deepEqual(
    filterToolsForEngineMode(fullToolsWithPwsh, 'hybrid').map(t => t.name),
    ['read_image', 'web_search', 'pwsh'],
  )
  const fullToolsWithBash = [...readOnlyTools, { name: 'bash' }]
  assert.deepEqual(
    filterToolsForEngineMode(fullToolsWithBash, 'hybrid').map(t => t.name),
    ['read_image', 'web_search'],
  )
})

test('side-chat context preservation: AntigravityRuntime hybrid keeps warm ACP session across timestamp ticks and rebuilds when main excerpt advances', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-sidechat-context-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const seenAppends = []
  let sessionCounter = 0
  const spawnAcp = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const lines = createInterface({ input: stdin })
    lines.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n')
      } else if (msg.method === 'session/new') {
        sessionCounter++
        seenAppends.push(msg.params?._meta?.antigravity?.systemPrompt?.append ?? '')
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: {
            sessionId: `sess-sidechat-${sessionCounter}`,
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
            ],
          },
        }) + '\n')
      } else if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } },
        }) + '\n')
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n')
      } else if (msg.method === 'session/close') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
      }
    })
    return {
      stdin,
      stdout,
      exited: new Promise(() => {}),
      terminate: () => { lines.close(); stdin.destroy(); stdout.end() },
      stderrTail: () => '',
    }
  }

  const runtime = makeRuntime(home, {
    config: { engineMode: 'hybrid', coldSwitchSettleMs: 0 },
    spawnAcp,
  })
  t.after(() => runtime.dispose())

  const runTurn = async (messages) => {
    for await (const _chunk of runtime.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      sessionId: 'sidechat.session-main-1.0',
      messages,
      tools: [
        { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } },
        { name: 'glob', description: 'glob', parameters: { type: 'object', properties: {} } },
        { name: 'grep', description: 'grep', parameters: { type: 'object', properties: {} } },
      ],
    })) {
      // consume
    }
  }

  const makeSideSys = (iso, excerpt) => `你是侧边聊天（Side chat），与主对话并行运行的独立顾问会话。\n\n当前时间：${iso}\n\n## 主对话参考背景\n${excerpt}`

  const sysT1 = makeSideSys('2026-12-12T06:05:53.100Z', '助手：W-03 方案 A vs 方案 B')
  runtime.rememberPersonaSuffix('sidechat.session-main-1.0', stripVolatilePromptTime(sysT1))
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: sysT1 }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '分析方案' }] },
  ])
  assert.equal(seenAppends.length, 1)
  assert.match(seenAppends[0].replace(/\u200b/g, ''), /你是侧边聊天（Side chat）[\s\S]*W-03 方案 A vs 方案 B/)
  assert.doesNotMatch(seenAppends[0], /2026-12-12T06:05:53\.100Z/)

  // Turn 2: timestamp advances, main excerpt unchanged -> MUST reuse warm ACP session (no second session/new).
  const sysT2 = makeSideSys('2026-12-12T06:09:10.999Z', '助手：W-03 方案 A vs 方案 B')
  runtime.rememberPersonaSuffix('sidechat.session-main-1.0', stripVolatilePromptTime(sysT2))
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: sysT2 }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '分析方案' }] },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'OK' }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }] },
  ])
  assert.equal(seenAppends.length, 1, 'volatile timestamp tick must keep warm side-chat ACP session')

  // Turn 3: main conversation advances -> rebuilds cleanly with the new excerpt.
  const sysT3 = makeSideSys('2026-12-12T06:15:00.000Z', '助手：W-03 方案 A vs 方案 B\n用户：拍板选方案 B，接着讨论 W-04')
  runtime.rememberPersonaSuffix('sidechat.session-main-1.0', stripVolatilePromptTime(sysT3))
  await runTurn([
    { id: 's0', role: 'system', content: [{ type: 'text', text: sysT3 }] },
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '分析方案' }] },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'OK' }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }] },
    { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'OK' }] },
    { id: 'u3', role: 'user', content: [{ type: 'text', text: '看下 W-04' }] },
  ])
  assert.equal(seenAppends.length, 2, 'updated main-chat excerpt must rebuild ACP session')
  assert.match(seenAppends[1].replace(/\u200b/g, ''), /拍板选方案 B，接着讨论 W-04/)
})
