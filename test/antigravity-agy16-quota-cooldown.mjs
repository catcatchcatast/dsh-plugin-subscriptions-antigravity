import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AccountPool } from '../vendor/antigravity-bridge/accounts.js';
import { mountBridge } from '../vendor/antigravity-bridge/acp-session.js';
import { Config } from '../vendor/antigravity-bridge/config.js';
import { QuotaReader } from '../vendor/antigravity-bridge/quota.js';
import { AntigravityRuntime } from '../vendor/antigravity-bridge/runtime.js';
import { answerPermission, recordReportedToolCall } from '../vendor/antigravity-bridge/tool-bridge.js';
import { hasMissingBridgeToolDeclaration, workerMissedExperiments } from '../vendor/antigravity-bridge/usage-db.js';
import { digest } from '../vendor/antigravity-bridge/util.js';

function makePermState(overrides = {}) {
    return {
        sessionId: 'sess-1',
        tenantKey: 'tenant-1',
        turnLive: true,
        engineMode: 'hybrid',
        sandboxMode: 'workspace-write',
        sessionCwd: '/ws',
        writableRoots: ['/ws'],
        advertisedToolNames: new Set(['web_search', 'read_image', 'builtin_browser']),
        reportedToolCalls: new Map(),
        ...overrides,
    };
}

const OPTIONS = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
];

describe('agy 1.5.x & 1.6.0+ MCP bridge compatibility', () => {
    it('mountBridge sends eagerMcpServers: ["dsh"] in hybrid, native, and bridge modes when MCP is mounted', () => {
        for (const engineMode of ['hybrid', 'native', 'bridge']) {
            const conv = {
                purpose: 'main',
                sessionCwd: '/ws',
                advertisedTools: [{ name: 'web_search', description: 'search', inputSchema: { type: 'object' } }],
                reportedToolCalls: new Map(),
            };
            const mounted = mountBridge(conv, {
                bridgeUrl: 'http://127.0.0.1:4000',
                engineMode,
                system: '',
                registerTenant: () => {},
                observeConfigOptions: () => {},
                permission: () => ({ outcome: 'cancelled' }),
                warn: () => {},
            });
            assert.deepEqual(mounted.sessionMeta.antigravity.eagerMcpServers, ['dsh'], `${engineMode} must opt into eagerMcpServers`);
        }

        // Auxiliary session without MCP tools should not send eagerMcpServers
        const noMcpConv = { purpose: 'title', sessionCwd: '/ws', advertisedTools: [], reportedToolCalls: new Map() };
        const mountedNoMcp = mountBridge(noMcpConv, {
            bridgeUrl: 'http://127.0.0.1:4000',
            engineMode: 'hybrid',
            system: '',
            registerTenant: () => {},
            observeConfigOptions: () => {},
            permission: () => ({ outcome: 'cancelled' }),
            warn: () => {},
        });
        assert.equal(mountedNoMcp.sessionMeta.antigravity.eagerMcpServers, undefined);
    });

    it('answerPermission allows whitelisted dsh tools via call_mcp_tool in all sandbox modes and rejects unknown servers/tools', () => {
        const warnings = [];
        const port = { hasHandshake: () => true, warn: (m) => warnings.push(m) };

        for (const sandboxMode of ['read-only', 'workspace-write', 'danger-full-access']) {
            const state = makePermState({ sandboxMode });
            recordReportedToolCall(state, {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                name: 'call_mcp_tool',
                kind: 'other',
                rawInput: { ServerName: 'dsh', ToolName: 'web_search', Arguments: { query: 'test' } },
            });
            const res = answerPermission(state, {
                sessionId: 'sess-1',
                toolCall: {
                    toolCallId: 'tc-1',
                    name: 'call_mcp_tool',
                    kind: 'other',
                    rawInput: { ServerName: 'dsh', ToolName: 'web_search', Arguments: { query: 'test' } },
                },
                options: OPTIONS,
            }, port);
            assert.deepEqual(res, { outcome: 'selected', optionId: 'allow' }, `call_mcp_tool dsh/web_search allowed in ${sandboxMode}`);
        }

        // Scoped dsh_<8hex> server name + built-in bridge tool dsh_call_tool allowed even if rawInput arrives only in request_permission
        const scopedState = makePermState({ sandboxMode: 'workspace-write' });
        const scopedRes = answerPermission(scopedState, {
            sessionId: 'sess-1',
            toolCall: {
                toolCallId: 'tc-2',
                name: 'call_mcp_tool',
                kind: 'other',
                rawInput: { ServerName: 'dsh_deadbeef', ToolName: 'dsh_call_tool', Arguments: { name: 'web_search' } },
            },
            options: OPTIONS,
        }, port);
        assert.deepEqual(scopedRes, { outcome: 'selected', optionId: 'allow' });

        // Unknown MCP server rejected even in danger-full-access
        const badServerState = makePermState({ sandboxMode: 'danger-full-access' });
        const badServerRes = answerPermission(badServerState, {
            sessionId: 'sess-1',
            toolCall: {
                toolCallId: 'tc-3',
                name: 'call_mcp_tool',
                kind: 'other',
                rawInput: { ServerName: 'evil_server', ToolName: 'web_search', Arguments: {} },
            },
            options: OPTIONS,
        }, port);
        assert.deepEqual(badServerRes, { outcome: 'selected', optionId: 'deny' });

        // Unlisted tool on dsh rejected even in danger-full-access
        const badToolState = makePermState({ sandboxMode: 'danger-full-access' });
        const badToolRes = answerPermission(badToolState, {
            sessionId: 'sess-1',
            toolCall: {
                toolCallId: 'tc-4',
                name: 'call_mcp_tool',
                kind: 'other',
                rawInput: { ServerName: 'dsh', ToolName: 'unauthorized_tool', Arguments: {} },
            },
            options: OPTIONS,
        }, port);
        assert.deepEqual(badToolRes, { outcome: 'selected', optionId: 'deny' });
    });

    it('hasMissingBridgeToolDeclaration treats call_mcp_tool as valid lazy bridge dispatch so agy 1.6 workers are not falsely retired', () => {
        assert.equal(hasMissingBridgeToolDeclaration([{ declaredToolCount: 18, hasBridgeTool: true }]), false);
        assert.equal(hasMissingBridgeToolDeclaration([{ declaredToolCount: 18, hasBridgeTool: false, hasLazyMcpTool: true }]), false);
        assert.equal(hasMissingBridgeToolDeclaration([{ declaredToolCount: 18, hasBridgeTool: false }]), true);
    });
});

describe('Antigravity bridge never locks local cooldowns & clears stale ones', () => {
    it('applyQuotaToSlot and slotCanServeModel never pre-lock the bridge and clear any residual cooldown', () => {
        const makeLayout = (id) => ({
            id,
            label: id,
            enabled: true,
            priority: 1,
            weight: 1,
            visibleModels: [],
            env: {},
        });
        const futureReset = new Date(Date.now() + 3600_000).toISOString();

        const rt = Object.create(AntigravityRuntime.prototype);
        rt.pool = new AccountPool([makeLayout('default')]);
        rt.pool.exhaustFor('default', 'gemini', futureReset, 'stale lock');
        const slot = { layout: makeLayout('default') };
        rt.slots = new Map([['default', slot]]);
        rt.servesModel = () => true;
        rt.recomputeUnionCatalog = () => false;
        rt.host = { onModelsChanged: () => {} };

        rt.applyQuotaToSlot(slot, {
            status: 'ok',
            updatedAt: new Date().toISOString(),
            groups: [{ kind: 'gemini', name: 'Gemini', buckets: [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 0, resetTime: futureReset }] }],
        });
        assert.equal(rt.pool.cooldownMs('default', 'gemini'), 0, 'bridge must never lock local cooldowns');
        assert.equal(rt.slotCanServeModel('default', 'gemini-4-neon'), true, 'bridge always lets upstream decide');
    });
});

describe('QuotaReader instant disk SWR cache and 15-minute default TTL', () => {
    it('defaults quotaTtlMs to 15 minutes, restores disk cache instantly on restart, and revalidates stale entries in background', async () => {
        const defaults = Config({});
        assert.equal(defaults.quotaTtlMs, 15 * 60_000);

        const dir = mkdtempSync(join(tmpdir(), 'agy-quota-swr-'));
        const cacheFile = join(dir, 'quota-cache.json');
        try {
            let calls = 0;
            let remaining = 0.72;
            let resolveSlowFetch;
            let holdSlow = false;
            let lastEnv;
            let seenArgvs = [];
            const runner = async (argv, _timeout, env) => {
                calls++;
                seenArgvs.push(argv);
                lastEnv = env;
                if (holdSlow) {
                    await new Promise(r => { resolveSlowFetch = r; });
                }
                return {
                    code: 0,
                    stdout: JSON.stringify({
                        command: {
                            data: {
                                groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: remaining, reset_time: '' }] }],
                            },
                        },
                    }),
                    stderr: '',
                };
            };

            // 1) First instance fetches and persists to disk (without secrets)
            const r1 = new QuotaReader(() => 'agy', runner, 15 * 60_000, { cacheFile });
            const snap1 = await r1.readFor('default', { SECRET_TOKEN: 'must-not-persist', DISPLAY: ':0' }, false);
            assert.equal(snap1.status, 'ok');
            assert.equal(snap1.groups[0].buckets[0].remainingFraction, 0.72);
            assert.equal(calls, 1);
            assert.deepEqual(seenArgvs[0], ['agy', 'usage', '--json'], 'prefers native non-interactive agy 1.6+ usage subcommand');
            assert.equal(lastEnv.DISPLAY, ':0', 'must preserve DISPLAY so Linux desktop keyring does not stall');
            assert.equal(lastEnv.SSH_CONNECTION, undefined, 'must never inject SSH_CONNECTION (breaks OS keyring storage)');
            assert.equal(lastEnv.CI, undefined);
            assert.equal(lastEnv.NO_BROWSER, '1');
            const diskText = readFileSync(cacheFile, 'utf8');
            assert.ok(!diskText.includes('must-not-persist'));

            // 2) Simulated restart with tiny TTL (1ms): second instance loads disk cache and returns IMMEDIATELY without waiting for slow CLI fetch
            remaining = 0.55;
            holdSlow = true;
            const seenCallbacks = [];
            const r2 = new QuotaReader(() => 'agy', runner, 1, {
                cacheFile,
                onSnapshot: (id, snap) => seenCallbacks.push({ id, frac: snap.groups[0].buckets[0].remainingFraction }),
            });
            await new Promise(r => setTimeout(r, 5));
            const instant = await r2.readFor('default', {}, false);
            assert.equal(instant.status, 'ok');
            assert.equal(instant.groups[0].buckets[0].remainingFraction, 0.72, 'stale disk snapshot returned immediately (SWR)');
            assert.equal(calls, 2, 'background refresh kicked off non-blockingly');

            // Complete background refresh -> updates cache & invokes onSnapshot
            resolveSlowFetch();
            await new Promise(r => setTimeout(r, 20));
            assert.equal(r2.peekFor('default')?.groups[0].buckets[0].remainingFraction, 0.55);
            assert.deepEqual(seenCallbacks, [{ id: 'default', frac: 0.55 }]);

            // 3) Explicit force=true waits for live fetch
            holdSlow = false;
            remaining = 0.41;
            const forced = await r2.readFor('default', {}, true);
            assert.equal(forced.groups[0].buckets[0].remainingFraction, 0.41);
            assert.equal(calls, 3);

            // 4) Older agy 1.5.x fallback: unexpected argument "usage" transparently falls back to `-p /usage` and remembers it
            const legacyArgvs = [];
            const legacyRunner = async (argv) => {
                legacyArgvs.push(argv);
                if (argv[1] === 'usage') {
                    return { code: 2, stdout: '', stderr: 'Error: unexpected argument "usage".' };
                }
                return {
                    code: 0,
                    stdout: JSON.stringify({
                        command: { data: { groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: 0.88, reset_time: '' }] }] } },
                    }),
                    stderr: '',
                };
            };
            const rLegacy = new QuotaReader(() => 'agy', legacyRunner, 15 * 60_000, { retryDelayMs: 0 });
            const leg1 = await rLegacy.readFor('default', {}, true);
            assert.equal(leg1.status, 'ok');
            assert.equal(leg1.groups[0].buckets[0].remainingFraction, 0.88);
            const leg2 = await rLegacy.readFor('default', {}, true);
            assert.equal(leg2.status, 'ok');
            assert.deepEqual(legacyArgvs, [
                ['agy', 'usage', '--json'],
                ['agy', '-p', '/usage', '--output-format', 'json'],
                ['agy', '-p', '/usage', '--output-format', 'json'],
            ], 'remembers legacy fallback without probing `agy usage` repeatedly');

            // 4) Transient failure retries once and succeeds; persistent failure keeps prior groups + original updatedAt
            let failCount = 0;
            const flakyRunner = async () => {
                failCount++;
                if (failCount === 1) return { code: 1, stdout: '', stderr: 'transient' };
                return {
                    code: 0,
                    stdout: JSON.stringify({
                        command: { data: { groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: 0.33, reset_time: '' }] }] } },
                    }),
                    stderr: '',
                };
            };
            const r3 = new QuotaReader(() => 'agy', flakyRunner, 15 * 60_000, { cacheFile, retryDelayMs: 0 });
            const recovered = await r3.readFor('default', {}, true);
            assert.equal(recovered.status, 'ok');
            assert.equal(recovered.groups[0].buckets[0].remainingFraction, 0.33);
            assert.equal(failCount, 2, 'retries once on transient failure');

            const alwaysFail = new QuotaReader(() => 'agy', async () => ({ code: 1, stdout: '', stderr: 'down' }), 15 * 60_000, { cacheFile, retryDelayMs: 0 });
            const priorUpdatedAt = alwaysFail.peekFor('default')?.updatedAt;
            const failed = await alwaysFail.readFor('default', {}, true);
            assert.equal(failed.status, 'error');
            assert.equal(failed.groups[0].buckets[0].remainingFraction, 0.33, 'error snapshot retains last-known groups');
            assert.equal(failed.updatedAt, priorUpdatedAt, 'error snapshot preserves last-known updatedAt');
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('sweep() idle process stop never pollutes slot.error or lastError with ACP process stopped', () => {
        const rt = Object.create(AntigravityRuntime.prototype);
        rt.disposed = false;
        rt.conversations = new Map();
        rt.sessions = { forget: () => {} };
        rt.pool = { lastUsed: () => 0 };
        rt.host = {
            config: { idleSessionTtlMs: 10 },
            log: { warn: () => {}, info: () => {} },
        };
        rt.lastDbPruneAt = Date.now();
        rt.lastError = undefined;
        let stopCalled = 0;
        const fakeProc = {
            stop() {
                stopCalled++;
                // Mirrors AcpProcess.stop() firing onExit synchronously
                rt.onProcessExit(fakeProc, new Error('ACP process stopped'));
            },
        };
        const slot = {
            layout: { id: 'default' },
            process: fakeProc,
            streamProxy: undefined,
            readyAt: 0,
            state: 'ready',
            error: undefined,
        };
        rt.slots = new Map([['default', slot]]);
        rt.sweep();
        assert.equal(stopCalled, 1);
        assert.equal(slot.process, undefined);
        assert.equal(slot.state, 'idle');
        assert.equal(slot.error, undefined, 'idle recycle must not leave ACP process stopped on slot.error');
        assert.equal(rt.lastError, undefined, 'idle recycle must not leave ACP process stopped on lastError');
    });
});

describe('Worker experiment/model init guard and session/load cache preservation', () => {
    it('workerMissedExperiments detects FetchAvailableModels/experiments failures and clears when recovered', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agy-exp-guard-'));
        try {
            const frontLog = join(dir, 'acp.log');
            const sid = 'baac40e1-8630-4033-80d5-a14e787d29ed';
            writeFileSync(frontLog, [
                'I1219 00:53:42 front: started worker 8 (pid 2992153)',
                `I1219 00:53:53 front: session ${sid} served by worker 8`,
            ].join('\n'), 'utf8');

            // Worker 8 scenario: only FetchAvailableModels failed (no ListExperiments line)
            writeFileSync(`${frontLog}.2992153`, [
                'I1219 00:53:42 OAuth: authenticated successfully as user@example.com',
                'E1219 00:53:53 Failed to poll FetchAvailableModels: net/http: TLS handshake timeout',
            ].join('\n'), 'utf8');
            assert.equal(workerMissedExperiments(frontLog, sid), true);

            // Recovery marker clears the failure
            writeFileSync(`${frontLog}.2992153`, [
                'I1219 00:53:42 OAuth: authenticated successfully as user@example.com',
                'E1219 00:53:53 Failed to poll FetchAvailableModels: net/http: TLS handshake timeout',
                'I1219 00:53:55 Experiments refreshed after login',
            ].join('\n'), 'utf8');
            assert.equal(workerMissedExperiments(frontLog, sid), false);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('tryResumePersistedSession refuses degraded worker on retry and preserves persisted session index (no session/new rebuild)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agy-resume-guard-'));
        try {
            const frontLog = join(dir, 'acp.log');
            const sid = 'baac40e1-8630-4033-80d5-a14e787d29ed';
            writeFileSync(frontLog, [
                'I1219 00:55:06 front: started worker 10 (pid 2993491)',
                `I1219 00:55:35 front: session ${sid} served by worker 10`,
            ].join('\n'), 'utf8');
            writeFileSync(`${frontLog}.2993491`, [
                'I1219 00:55:06 OAuth: authenticated successfully as user@example.com',
                'E1219 00:55:26 Failed to poll ListExperiments: net/http: TLS handshake timeout',
            ].join('\n'), 'utf8');

            let forgot = 0;
            let closed = 0;
            let loaded = 0;
            const rt = Object.create(AntigravityRuntime.prototype);
            rt.sessions = {
                get: () => ({
                    acpSessionId: sid,
                    accountId: 'default',
                    systemHash: digest('sys'),
                    knownIds: ['m1'],
                    issuedIds: [],
                    advertisedTools: [{ name: 'delegate_on_request', description: '', inputSchema: { type: 'object', properties: {} } }],
                    knownTools: [['delegate_on_request', 'sig']],
                    engineMode: 'hybrid',
                    sessionCwd: '/ws',
                }),
                forget: () => { forgot++; },
            };
            rt.tenants = new Map();
            rt.bridge = { url: 'http://127.0.0.1:9999/mcp', forgetTenant: () => {} };
            rt.host = { config: { provider: 'antigravity' }, log: { warn: () => {}, info: () => {} } };
            rt.observeSlotCatalog = () => {};
            rt.answerPermission = async () => ({ outcome: 'cancelled' });

            const proc = {
                initializeResult: { agentCapabilities: { loadSession: true } },
                loadSession: async () => { loaded++; return { sessionId: sid, configOptions: [] }; },
                closeSession: async () => { closed++; },
            };
            const slot = { layout: { id: 'default', geminiDir: dir, workspace: '/ws', logFile: frontLog } };
            const conv = {
                key: 'dsh-1',
                dshSessionId: 'dsh-1',
                purpose: 'main',
                reportedToolCalls: new Map(),
                advertisedTools: [],
                advertisedToolNames: new Set(),
                knownTools: new Map(),
            };
            const messages = [
                { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
                { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow-up' }] },
            ];
            const schemas = [{ name: 'delegate_on_request', description: '', parameters: { type: 'object', properties: {} } }];

            await assert.rejects(
                () => rt.tryResumePersistedSession(conv, slot, 'hybrid', '/ws', 'sys', messages, schemas, proc),
                (err) => err?.code === 'TRANSPORT' && /保留原会话缓存/.test(err.message),
            );
            assert.equal(loaded, 2, 'retries session/load once before refusing degraded worker');
            assert.equal(closed, 2, 'closes both degraded workers so no MCP-less prompt is sent');
            assert.equal(forgot, 0, 'must NOT forget persisted session index on transient experiment/network failure');

            // Genuine missing-session SERVER error still forgets and returns false to allow session/new fallback
            const missingProc = {
                initializeResult: { agentCapabilities: { loadSession: true } },
                loadSession: async () => { throw new Error('conversation not found'); },
                closeSession: async () => {},
            };
            const resumed = await rt.tryResumePersistedSession(conv, slot, 'hybrid', '/ws', 'sys', messages, schemas, missingProc);
            assert.equal(resumed, false);
            assert.equal(forgot, 1, 'forgets persisted session only when session itself is genuinely unavailable');
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
