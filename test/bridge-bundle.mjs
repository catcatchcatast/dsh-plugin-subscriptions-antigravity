// 变更追溯：CHANGELOG.md#0914-local20
// 变更追溯：CHG-20261124-145318-quota-models-47c9e254；记录：.codex/doc/change-history/CHG-20261124-145318-quota-models-47c9e254.md
// 变更追溯：CHG-20261124-113809-agy-shell-c58464c9；记录：.codex/doc/change-history/CHG-20261124-113809-agy-shell-c58464c9.md
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createConnection } from 'node:net'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as backend from 'dsh-plugin-subscriptions/antigravity-bridge'
import * as subscriptions from 'dsh-plugin-subscriptions'

const exec = promisify(execFile)

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}

function fakeAcp(onStop) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })
  lines.on('line', line => {
    const message = JSON.parse(line)
    if (message.id !== undefined) stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
      result: message.method === 'session/new' ? { sessionId: 'fixture-session' } : {} }) + '\n')
  })
  const { promise: done, resolve } = Promise.withResolvers()
  return { stdin, stdout, done, collected: {}, terminate() {
    onStop(); lines.close(); stdin.destroy(); stdout.end(); resolve({ exitCode: 0 })
  } }
}

function curlProxy(proxy, target, bypass = '', flags = []) {
  return exec('curl', ['--silent', '--show-error', '--fail', '--max-time', '4', '--noproxy', bypass,
    '--proxy', proxy, ...flags, target])
}

test('agy children inherit the saved subscriptions proxy and live changes without storing bridge credentials', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-subscription-proxy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  const folder = join(home, 'plugins', 'subscriptions')
  await mkdir(folder, { recursive: true })
  const seen = []
  const upstream = createServer((req, res) => { seen.push([req.url, req.headers['proxy-authorization']]); res.end('upstream') })
  const tunnelSockets = new Set()
  const stalled = Promise.withResolvers()
  upstream.on('connect', (req, socket) => {
    seen.push([req.url, req.headers['proxy-authorization']])
    tunnelSockets.add(socket)
    socket.once('close', () => tunnelSockets.delete(socket))
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.on('data', bytes => {
      if (req.url === 'cloudcode-pa.googleapis.com:443') stalled.resolve(bytes.length)
      else socket.write(bytes)
    })
  })
  t.after(() => { for (const socket of tunnelSockets) socket.destroy() })
  const upstreamPort = await listen(t, upstream)
  const upstreamUrl = `http://fixture:test-secret%40%3A@127.0.0.1:${upstreamPort}/`
  const direct = createServer((_req, res) => res.end('direct'))
  const directPort = await listen(t, direct)
  const directTarget = `http://127.0.0.1:${directPort}/bypass`
  await writeFile(join(folder, 'proxy.json'), JSON.stringify({ enabled: true, url: upstreamUrl,
    bypass: ['HTTPS://Example.COM:443/path', '*.child.invalid', '*', 'entry.invalid:123'] }), { mode: 0o600 })
  const ctx = new Context()
  new LlmRuntime(ctx)
  const calls = []
  let stops = 0
  const spawn = spec => {
    calls.push(spec)
    if (spec.argv[1] === 'acp') return fakeAcp(() => { stops += 1 })
    const text = spec.argv.includes('--version') ? 'agy 99.0.0' : '{"command":{"data":{"groups":[]}}}'
    return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text }) } } }
  }
  ctx.provide('subprocess', { spawn })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return async () => { routes.delete(route.path) }
  } } })
  const proxyRpc = async (endpoint, payload) => {
    const method = `subscriptions-auth.${endpoint}`
    const path = `/api/${method}`
    const response = await routes.get(path).fetch(new Request(`http://127.0.0.1${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'proxy', method, payload }),
    }))
    const { result } = await response.json()
    assert.ok(result.ok, result.error?.message)
    assert.doesNotMatch(JSON.stringify(result), /test-secret|new-secret/)
    return result.value
  }
  const put = payload => proxyRpc('proxySet', payload)
  const bridge = ctx.plugin(backend, { home, command: process.execPath, warmup: false, engineMode: 'bridge',
    streamIdleTimeoutSec: 15, configVersion: 2, accounts: [
    { id: 'shared' }, { id: 'after-save' }, { id: 'after-clear' }, { id: 'tls' },
    { id: 'native', env: { HTTPS_PROXY: `http://127.0.0.1:${upstreamPort}`, NO_PROXY: 'native-bypass.invalid' } },
  ] })
  const shell = ctx.plugin(subscriptions, { providers: [] })
  t.after(async () => { await shell.dispose(); await bridge.dispose() })
  await bridge.await()
  await shell.await()
  const service = ctx.get('antigravityAcp')
  const quota = async accountId => {
    assert.equal((await service.quota({ accountId, force: true })).status, 'ok')
    return calls.at(-1).env
  }
  const hostEnv = { ...process.env }
  const saved = await proxyRpc('proxyGet', {})
  assert.equal(saved.url, `http://127.0.0.1:${upstreamPort}/`)
  assert.equal(saved.username, 'fixture')
  assert.equal(saved.passwordSet, true)
  const first = await quota('shared')
  assert.equal(first.HTTPS_PROXY, upstreamUrl)
  assert.equal(first.http_proxy, first.HTTPS_PROXY)
  assert.equal(first.NO_PROXY, '127.0.0.1,localhost,::1,example.com,.child.invalid,entry.invalid')
  assert.equal(first.no_proxy, first.NO_PROXY)
  const native = await quota('native')
  assert.equal(native.HTTPS_PROXY, `http://127.0.0.1:${upstreamPort}`)
  assert.equal(native.NO_PROXY, 'native-bypass.invalid')
  const front = async id => {
    const state = await service.warmup({ accountId: id })
    assert.equal(state.accounts.find(account => account.id === id).state, 'ready', state.error)
    return calls.filter(call => call.argv[1] === 'acp').at(-1).env
  }
  const sharedFront = await front('shared')
  assert.match(sharedFront.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(sharedFront.NO_PROXY, first.NO_PROXY)
  const auth = `Basic ${Buffer.from('fixture:test-secret@:').toString('base64')}`
  assert.equal((await curlProxy(sharedFront.HTTP_PROXY, directTarget)).stdout, 'upstream')
  assert.deepEqual(seen.at(-1), [directTarget, auth], 'absolute-form request reaches upstream with Basic auth')
  assert.equal((await curlProxy(sharedFront.HTTP_PROXY, directTarget, sharedFront.NO_PROXY)).stdout, 'direct')
  assert.equal(seen.length, 1, 'child bypass does not touch upstream')
  const socket = createConnection(new URL(sharedFront.HTTPS_PROXY).port, '127.0.0.1')
  const socketClosed = once(socket, 'close').then(() => Date.now())
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  socket.write('CONNECT cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: cloudcode-pa.googleapis.com:443\r\n\r\n')
  const [response] = await once(socket, 'data')
  assert.match(response.toString(), /^HTTP\/1\.1 200/)
  const sent = Date.now()
  socket.write(Buffer.alloc(1024, 65))
  assert.equal(await stalled.promise, 1024)
  assert.deepEqual(seen.at(-1), ['cloudcode-pa.googleapis.com:443', auth])
  const nativeFront = await front('native')
  assert.match(nativeFront.NO_PROXY, /native-bypass\.invalid/)
  assert.equal((await curlProxy(nativeFront.HTTP_PROXY, directTarget)).stdout, 'upstream')
  assert.deepEqual(seen.at(-1), [directTarget, undefined], 'explicit account proxy takes precedence')
  assert.equal((await put({ enabled: true, url: 'http://new.invalid:8080', username: 'updated', password: 'new-secret' })).passwordSet, true)
  assert.equal((await quota('shared')).HTTPS_PROXY, 'http://updated:new-secret@new.invalid:8080/')
  await put({ enabled: true, url: 'http://new.invalid:8080', password: null, bypass: [] })
  assert.equal((await quota('shared')).HTTPS_PROXY, 'http://new.invalid:8080/')
  assert.equal(calls.at(-1).env.NO_PROXY, '127.0.0.1,localhost,::1')
  const closedUpstream = createServer()
  const deadPort = await listen(t, closedUpstream)
  await new Promise(resolve => closedUpstream.close(resolve))
  await put({ enabled: true, url: `http://127.0.0.1:${deadPort}`, password: null })
  const failedFront = await front('after-save')
  await assert.rejects(curlProxy(failedFront.HTTP_PROXY, directTarget), /502/)
  await assert.rejects(curlProxy(failedFront.HTTP_PROXY, directTarget, '', ['--proxytunnel']), /502/)
  assert.equal(stops, 0, 'saving the proxy does not stop active ACP children')
  assert.equal((await curlProxy(sharedFront.HTTP_PROXY, directTarget)).stdout, 'upstream', 'old child still uses its original upstream')
  const key = join(home, 'proxy-key.pem')
  const cert = join(home, 'proxy-cert.pem')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert])
  const tlsProxy = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    seen.push([req.url, req.headers['proxy-authorization']]); res.end('tls-upstream')
  })
  const tlsPort = await listen(t, tlsProxy)
  await put({ enabled: true, url: `https://127.0.0.1:${tlsPort}`, username: 'tls', password: 'new-secret' })
  const tlsFront = await front('tls')
  assert.equal(tlsFront.HTTPS_PROXY, `https://tls:new-secret@127.0.0.1:${tlsPort}/`, 'HTTPS upstream bypasses L4 but remains the child proxy')
  assert.equal((await curlProxy(tlsFront.HTTP_PROXY, directTarget, '', ['--proxy-insecure'])).stdout, 'tls-upstream')
  assert.deepEqual(seen.at(-1), [directTarget, `Basic ${Buffer.from('tls:new-secret').toString('base64')}`])
  await put({ enabled: false, url: '', password: null })
  const clearedFront = await front('after-clear')
  assert.equal((await curlProxy(clearedFront.HTTP_PROXY, directTarget)).stdout, 'direct', 'new L4 uses no upstream after clear')
  assert.equal(stops, 0)
  assert.ok((await socketClosed) - sent >= 14_900, 'stalled tunnel closes at the configured 15-second watchdog')
  assert.equal((await quota('shared')).HTTPS_PROXY, undefined)
  assert.equal((await quota('native')).HTTPS_PROXY, `http://127.0.0.1:${upstreamPort}`)
  assert.doesNotMatch(JSON.stringify(service.status()), /test-secret|new-secret|shared\.invalid|new\.invalid/)
  assert.deepEqual({ ...process.env }, hostEnv)
  assert.equal(ctx.get('subprocess').spawn, spawn)
})

test('both bundle entries mount with a single Google route and no Google credential lookup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-shell-bundle-'))
  const ctx = new Context()
  const routes = []
  ctx.provide('llm', {
    registerConfigurableProviders() {},
    registerAdapter(ids) { routes.push(...ids); return Object.assign(() => {}, { replace() {} }) },
  })
  ctx.provide('subprocess', { spawn() { throw new Error('unexpected CLI startup with warmup disabled') } })
  const bridge = ctx.plugin(backend, { home, warmup: false, accounts: [], configVersion: 2 })
  const shell = ctx.plugin(subscriptions, { providers: ['codex', 'claude', 'grok', 'copilot'], pool: { enabled: false } })
  t.after(async () => { await shell.dispose(); await bridge.dispose() })
  await Promise.all([bridge.await(), shell.await()])
  assert.deepEqual(routes.sort(), ['antigravity', 'claude', 'codex', 'copilot', 'grok'])
  assert.deepEqual(ctx.get('antigravityAcp').status().accounts, [])
})

test('Google Manage writes only the bridge owner profile and reopens the effective catalog after restart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-managed-catalog-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, 'profile.json')
  const owner = 'independent-bridge-fiber'
  const carbon = 'gemini-4-carbon'
  const argon = 'gemini-4-argon'
  const account = { id: 'alt', displayName: 'Preserved account', enabled: true, env: { TEST: 'preserved' } }
  const initial = { home, warmup: false, configVersion: 2, accounts: [account], visibleModels: [carbon, 'future-model'],
    hiddenModels: ['claude-*'], modelDisplayNames: { [carbon]: 'Carbon alias' }, defaultEffort: 'medium' }
  await writeFile(profile, JSON.stringify({ [owner]: initial, 'llm-subscriptions': { untouched: true } }))
  const load = async () => JSON.parse(await readFile(profile, 'utf8'))
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  ctx.provide('subprocess', { spawn() { throw new Error('model management must not start a CLI') } })
  let rejectWrite = false
  const writes = []
  ctx.provide('settings', { writable: true, async update(ns, patch) {
    assert.equal(ns, owner)
    assert.ok(Object.keys(patch).every(key => key === 'visibleModels' || key === 'hiddenModels'))
    if (rejectWrite) throw new Error('Profile write denied')
    writes.push(patch)
    const config = await load()
    await writeFile(profile, JSON.stringify({ ...config, [ns]: { ...config[ns], ...patch } }))
  } })
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return async () => { routes.delete(route.path) }
  } } })
  const call = async (endpoint, payload = {}) => {
    const method = `subscriptions-auth.${endpoint}`
    const path = `/api/${method}`
    const response = await routes.get(path).fetch(new Request(`http://127.0.0.1${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'manage', method, payload }),
    }))
    return (await response.json()).result
  }
  const wrapper = { ...backend, apply(scope, config) {
    // Mirror Loader's profile entry id on this isolated plugin fiber.
    scope.fiber.entry = { options: { id: owner } }
    return backend.apply(scope, config)
  } }
  let bridge = ctx.plugin(wrapper, (await load())[owner])
  const shell = ctx.plugin(subscriptions, { providers: [] })
  t.after(async () => { await shell.dispose(); await bridge.dispose() })
  await Promise.all([bridge.await(), shell.await()])
  const modelIds = async () => (await llm.listModels('antigravity')).map(row => row.id)
  const setModels = changes => call('setAntigravityModels', { changes })
  assert.deepEqual(await modelIds(), [carbon])
  const status = await call('antigravityModels')
  assert.ok(status.ok)
  assert.equal(status.value.models.find(row => row.id === argon).enabled, false)
  assert.ok(status.value.models.some(row => row.id.startsWith('claude-') && row.locked))
  assert.ok(!(await call('sessionAccount', { sessionId: 'other-host', read: 'setAntigravityModels' })).ok)
  const edits = [{ id: carbon, enabled: false }, { id: argon, enabled: true }]
  rejectWrite = true
  const failed = await setModels(edits)
  assert.equal(failed.error.message, 'Profile write denied')
  assert.equal(writes.length, 0)
  assert.deepEqual(await modelIds(), [carbon])
  rejectWrite = false
  const bridgeService = ctx.get('antigravityAcp')
  const configure = bridgeService.configure
  const rawConfigure = bridgeService[Symbol.for('cordis.original')]
  rawConfigure.configure = patch => patch.hiddenModels.includes(carbon) ? Promise.reject(new Error('Bridge apply denied')) : configure.call(bridgeService, patch)
  const applyFailed = await setModels(edits)
  assert.equal(applyFailed.error.message, 'Bridge apply denied')
  delete rawConfigure.configure
  assert.deepEqual(await modelIds(), [carbon])
  assert.deepEqual((await load())[owner].visibleModels, initial.visibleModels)
  assert.deepEqual((await load())[owner].hiddenModels, initial.hiddenModels)
  const success = await setModels(edits)
  assert.ok(success.ok, JSON.stringify(success))
  assert.deepEqual(await modelIds(), [argon])
  const persisted = await load()
  assert.deepEqual(persisted[owner], { ...initial, visibleModels: [carbon, 'future-model', argon], hiddenModels: ['claude-*', carbon] })
  assert.deepEqual(persisted['llm-subscriptions'], { untouched: true })
  await bridge.dispose()
  bridge = ctx.plugin(wrapper, persisted[owner])
  await bridge.await()
  assert.deepEqual(await modelIds(), [argon])
  const reopened = await call('antigravityModels')
  assert.deepEqual(reopened, success)
})
